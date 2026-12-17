import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-ctx-overflow-400-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "test-ctx-overflow-400-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const { isStreamContextOverflowMessage, isStreamRateLimitMessage } =
  await import("../../open-sse/utils/contextOverflowPatterns.ts");
const { normalizeUpstreamFailure } =
  await import("../../open-sse/translator/response/openai-responses/pureHelpers.ts");
const { sendCompleted } =
  await import("../../open-sse/translator/response/openai-responses/terminal.ts");
const { getStreamErrorStatusMapping } = await import("../../open-sse/utils/streamErrorStatus.ts");
const {
  createDisconnectAwareStream,
  createNoopAbortWritable,
  createStreamController,
  pipeWithDisconnect,
} = await import("../../open-sse/utils/streamHandler.ts");
const { createPassthroughStreamWithLogger, createSSETransformStreamWithLogger } =
  await import("../../open-sse/utils/stream.ts");
const { withEarlyStreamKeepalive } = await import("../../open-sse/utils/earlyStreamKeepalive.ts");
const { validateResponseQuality } =
  await import("../../open-sse/services/combo/validateQuality.ts");
const { dispatchTargetWithQuality } =
  await import("../../open-sse/services/combo/codexStreamErrorRetry.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { handleBreakerStreamFailure } = await import("../../src/sse/handlers/chatStreamFailure.ts");
const { getCircuitBreaker, resetAllCircuitBreakers } =
  await import("../../src/shared/utils/circuitBreaker.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

const encoder = new TextEncoder();
const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
const PROD_OVERFLOW_MESSAGE =
  "Your input exceeds the context window of this model. Please adjust your input and try again.";

function makeSseResponse(frames: unknown[], event = "response.failed"): Response {
  const payload = frames
    .map((frame) => `event: ${event}\ndata: ${JSON.stringify(frame)}\n\n`)
    .join("");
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

test.beforeEach(() => {
  resetAllCircuitBreakers();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("isStreamContextOverflowMessage classifies context overflow, requires context marker on string_above_max_length, and never misclassifies TPM/RPM rate limits", () => {
  assert.equal(isStreamContextOverflowMessage(PROD_OVERFLOW_MESSAGE), true);
  assert.equal(isStreamContextOverflowMessage(PROD_OVERFLOW_MESSAGE, "server_error"), true);
  assert.equal(
    isStreamContextOverflowMessage("Prompt exceeds context window", "string_above_max_length"),
    true
  );
  assert.equal(
    isStreamContextOverflowMessage(
      "metadata.name exceeds maximum length of 64 characters",
      "string_above_max_length"
    ),
    false,
    "generic field-length string_above_max_length must not become context_length_exceeded"
  );

  for (const rateLimitMsg of [
    "Rate limit reached for TPM token limit",
    "Input tokens per minute (TPM) limit exceeded for gpt-6.1-sol",
    "Requests per minute (RPM) limit has been reached",
    "You exceeded your current quota",
  ]) {
    assert.equal(isStreamRateLimitMessage("", "", rateLimitMsg), true);
    assert.equal(
      isStreamContextOverflowMessage(rateLimitMsg, ""),
      false,
      `TPM/RPM rate-limit message must never become context overflow: ${rateLimitMsg}`
    );
  }
});

test("normalizeUpstreamFailure classifies message-only context overflow as 400 context_length_exceeded and message-only TPM/RPM as 429 rate_limit_exceeded", () => {
  for (const code of ["", "server_error"]) {
    const normalized = normalizeUpstreamFailure({
      type: "response.failed",
      response: {
        status: "failed",
        error: {
          ...(code ? { code } : {}),
          message: PROD_OVERFLOW_MESSAGE,
        },
      },
    });
    assert.equal(normalized.status, 400);
    assert.equal(normalized.type, "invalid_request_error");
    assert.equal(normalized.code, "context_length_exceeded");
    assert.equal(normalized.message, PROD_OVERFLOW_MESSAGE);
  }

  const rateLimited = normalizeUpstreamFailure({
    type: "response.failed",
    response: {
      status: "failed",
      error: {
        message: "Rate limit reached: TPM token limit exceeded for organization",
      },
    },
  });
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.type, "rate_limit_error");
  assert.equal(rateLimited.code, "rate_limit_exceeded");
});

test("terminal.ts, streamErrorStatus.ts, and streamHandler.ts preserve context_length_exceeded in Responses SSE frames", async () => {
  const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
  const failure = normalizeUpstreamFailure({
    error: { code: "server_error", message: PROD_OVERFLOW_MESSAGE },
  });
  sendCompleted(
    {
      responseId: "resp_overflow",
      created: 1_700_000_000,
      model: "gpt-6.1-sol",
      completedOutputItems: [],
      upstreamError: failure,
    },
    (event, data) => emitted.push({ event, data })
  );
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].event, "response.failed");
  const respError = (emitted[0].data.response as { error?: { code?: string; type?: string } })
    .error;
  assert.equal(respError?.code, "context_length_exceeded");
  assert.equal(respError?.type, "invalid_request_error");

  const mapping = getStreamErrorStatusMapping(
    400,
    "context_length_exceeded",
    PROD_OVERFLOW_MESSAGE
  );
  assert.deepEqual(mapping.responses, {
    type: "invalid_request_error",
    code: "context_length_exceeded",
  });

  const controller = createStreamController({
    clientResponseFormat: FORMATS.OPENAI_RESPONSES,
  });
  const source = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      ctrl.error(
        Object.assign(new Error(PROD_OVERFLOW_MESSAGE), {
          statusCode: 400,
          code: "context_length_exceeded",
        })
      );
    },
  });
  const wrapped = createDisconnectAwareStream(
    { readable: source, writable: createNoopAbortWritable() },
    controller
  );
  const sseText = await new Response(wrapped).text();
  assert.match(sseText, /event: response\.failed/);
  assert.match(sseText, /"code":"context_length_exceeded"/);
  assert.match(sseText, /"type":"invalid_request_error"/);
});

test("stream.ts transform reports 400 context_length_exceeded on message-only overflow SSE frame", async () => {
  const recordedFailures: Array<{
    status?: number;
    code?: string;
    type?: string;
    message?: string;
  }> = [];
  const transform = createPassthroughStreamWithLogger(
    "cs",
    null,
    null,
    "gpt-6.1-sol",
    null,
    null,
    null,
    null,
    (failure: { status?: number; code?: string; type?: string; message?: string }) => {
      recordedFailures.push(failure);
    },
    FORMATS.OPENAI_RESPONSES
  );

  const writer = transform.writable.getWriter();
  const reader = transform.readable.getReader();
  let streamErr: { statusCode?: number; code?: string; type?: string } | null = null;
  const drainPromise = (async () => {
    try {
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch (err) {
      streamErr = err as { statusCode?: number; code?: string; type?: string };
    }
  })();

  await writer
    .write(
      encoder.encode(
        `event: response.failed\ndata: ${JSON.stringify({
          type: "response.failed",
          response: {
            status: "failed",
            error: { message: PROD_OVERFLOW_MESSAGE },
          },
        })}\n\n`
      )
    )
    .catch(() => {});
  await writer.close().catch(() => {});
  await drainPromise;

  assert.equal(recordedFailures.length, 1);
  assert.equal(recordedFailures[0].status, 400);
  assert.equal(recordedFailures[0].code, "context_length_exceeded");
  assert.equal(recordedFailures[0].type, "invalid_request_error");
  assert.equal(streamErr?.statusCode, 400);
  assert.equal(streamErr?.code, "context_length_exceeded");
  assert.equal(streamErr?.type, "invalid_request_error");
});

test("validateResponseQuality, dispatchTargetWithQuality, and handleComboChat return 400 context_length_exceeded (calls=1, no retries, no breaker)", async () => {
  const sseRes = makeSseResponse([
    {
      type: "response.failed",
      response: {
        status: "failed",
        error: { code: "server_error", message: PROD_OVERFLOW_MESSAGE },
      },
    },
  ]);

  const quality = await validateResponseQuality(sseRes, true, noopLog);
  assert.equal(quality.valid, false);
  assert.equal(quality.status, 400);
  assert.equal(quality.errorCode, "context_length_exceeded");
  assert.equal(quality.terminalResponse?.status, 400);
  const qualityBody = (await quality.terminalResponse?.json()) as {
    error?: { type?: string; code?: string; message?: string };
  };
  assert.equal(qualityBody.error?.type, "invalid_request_error");
  assert.equal(qualityBody.error?.code, "context_length_exceeded");

  let dispatchCalls = 0;
  const dispatched = await dispatchTargetWithQuality({
    handleSingleModel: async (_body, _model, target) => {
      dispatchCalls += 1;
      target?.onConnectionSelected?.("conn-codex-1");
      return makeSseResponse([
        {
          type: "response.failed",
          response: {
            status: "failed",
            error: { message: PROD_OVERFLOW_MESSAGE },
          },
        },
      ]);
    },
    attemptBody: { stream: true, input: [{ role: "user", content: "huge" }] },
    modelStr: "codex/gpt-6.1-sol",
    target: { provider: "codex", executionKey: "step-1" },
    provider: "codex",
    clientRequestedStream: true,
    log: noopLog,
    retriedTargets: new Set<string>(),
  });
  assert.equal(dispatchCalls, 1, "context overflow must not retry alternate Codex accounts");
  assert.equal(dispatched.retriedAccountCount, 0);
  assert.equal(dispatched.quality?.terminalResponse?.status, 400);

  let comboCalls = 0;
  const comboRes = await handleComboChat({
    body: { stream: true, messages: [{ role: "user", content: "huge" }] },
    combo: {
      name: "ctx-overflow-combo",
      strategy: "priority",
      models: ["cs/gpt-6.1-sol", "backup/gpt-6.1-sol"],
      config: { maxRetries: 0 },
    },
    handleSingleModel: async () => {
      comboCalls += 1;
      return makeSseResponse([
        {
          type: "response.failed",
          response: {
            status: "failed",
            error: { message: PROD_OVERFLOW_MESSAGE },
          },
        },
      ]);
    },
    isModelAvailable: async () => true,
    log: noopLog,
    settings: null,
    allCombos: null,
    relayOptions: null as never,
  });
  assert.equal(comboCalls, 1);
  assert.equal(comboRes.status, 400);
  const comboBody = (await comboRes.json()) as { error?: { type?: string; code?: string } };
  assert.equal(comboBody.error?.type, "invalid_request_error");
  assert.equal(comboBody.error?.code, "context_length_exceeded");
  assert.equal(getCircuitBreaker("cs").failureCount, 0);
});

test("handleBreakerStreamFailure skips markAccountUnavailable on context-overflow 400", async () => {
  const conn = (await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "Healthy Codex Account",
    accessToken: "token",
    refreshToken: "refresh",
  })) as { id: string };

  await handleBreakerStreamFailure({
    failure: {
      status: 400,
      code: "context_length_exceeded",
      type: "invalid_request_error",
      message: PROD_OVERFLOW_MESSAGE,
    },
    isShadowTraffic: false,
    credentials: { connectionId: conn.id, providerSpecificData: {} },
    provider: "codex",
    model: "gpt-6.1-sol",
    providerProfile: null,
    isCombo: true,
    sessionAffinityKey: null,
  });

  const stored = (await providersDb.getProviderConnectionById(conn.id)) as Record<string, unknown>;
  assert.equal(stored.rateLimitedUntil ?? null, null);
  assert.equal(stored.errorCode ?? null, null);
  assert.equal(stored.lastError ?? null, null);
});

test("rate-limit precedence: rate_limit_exceeded, rate_limit_error, usage_limit_reached, explicit 429, and explicit 401/403 are never misclassified as 502 or 400 overflow", async () => {
  // 1) validateResponseQuality across all 4 table rows + explicit 401/403
  const rlByCode = await validateResponseQuality(
    makeSseResponse([
      {
        type: "response.failed",
        response: {
          status: "failed",
          error: { code: "rate_limit_exceeded", message: "Slow down" },
        },
      },
    ]),
    true,
    noopLog
  );
  assert.equal(rlByCode.status, 429);
  assert.equal(rlByCode.terminalResponse, undefined);

  const rlByType = await validateResponseQuality(
    makeSseResponse([
      {
        type: "response.failed",
        response: { status: "failed", error: { type: "rate_limit_error", message: "Slow down" } },
      },
    ]),
    true,
    noopLog
  );
  assert.equal(rlByType.status, 429);
  assert.equal(rlByType.terminalResponse, undefined);

  const rlByExplicitStatusWithOverflowText = await validateResponseQuality(
    makeSseResponse([
      {
        type: "response.failed",
        response: {
          status: "failed",
          error: { status_code: 429, message: "Input is too long" },
        },
      },
    ]),
    true,
    noopLog
  );
  assert.equal(rlByExplicitStatusWithOverflowText.status, 429);
  assert.equal(rlByExplicitStatusWithOverflowText.terminalResponse, undefined);

  const rlUsageLimit = await validateResponseQuality(
    makeSseResponse([
      {
        type: "response.failed",
        response: {
          status: "failed",
          error: { code: "usage_limit_reached", message: "Slow down" },
        },
      },
    ]),
    true,
    noopLog
  );
  assert.equal(rlUsageLimit.status, 429);

  for (const authStatus of [401, 403]) {
    const authRes = await validateResponseQuality(
      makeSseResponse([
        {
          type: "response.failed",
          response: {
            status: "failed",
            error: { status_code: authStatus, message: PROD_OVERFLOW_MESSAGE },
          },
        },
      ]),
      true,
      noopLog
    );
    assert.equal(authRes.status, authStatus, `explicit ${authStatus} must not become 400 overflow`);
    assert.equal(authRes.terminalResponse, undefined);
  }

  // 2) normalizeUpstreamFailure parity on the same cases
  assert.equal(
    normalizeUpstreamFailure({ error: { code: "rate_limit_exceeded", message: "Slow down" } })
      .status,
    429
  );
  assert.equal(
    normalizeUpstreamFailure({ error: { type: "rate_limit_error", message: "Slow down" } }).status,
    429
  );
  assert.equal(
    normalizeUpstreamFailure({ error: { status_code: 429, message: "Input is too long" } }).status,
    429
  );
  assert.equal(
    normalizeUpstreamFailure({ error: { status_code: 401, message: PROD_OVERFLOW_MESSAGE } })
      .status,
    401
  );
  assert.equal(
    normalizeUpstreamFailure({ error: { status_code: 403, message: PROD_OVERFLOW_MESSAGE } })
      .status,
    403
  );

  // 3) 429 SSE error in handleComboChat does not record a provider breaker failure
  resetAllCircuitBreakers();
  const comboRes = await handleComboChat({
    body: { stream: true, messages: [{ role: "user", content: "hi" }] },
    combo: {
      name: "rl-no-breaker-combo",
      strategy: "priority",
      models: ["rl-provider/gpt-6.1-sol", "backup/gpt-6.1-sol"],
      config: { maxRetries: 0 },
    },
    handleSingleModel: async (_body, model) =>
      model.startsWith("rl-provider/")
        ? makeSseResponse([
            {
              type: "response.failed",
              response: {
                status: "failed",
                error: { code: "rate_limit_exceeded", message: "Slow down" },
              },
            },
          ])
        : new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
    isModelAvailable: async () => true,
    log: noopLog,
    settings: null,
    allCombos: null,
    relayOptions: null as never,
  });
  assert.equal(comboRes.ok, true);
  assert.equal(getCircuitBreaker("rl-provider").failureCount, 0);
});

test("withEarlyStreamKeepalive preserves context_length_exceeded before and after the keepalive threshold", async () => {
  const makeOverflowJsonResponse = () =>
    new Response(
      JSON.stringify({
        error: {
          message: PROD_OVERFLOW_MESSAGE,
          type: "invalid_request_error",
          code: "context_length_exceeded",
        },
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );

  // Fast path (before keepalive threshold): verbatim HTTP 400 + exact error.code.
  let fastCalls = 0;
  const fastRes = await withEarlyStreamKeepalive(
    (async () => {
      fastCalls += 1;
      return makeOverflowJsonResponse();
    })(),
    { thresholdMs: 200, intervalMs: 50, errorFrameFormat: "responses" }
  );
  assert.equal(fastCalls, 1);
  assert.equal(fastRes.status, 400);
  const fastBody = (await fastRes.json()) as { error?: { type?: string; code?: string } };
  assert.equal(fastBody.error?.type, "invalid_request_error");
  assert.equal(fastBody.error?.code, "context_length_exceeded");

  // Slow path (after keepalive threshold): HTTP 200 SSE response.failed preserving context_length_exceeded.
  let slowCalls = 0;
  const slowRes = await withEarlyStreamKeepalive(
    (async () => {
      slowCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 45));
      return makeOverflowJsonResponse();
    })(),
    { thresholdMs: 10, intervalMs: 15, errorFrameFormat: "responses" }
  );
  assert.equal(slowRes.status, 200);
  const sseBody = await slowRes.text();
  assert.equal(slowCalls, 1);
  assert.match(sseBody, /event: response\.failed/);
  const dataMatch = sseBody.match(/event: response\.failed\ndata: (.+)\n/);
  assert.ok(dataMatch, `expected response.failed data line in SSE output: ${sseBody}`);
  const parsedEvent = JSON.parse(dataMatch[1]) as {
    response?: { error?: { type?: string; code?: string; status_code?: number } };
  };
  assert.equal(parsedEvent.response?.error?.status_code, 400);
  assert.equal(parsedEvent.response?.error?.type, "invalid_request_error");
  assert.equal(parsedEvent.response?.error?.code, "context_length_exceeded");
});

test("Responses->Chat translate pipeline via pipeWithDisconnect preserves status/code for all 5 error classes", async () => {
  const cases: Array<{
    name: string;
    upstreamError: Record<string, unknown>;
    expectedStatus: number;
    expectTerminalOverflow: boolean;
  }> = [
    {
      name: "rate_limit_exceeded with neutral message",
      upstreamError: { code: "rate_limit_exceeded", message: "Slow down" },
      expectedStatus: 429,
      expectTerminalOverflow: false,
    },
    {
      name: "explicit 429 with overflow-like text",
      upstreamError: { status_code: 429, message: "Input is too long" },
      expectedStatus: 429,
      expectTerminalOverflow: false,
    },
    {
      name: "context_length_exceeded with short message",
      upstreamError: { code: "context_length_exceeded", message: "Too long" },
      expectedStatus: 400,
      expectTerminalOverflow: true,
    },
    {
      name: "server_error with production overflow message",
      upstreamError: { code: "server_error", message: PROD_OVERFLOW_MESSAGE },
      expectedStatus: 400,
      expectTerminalOverflow: true,
    },
    {
      name: "explicit 403 with overflow-like text",
      upstreamError: { status_code: 403, message: "Input is too long" },
      expectedStatus: 403,
      expectTerminalOverflow: false,
    },
  ];

  for (const tc of cases) {
    let onFailurePayload: { status?: number; code?: string } | null = null;
    const upstream = makeSseResponse([
      { type: "response.failed", response: { status: "failed", error: tc.upstreamError } },
    ]);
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
      (payload) => {
        onFailurePayload = payload;
      }
    );
    const body = pipeWithDisconnect(
      upstream,
      transform,
      createStreamController({ clientResponseFormat: FORMATS.OPENAI }),
      { stallTimeoutMs: 0 }
    );
    const quality = await validateResponseQuality(
      new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      true,
      noopLog
    );

    assert.equal(onFailurePayload?.status, tc.expectedStatus, `${tc.name}: onFailure status`);
    assert.equal(quality.valid, false, `${tc.name}: quality must reject error stream`);
    assert.equal(quality.status, tc.expectedStatus, `${tc.name}: validateResponseQuality status`);
    if (tc.expectTerminalOverflow) {
      assert.equal(quality.terminalResponse?.status, 400, `${tc.name}: terminal 400`);
      const termBody = (await quality.terminalResponse!.json()) as {
        error?: { type?: string; code?: string };
      };
      assert.equal(termBody.error?.type, "invalid_request_error");
      assert.equal(termBody.error?.code, "context_length_exceeded");
    } else {
      assert.equal(quality.terminalResponse, undefined, `${tc.name}: must not be terminal 400`);
    }
  }
});

test("Passthrough via pipeWithDisconnect emits a single normalized response.failed for overflow, 429, and server_is_overloaded", async () => {
  const runPassthrough = async (upstreamError: Record<string, unknown>) => {
    let onFailurePayload: { status?: number; code?: string; type?: string } | null = null;
    const makePiped = () => {
      const upstream = makeSseResponse([
        { type: "response.failed", response: { status: "failed", error: upstreamError } },
      ]);
      const transform = createPassthroughStreamWithLogger(
        "codex",
        null,
        null,
        "gpt-5.4",
        null,
        { input: "hi" },
        null,
        null,
        (payload) => {
          onFailurePayload = payload;
        },
        FORMATS.OPENAI_RESPONSES
      );
      return pipeWithDisconnect(
        upstream,
        transform,
        createStreamController({ clientResponseFormat: FORMATS.OPENAI_RESPONSES }),
        { stallTimeoutMs: 0 }
      );
    };
    const sseText = await new Response(makePiped()).text();
    const quality = await validateResponseQuality(
      new Response(makePiped(), { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      true,
      noopLog
    );
    return { sseText, onFailurePayload, quality };
  };

  // 1) Production overflow: exactly one response.failed, immediately context_length_exceeded.
  const overflow = await runPassthrough({ code: "server_error", message: PROD_OVERFLOW_MESSAGE });
  assert.equal(overflow.sseText.match(/event: response\.failed/g)?.length, 1);
  assert.equal(overflow.sseText.match(/"type":"response\.failed"/g)?.length, 1);
  assert.doesNotMatch(overflow.sseText, /"code":"server_error"/);
  assert.match(overflow.sseText, /"code":"context_length_exceeded"/);
  assert.match(overflow.sseText, /"status_code":400/);
  assert.equal(overflow.onFailurePayload?.status, 400);
  assert.equal(overflow.onFailurePayload?.code, "context_length_exceeded");
  assert.equal(overflow.quality.status, 400);
  assert.equal(overflow.quality.terminalResponse?.status, 400);

  // 2) 429 rate-limit (both neutral text and overflow-like text): single terminal, never overflow.
  for (const rlErr of [
    { code: "rate_limit_exceeded", message: "Slow down" },
    { status_code: 429, message: "Input is too long" },
  ]) {
    const rl = await runPassthrough(rlErr);
    assert.equal(rl.sseText.match(/event: response\.failed/g)?.length, 1);
    assert.equal(rl.sseText.match(/"type":"response\.failed"/g)?.length, 1);
    assert.match(rl.sseText, /"status_code":429/);
    assert.doesNotMatch(rl.sseText, /"code":"context_length_exceeded"/);
    assert.equal(rl.onFailurePayload?.status, 429);
    assert.equal(rl.quality.status, 429);
    assert.equal(rl.quality.terminalResponse, undefined);
  }

  // 3) Structured Codex overload code preserved in single emitted terminal.
  const overloaded = await runPassthrough({ code: "server_is_overloaded", message: "Busy" });
  assert.equal(overloaded.sseText.match(/event: response\.failed/g)?.length, 1);
  assert.match(overloaded.sseText, /"code":"server_is_overloaded"/);
  assert.match(overloaded.sseText, /"status_code":502/);
});

test("normalizeUpstreamFailure -> sendCompleted -> validateResponseQuality preserves 429, 401, and 403", async () => {
  const cases = [
    { error: { code: "rate_limit_exceeded", message: "Slow down" }, expectedStatus: 429 },
    { error: { status_code: 429, message: "Input is too long" }, expectedStatus: 429 },
    { error: { status_code: 401, message: PROD_OVERFLOW_MESSAGE }, expectedStatus: 401 },
    { error: { status_code: 403, message: "Input is too long" }, expectedStatus: 403 },
  ];

  for (const tc of cases) {
    const failure = normalizeUpstreamFailure({ error: tc.error });
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    sendCompleted({ responseId: "resp_rt", created: 1, upstreamError: failure }, (event, data) => {
      emitted.push({ event, data });
    });
    assert.equal(emitted.length, 1);
    const errObj = (emitted[0].data.response as { error?: Record<string, unknown> }).error;
    assert.equal(errObj?.code, String(tc.expectedStatus));
    assert.equal(errObj?.status_code, tc.expectedStatus);

    const quality = await validateResponseQuality(
      makeSseResponse([emitted[0].data], emitted[0].event),
      true,
      noopLog
    );
    assert.equal(quality.valid, false);
    assert.equal(quality.status, tc.expectedStatus);
    assert.equal(quality.terminalResponse, undefined);
  }
});

test("getStreamErrorStatusMapping keeps 401 and 403 categories even with overflow message", () => {
  const m401 = getStreamErrorStatusMapping(401, "context_length_exceeded", PROD_OVERFLOW_MESSAGE);
  assert.equal(m401.statusCode, 401);
  assert.equal(m401.responses.type, "authentication_error");
  assert.equal(m401.responses.code, "invalid_authentication");
  assert.equal(m401.claude.type, "authentication_error");

  const m403 = getStreamErrorStatusMapping(403, "server_error", PROD_OVERFLOW_MESSAGE);
  assert.equal(m403.statusCode, 403);
  assert.equal(m403.responses.type, "authentication_error");
  assert.equal(m403.responses.code, "permission_denied");
  assert.equal(m403.claude.type, "permission_error");
});
