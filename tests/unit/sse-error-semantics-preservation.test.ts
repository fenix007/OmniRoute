import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-sse-err-semantics-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "test-sse-err-semantics-secret";

const core = await import("../../src/lib/db/core.ts");
const { createStreamController, pipeWithDisconnect } =
  await import("../../open-sse/utils/streamHandler.ts");
const { createPassthroughStreamWithLogger, createSSETransformStreamWithLogger } =
  await import("../../open-sse/utils/stream.ts");
const { validateResponseQuality } =
  await import("../../open-sse/services/combo/validateQuality.ts");
const { dispatchTargetWithQuality } =
  await import("../../open-sse/services/combo/codexStreamErrorRetry.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { isCodexAccountOverloadFailure } =
  await import("../../open-sse/services/codexConnectionHealth.ts");
const { getCircuitBreaker, resetAllCircuitBreakers } =
  await import("../../src/shared/utils/circuitBreaker.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

const encoder = new TextEncoder();
const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

function makeUpstreamFailedSse(error: Record<string, unknown>): Response {
  const frame = {
    type: "response.failed",
    response: { status: "failed", error },
  };
  const payload = `event: response.failed\ndata: ${JSON.stringify(frame)}\n\n`;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

function buildPassthroughResponse(
  error: Record<string, unknown>,
  onFailure?: (payload: { status?: number; code?: string; type?: string }) => void
): Response {
  const upstream = makeUpstreamFailedSse(error);
  const transform = createPassthroughStreamWithLogger(
    "codex",
    null,
    null,
    "gpt-5.4",
    null,
    { input: "hi" },
    null,
    null,
    onFailure ?? null,
    FORMATS.OPENAI_RESPONSES
  );
  const body = pipeWithDisconnect(
    upstream,
    transform,
    createStreamController({ clientResponseFormat: FORMATS.OPENAI_RESPONSES }),
    { stallTimeoutMs: 0 }
  );
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function buildTranslateResponse(
  error: Record<string, unknown>,
  onFailure?: (payload: { status?: number; code?: string; type?: string }) => void
): Response {
  const upstream = makeUpstreamFailedSse(error);
  const transform = createSSETransformStreamWithLogger(
    FORMATS.OPENAI_RESPONSES,
    FORMATS.OPENAI,
    "codex",
    null,
    null,
    "gpt-5.4",
    null,
    { messages: [{ role: "user", content: "hi" }] },
    null,
    null,
    onFailure ?? null
  );
  const body = pipeWithDisconnect(
    upstream,
    transform,
    createStreamController({ clientResponseFormat: FORMATS.OPENAI }),
    { stallTimeoutMs: 0 }
  );
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

test.after(() => {
  try {
    core.resetDbInstance();
  } catch {}
  try {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  } catch {}
});

test("Passthrough preserves terminal 400 semantics (single terminal, no retry, no breaker) for client rejections", async () => {
  const cases: Array<{
    name: string;
    upstreamError: Record<string, unknown>;
    expectedCode: string;
  }> = [
    {
      name: "invalid_prompt without status_code",
      upstreamError: { code: "invalid_prompt", message: "Prompt rejected" },
      expectedCode: "invalid_prompt",
    },
    {
      name: "content_policy_violation without status_code",
      upstreamError: { code: "content_policy_violation", message: "Policy blocked" },
      expectedCode: "content_policy_violation",
    },
    {
      name: "content_filter without status_code",
      upstreamError: { code: "content_filter", message: "Filtered content" },
      expectedCode: "content_filter",
    },
    {
      name: "invalid_request_error type without code or status_code",
      upstreamError: { type: "invalid_request_error", message: "Bad request schema" },
      expectedCode: "invalid_request_error",
    },
    {
      name: "invalid_request_error type with explicit 400",
      upstreamError: {
        type: "invalid_request_error",
        status_code: 400,
        message: "Unsupported parameter",
      },
      expectedCode: "invalid_request_error",
    },
    {
      name: "content_filter code with explicit 400",
      upstreamError: { code: "content_filter", status_code: 400, message: "Filtered at 400" },
      expectedCode: "content_filter",
    },
  ];

  for (const tc of cases) {
    let onFailurePayload: { status?: number; code?: string } | null = null;
    const rawSse = await buildPassthroughResponse(tc.upstreamError, (p) => {
      onFailurePayload = p;
    }).text();

    assert.equal(
      rawSse.match(/event: response\.failed/g)?.length,
      1,
      `${tc.name}: expected exactly one response.failed`
    );
    assert.equal(
      rawSse.match(/"type":"response\.failed"/g)?.length,
      1,
      `${tc.name}: expected one response.failed JSON event`
    );
    assert.match(rawSse, new RegExp(`"code":"${tc.expectedCode}"`), `${tc.name}: code preserved`);
    assert.match(rawSse, /"status_code":400/, `${tc.name}: status_code 400 emitted`);
    assert.equal(onFailurePayload?.status, 400, `${tc.name}: onFailure status 400`);

    const quality = await validateResponseQuality(
      buildPassthroughResponse(tc.upstreamError),
      true,
      noopLog
    );
    assert.equal(quality.valid, false, `${tc.name}: quality must reject`);
    assert.equal(quality.status, 400, `${tc.name}: quality status 400`);
    assert.equal(quality.terminalResponse?.status, 400, `${tc.name}: terminalResponse 400`);

    // Must not retry across Codex accounts (even with distinct selected connection IDs).
    let retryCalls = 0;
    const retryRes = await dispatchTargetWithQuality({
      provider: "codex",
      modelStr: "codex/gpt-5.4",
      attemptBody: { stream: true, input: "hi" },
      clientRequestedStream: true,
      retriedTargets: new Set(),
      maxAccountRetries: 4,
      log: noopLog,
      handleSingleModel: async () => {
        retryCalls += 1;
        const resp = buildPassthroughResponse(tc.upstreamError);
        resp.headers.set("X-OmniRoute-Selected-Connection-Id", `conn-${retryCalls}`);
        return resp;
      },
    });
    assert.equal(retryCalls, 1, `${tc.name}: must not retry other accounts`);
    assert.equal(retryRes.retriedAccountCount, 0);
    assert.equal(retryRes.quality?.terminalResponse?.status, 400);

    // Must return terminal 400 in combo without falling back or tripping breaker.
    resetAllCircuitBreakers();
    let backupCalled = false;
    const comboRes = await handleComboChat({
      body: { stream: true, input: "hi" },
      combo: {
        name: `client-err-${tc.expectedCode}`,
        strategy: "priority",
        models: ["codex/gpt-5.4", "backup/gpt-5.4"],
        config: { maxRetries: 0 },
      },
      handleSingleModel: async (_body, model) => {
        if (model.startsWith("codex/")) {
          return buildPassthroughResponse(tc.upstreamError);
        }
        backupCalled = true;
        return new Response("ok", { status: 200 });
      },
      isModelAvailable: async () => true,
      log: noopLog,
      settings: null,
      allCombos: null,
      relayOptions: null as never,
    });
    assert.equal(comboRes.status, 400, `${tc.name}: combo returns terminal 400`);
    assert.equal(backupCalled, false, `${tc.name}: combo must not fall back on terminal 400`);
    assert.equal(getCircuitBreaker("codex").failureCount, 0, `${tc.name}: zero breaker failures`);
  }

  // Precedence check: explicit 429/401/403 must never be turned into terminal 400 client rejection.
  for (const guarded of [
    { status_code: 429, type: "invalid_request_error", message: "Slow down" },
    { status_code: 401, type: "invalid_request_error", message: "Unauthorized" },
    { status_code: 403, code: "content_filter", message: "Forbidden" },
  ]) {
    const quality = await validateResponseQuality(buildPassthroughResponse(guarded), true, noopLog);
    assert.equal(quality.status, guarded.status_code);
    assert.equal(quality.terminalResponse, undefined);
  }
});

test("Overload via error.type (without code) is preserved in both passthrough and translate modes without tripping Codex breaker", async () => {
  const overloadByType = {
    type: "overloaded_error",
    status_code: 503,
    message: "Busy",
  };

  for (const mode of ["passthrough", "translate"] as const) {
    const buildResp = mode === "passthrough" ? buildPassthroughResponse : buildTranslateResponse;
    const quality = await validateResponseQuality(buildResp(overloadByType), true, noopLog);

    assert.equal(quality.valid, false, `${mode}: error stream must fail quality check`);
    assert.equal(quality.status, 503, `${mode}: status 503 preserved`);
    assert.equal(quality.errorCode, "overloaded_error", `${mode}: overloaded_error code preserved`);
    assert.equal(
      isCodexAccountOverloadFailure(
        "codex",
        quality.status!,
        quality.errorMessage,
        quality.errorCode
      ),
      true,
      `${mode}: Codex overload predicate must recognize preserved errorCode`
    );

    resetAllCircuitBreakers();
    const comboRes = await handleComboChat({
      body: { stream: true, messages: [{ role: "user", content: "hi" }] },
      combo: {
        name: `overload-by-type-${mode}`,
        strategy: "priority",
        models: ["codex/gpt-5.4", "backup/gpt-5.4"],
        config: { maxRetries: 0 },
      },
      handleSingleModel: async (_body, model) =>
        model.startsWith("codex/")
          ? buildResp(overloadByType)
          : new Response(
              `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`,
              { status: 200, headers: { "Content-Type": "text/event-stream" } }
            ),
      isModelAvailable: async () => true,
      log: noopLog,
      settings: null,
      allCombos: null,
      relayOptions: null as never,
    });
    assert.equal(comboRes.ok, true, `${mode}: combo falls back to backup`);
    assert.equal(
      getCircuitBreaker("codex").failureCount,
      0,
      `${mode}: type=overloaded_error must not trip Codex provider breaker`
    );

    // Negative control: synthesized HTTP-503 service_unavailable still trips provider breaker.
    resetAllCircuitBreakers();
    const generic503 = {
      code: "service_unavailable",
      type: "server_error",
      status_code: 503,
      message: "Gateway reset",
    };
    const genericQuality = await validateResponseQuality(buildResp(generic503), true, noopLog);
    assert.equal(genericQuality.status, 503);
    assert.equal(
      isCodexAccountOverloadFailure(
        "codex",
        genericQuality.status!,
        genericQuality.errorMessage,
        genericQuality.errorCode
      ),
      false,
      `${mode}: generic service_unavailable must not be classified as overload`
    );
    await handleComboChat({
      body: { stream: true, messages: [{ role: "user", content: "hi" }] },
      combo: {
        name: `generic-503-${mode}`,
        strategy: "priority",
        models: ["codex/gpt-5.4", "backup/gpt-5.4"],
        config: { maxRetries: 0 },
      },
      handleSingleModel: async (_body, model) =>
        model.startsWith("codex/")
          ? buildResp(generic503)
          : new Response(
              `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`,
              { status: 200, headers: { "Content-Type": "text/event-stream" } }
            ),
      isModelAvailable: async () => true,
      log: noopLog,
      settings: null,
      allCombos: null,
      relayOptions: null as never,
    });
    assert.equal(
      getCircuitBreaker("codex").failureCount,
      1,
      `${mode}: generic 503 service_unavailable must still trip Codex breaker`
    );
  }
});
