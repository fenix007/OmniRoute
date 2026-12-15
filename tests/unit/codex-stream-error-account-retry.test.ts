import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-codex-stream-retry-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "codex-stream-retry-test-secret";

const core = await import("../../src/lib/db/core.ts");
const affinityDb = await import("../../src/lib/db/sessionAccountAffinity.ts");
const pin = await import("../../src/sse/services/sessionAffinityPin.ts");
const {
  DEFAULT_CODEX_STREAM_ACCOUNT_RETRIES,
  dispatchTargetWithQuality,
  isCodexStreamRetryProvider,
} = await import("../../open-sse/services/combo/codexStreamErrorRetry.ts");
const { extractQualityRejectionCancelReason } =
  await import("../../open-sse/services/combo/validateQuality.ts");
const { createDisconnectAwareStream } = await import("../../open-sse/utils/streamHandler.ts");
import type { SingleModelTarget } from "../../open-sse/services/combo/types.ts";

const encoder = new TextEncoder();
const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
const sseFrame = (payload: unknown, event?: string) =>
  `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(payload)}\n\n`;

const PROVIDER = "codex";
const SESSION = "session-stream-failure";
const FAILED_CONN = "conn-overloaded";
const HEALTHY_CONN = "conn-healthy";
const TTL = 30 * 60_000;

function makeTrackedSseResponse(
  chunks: string[],
  onCancel?: (reason: unknown) => void,
  opts: { keepOpenAfterChunks?: boolean } = {}
): Response {
  let idx = 0;
  const readable = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx++]));
      } else if (!opts.keepOpenAfterChunks) {
        controller.close();
      }
    },
    cancel(reason) {
      onCancel?.(reason);
    },
  });
  return new Response(readable, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function makeOverloadedResponse(onCancel?: (reason: unknown) => void): Response {
  return makeTrackedSseResponse(
    [
      sseFrame(
        { type: "response.created", response: { status: "in_progress" } },
        "response.created"
      ),
      sseFrame(
        {
          type: "response.failed",
          response: {
            status: "failed",
            error: {
              code: "server_error",
              message: "Our servers are currently overloaded. Please try again later.",
            },
          },
        },
        "response.failed"
      ),
    ],
    onCancel,
    { keepOpenAfterChunks: Boolean(onCancel) }
  );
}

function makeHealthyResponse(text = "Recovered on alternate Codex"): Response {
  return makeTrackedSseResponse([
    sseFrame({ type: "response.created", response: { status: "in_progress" } }, "response.created"),
    sseFrame(
      {
        type: "response.output_text.delta",
        delta: text,
      },
      "response.output_text.delta"
    ),
    sseFrame(
      {
        type: "response.completed",
        response: {
          id: "resp_ok",
          object: "response",
          status: "completed",
          output: [
            { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
          ],
        },
      },
      "response.completed"
    ),
  ]);
}

test.beforeEach(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("evictSessionAffinityOnStreamFailure evicts pin on 502/429/401/403 upstream stream errors", () => {
  for (const status of [502, 503, 429, 401, 403]) {
    affinityDb.upsertSessionAccountAffinity(SESSION, PROVIDER, FAILED_CONN, Date.now(), TTL);
    const evicted = pin.evictSessionAffinityOnStreamFailure({
      sessionKey: SESSION,
      provider: PROVIDER,
      connectionId: FAILED_CONN,
      status,
      code: "server_error",
    });
    assert.equal(evicted, true, `expected status ${status} to evict pin`);
    assert.equal(affinityDb.getSessionAccountAffinity(SESSION, PROVIDER, TTL), null);
  }
});

test("evictSessionAffinityOnStreamFailure preserves pin on 499, client_disconnected, caller 4xx, and mismatched connection", () => {
  affinityDb.upsertSessionAccountAffinity(SESSION, PROVIDER, FAILED_CONN, Date.now(), TTL);

  assert.equal(
    pin.evictSessionAffinityOnStreamFailure({
      sessionKey: SESSION,
      provider: PROVIDER,
      connectionId: FAILED_CONN,
      status: 499,
      code: "client_disconnected",
    }),
    false
  );
  assert.equal(
    pin.evictSessionAffinityOnStreamFailure({
      sessionKey: SESSION,
      provider: PROVIDER,
      connectionId: FAILED_CONN,
      status: 502,
      code: "client_disconnected",
    }),
    false
  );
  assert.equal(
    pin.evictSessionAffinityOnStreamFailure({
      sessionKey: SESSION,
      provider: PROVIDER,
      connectionId: FAILED_CONN,
      status: 400,
      code: "invalid_request_error",
    }),
    false
  );
  assert.equal(
    pin.evictSessionAffinityOnStreamFailure({
      sessionKey: SESSION,
      provider: PROVIDER,
      connectionId: HEALTHY_CONN,
      status: 502,
      code: "server_error",
    }),
    false
  );
  assert.equal(
    pin.evictSessionAffinityOnStreamFailure({
      sessionKey: null,
      provider: PROVIDER,
      connectionId: FAILED_CONN,
      status: 502,
    }),
    false
  );
  assert.equal(
    affinityDb.getSessionAccountAffinity(SESSION, PROVIDER, TTL)?.connectionId,
    FAILED_CONN
  );
});

test("isCodexStreamRetryProvider matches codex and cx only", () => {
  assert.equal(isCodexStreamRetryProvider("codex", "codex/gpt-6.1-sol"), true);
  assert.equal(isCodexStreamRetryProvider("cx", "cx/gpt-6.1-sol"), true);
  assert.equal(isCodexStreamRetryProvider(null, "codex/gpt-6.1-sol"), true);
  assert.equal(isCodexStreamRetryProvider("openai", "openai/gpt-6.1-sol"), false);
  assert.equal(
    isCodexStreamRetryProvider("codex-quality-breaker-test", "codex-quality-breaker-test/m"),
    false
  );
});

test("dispatchTargetWithQuality retries alternate Codex account excluding failed connection and cancels rejected stream", async () => {
  const seenTargets: SingleModelTarget[] = [];
  const cancelReasons: unknown[] = [];

  const dispatched = await dispatchTargetWithQuality({
    handleSingleModel: async (body, _model, target) => {
      seenTargets.push(target!);
      if (seenTargets.length === 1) {
        target?.onConnectionSelected?.("conn-bad-1");
        body.mutatedByAttempt1 = true;
        return makeOverloadedResponse((reason) => cancelReasons.push(reason));
      }
      assert.equal(body.mutatedByAttempt1, undefined, "retry must receive pristine cloned body");
      target?.onConnectionSelected?.("conn-good-2");
      return makeHealthyResponse("Recovered cleanly");
    },
    attemptBody: { stream: true, input: [{ role: "user", content: "hi" }] },
    modelStr: "codex/gpt-6.1-sol",
    target: {
      provider: "codex",
      executionKey: "step-codex",
      allowedConnectionIds: ["conn-bad-1", "conn-good-2"],
      excludeConnectionIds: ["conn-prior"],
    } as SingleModelTarget,
    provider: "codex",
    clientRequestedStream: true,
    log: noopLog,
    retriedTargets: new Set<string>(),
  });

  assert.equal(dispatched.response.ok, true);
  assert.equal(dispatched.quality?.valid, true);
  assert.equal(dispatched.selectedConnectionId, "conn-good-2");
  assert.equal(dispatched.retriedAccountCount, 1);
  assert.match(await dispatched.response.text(), /Recovered cleanly/);
  assert.deepEqual(seenTargets[1].excludeConnectionIds, ["conn-prior", "conn-bad-1"]);
  assert.deepEqual(
    "allowedConnectionIds" in seenTargets[1] ? seenTargets[1].allowedConnectionIds : undefined,
    ["conn-bad-1", "conn-good-2"]
  );
  assert.equal(cancelReasons.length, 1);
  assert.equal(extractQualityRejectionCancelReason(cancelReasons[0])?.status, 502);
});

test("dispatchTargetWithQuality retries up to default maxAccountRetries=4 distinct Codex accounts and caps outer combo retries", async () => {
  assert.equal(DEFAULT_CODEX_STREAM_ACCOUNT_RETRIES, 4);
  const attempts: Array<{ conn: string; excluded: string[] }> = [];
  const retriedTargets = new Set<string>();
  const accounts = ["conn-1", "conn-2", "conn-3", "conn-4", "conn-5", "conn-6"];
  let idx = 0;

  const firstCall = await dispatchTargetWithQuality({
    handleSingleModel: async (_body, _model, target) => {
      const conn = accounts[idx++];
      attempts.push({ conn, excluded: target?.excludeConnectionIds ?? [] });
      target?.onConnectionSelected?.(conn);
      if (conn === "conn-5") return makeHealthyResponse("Fifth Codex succeeded");
      return makeOverloadedResponse();
    },
    attemptBody: { stream: true },
    modelStr: "codex/gpt-6.1-sol",
    target: { provider: "codex", executionKey: "step-1" } as SingleModelTarget,
    provider: "codex",
    clientRequestedStream: true,
    log: noopLog,
    retriedTargets,
  });

  assert.equal(firstCall.quality?.valid, true);
  assert.equal(firstCall.retriedAccountCount, 4);
  assert.deepEqual(attempts, [
    { conn: "conn-1", excluded: [] },
    { conn: "conn-2", excluded: ["conn-1"] },
    { conn: "conn-3", excluded: ["conn-1", "conn-2"] },
    { conn: "conn-4", excluded: ["conn-1", "conn-2", "conn-3"] },
    { conn: "conn-5", excluded: ["conn-1", "conn-2", "conn-3", "conn-4"] },
  ]);

  // A subsequent outer combo retry for the same retryKey must not get a second retry budget.
  let outerCalls = 0;
  const secondCall = await dispatchTargetWithQuality({
    handleSingleModel: async (_body, _model, target) => {
      outerCalls++;
      target?.onConnectionSelected?.("conn-6");
      return makeOverloadedResponse();
    },
    attemptBody: { stream: true },
    modelStr: "codex/gpt-6.1-sol",
    target: { provider: "codex", executionKey: "step-1" } as SingleModelTarget,
    provider: "codex",
    clientRequestedStream: true,
    log: noopLog,
    retriedTargets,
  });
  assert.equal(outerCalls, 1);
  assert.equal(secondCall.quality?.valid, false);
});

test("dispatchTargetWithQuality stops after 4 alternate retries when all 5 Codex accounts fail", async () => {
  const tried: string[] = [];
  const accounts = ["conn-1", "conn-2", "conn-3", "conn-4", "conn-5", "conn-6"];
  let idx = 0;

  const dispatched = await dispatchTargetWithQuality({
    handleSingleModel: async (_body, _model, target) => {
      const conn = accounts[idx++];
      tried.push(conn);
      target?.onConnectionSelected?.(conn);
      return makeOverloadedResponse();
    },
    attemptBody: { stream: true },
    modelStr: "codex/gpt-6.2-sol",
    target: { provider: "codex", executionKey: "step-all-bad" } as SingleModelTarget,
    provider: "codex",
    clientRequestedStream: true,
    log: noopLog,
    retriedTargets: new Set<string>(),
  });

  assert.equal(dispatched.quality?.valid, false);
  assert.equal(dispatched.retriedAccountCount, 4);
  assert.deepEqual(tried, ["conn-1", "conn-2", "conn-3", "conn-4", "conn-5"]);
});

test("dispatchTargetWithQuality preserves original 502 quality error when no eligible alternate Codex account exists", async () => {
  let calls = 0;
  const dispatched = await dispatchTargetWithQuality({
    handleSingleModel: async (_body, _model, target) => {
      calls++;
      if (calls === 1) {
        target?.onConnectionSelected?.("only-conn");
        return makeOverloadedResponse();
      }
      // Simulates handleNoCredentials (no connection selected, 503 no eligible accounts)
      return new Response(JSON.stringify({ error: { message: "No eligible accounts" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    },
    attemptBody: { stream: true },
    modelStr: "codex/gpt-6.1-sol",
    target: { provider: "codex", executionKey: "step-only" } as SingleModelTarget,
    provider: "codex",
    clientRequestedStream: true,
    log: noopLog,
    retriedTargets: new Set<string>(),
  });

  assert.equal(calls, 2);
  assert.equal(dispatched.response.ok, true);
  assert.equal(dispatched.quality?.valid, false);
  assert.equal(dispatched.quality?.status, 502);
  assert.match(dispatched.quality?.errorMessage ?? "", /overloaded/i);
  assert.equal(dispatched.selectedConnectionId, "only-conn");
});

for (const scenario of [
  "pinned-account",
  "different-provider",
  "non-streaming",
  "terminal-400",
  "client-aborted",
] as const) {
  test(`dispatchTargetWithQuality does not retry for ${scenario}`, async () => {
    let calls = 0;
    const abortController = new AbortController();
    if (scenario === "client-aborted") abortController.abort("client_gone");

    const dispatched = await dispatchTargetWithQuality({
      handleSingleModel: async (_body, _model, target) => {
        calls++;
        target?.onConnectionSelected?.("conn-1");
        if (scenario === "terminal-400") {
          return makeTrackedSseResponse([
            sseFrame(
              {
                type: "response.failed",
                response: {
                  status: "failed",
                  error: { code: "context_length_exceeded", message: "Too long" },
                },
              },
              "response.failed"
            ),
          ]);
        }
        return makeOverloadedResponse();
      },
      attemptBody: { stream: scenario !== "non-streaming" },
      modelStr: scenario === "different-provider" ? "openai/gpt-6.1-sol" : "codex/gpt-6.1-sol",
      target:
        scenario === "pinned-account"
          ? ({ provider: "codex", connectionId: "conn-1" } as SingleModelTarget)
          : ({
              provider: scenario === "different-provider" ? "openai" : "codex",
            } as SingleModelTarget),
      provider: scenario === "different-provider" ? "openai" : "codex",
      clientRequestedStream: scenario !== "non-streaming",
      signal: abortController.signal,
      log: noopLog,
      retriedTargets: new Set<string>(),
    });

    assert.equal(calls, 1);
    assert.equal(dispatched.retriedAccountCount, 0);
    if (scenario === "terminal-400") {
      assert.equal(dispatched.quality?.terminalResponse?.status, 400);
    }
  });
}

test("stream rejection cancellation fires streamController.handleError before alternate Codex attempt runs", async () => {
  const events: string[] = [];
  let attempt = 0;

  const dispatched = await dispatchTargetWithQuality({
    handleSingleModel: async (_body, _model, target) => {
      attempt++;
      if (attempt === 1) {
        target?.onConnectionSelected?.("conn-1");
        const readable = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                sseFrame(
                  {
                    type: "response.failed",
                    response: {
                      status: "failed",
                      error: {
                        code: "server_error",
                        message: "Our servers are currently overloaded.",
                      },
                    },
                  },
                  "response.failed"
                )
              )
            );
          },
        });
        const body = createDisconnectAwareStream(
          { readable, writable: new WritableStream<Uint8Array>() },
          {
            isConnected: () => true,
            clientResponseFormat: "openai-responses",
            handleComplete: () => events.push("complete"),
            handleDisconnect: (r: string) => events.push(`disconnect:${r}`),
            handleError: (err: unknown) => {
              const e = err as { statusCode?: number };
              events.push(`error:${e.statusCode}`);
            },
            abort: () => events.push("abort"),
            markClientTerminalSeen: () => {},
          }
        );
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      events.push("attempt-2-started");
      target?.onConnectionSelected?.("conn-2");
      return makeHealthyResponse("OK from conn-2");
    },
    attemptBody: { stream: true },
    modelStr: "codex/gpt-6.1-sol",
    target: { provider: "codex", executionKey: "step-order" } as SingleModelTarget,
    provider: "codex",
    clientRequestedStream: true,
    log: noopLog,
    retriedTargets: new Set<string>(),
  });

  assert.equal(dispatched.quality?.valid, true);
  assert.ok(events.includes("error:502"), `expected error:502 in ${JSON.stringify(events)}`);
  assert.ok(
    events.indexOf("error:502") < events.indexOf("attempt-2-started"),
    `stream error/eviction must run before retry starts: ${JSON.stringify(events)}`
  );
});

test("chatDispatch forwards sessionAffinityKey and chatStreamFailure evicts affinity on stream failure", () => {
  const dispatchSrc = fs.readFileSync(
    new URL("../../src/sse/handlers/chatDispatch.ts", import.meta.url),
    "utf8"
  );
  const helpersSrc = fs.readFileSync(
    new URL("../../src/sse/handlers/chatHelpers.ts", import.meta.url),
    "utf8"
  );
  const streamFailureSrc = fs.readFileSync(
    new URL("../../src/sse/handlers/chatStreamFailure.ts", import.meta.url),
    "utf8"
  );
  assert.match(dispatchSrc, /sessionAffinityKey:\s*runtimeOptions\.sessionAffinityKey/);
  assert.match(helpersSrc, /handleBreakerStreamFailure\(/);
  assert.match(streamFailureSrc, /evictSessionAffinityOnStreamFailure\(/);
});
