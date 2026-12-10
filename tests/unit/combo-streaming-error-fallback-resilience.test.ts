import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "combo-stream-resilience-"));

const {
  validateResponseQuality,
  releaseQualityClone,
  createQualityRejectionCancelReason,
  extractQualityRejectionCancelReason,
} = await import("../../open-sse/services/combo/validateQuality.ts");
const { createDisconnectAwareStream, formatStreamCancelReason } =
  await import("../../open-sse/utils/streamHandler.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { getCircuitBreaker, resetAllCircuitBreakers } =
  await import("../../src/shared/utils/circuitBreaker.ts");
const { DefaultExecutor } = await import("../../open-sse/executors/default.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");

const encoder = new TextEncoder();
const sseFrame = (payload: unknown, event?: string) =>
  `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(payload)}\n\n`;

function createMockStreamResponse(
  chunks: string[],
  controllerSpy: {
    errors: Array<{ message: string; statusCode?: number; code?: string }>;
    disconnects: string[];
    completes: number;
    aborts: unknown[];
  },
  opts: { keepOpenAfterChunks?: boolean } = { keepOpenAfterChunks: true }
) {
  let idx = 0;
  const readable = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx++]));
      } else if (!opts.keepOpenAfterChunks) {
        controller.close();
      }
    },
  });
  const writable = new WritableStream<Uint8Array>();
  const streamController = {
    isConnected: () => true,
    clientResponseFormat: "openai-responses",
    handleComplete: () => {
      controllerSpy.completes++;
    },
    handleDisconnect: (reason: string) => {
      controllerSpy.disconnects.push(String(reason));
    },
    handleError: (error: unknown) => {
      const err = error as { message?: string; statusCode?: number; code?: string };
      controllerSpy.errors.push({
        message: err?.message || String(error),
        statusCode: err?.statusCode,
        code: err?.code,
      });
    },
    abort: (reason?: unknown) => {
      controllerSpy.aborts.push(reason);
    },
    markClientTerminalSeen: () => {},
  };

  const body = createDisconnectAwareStream({ readable, writable }, streamController);
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

test.after(() => {
  resetAllCircuitBreakers();
  resetDbInstance();
  fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true });
});

test("formatStreamCancelReason normalizes tee [undefined, undefined] array without producing a comma", () => {
  assert.equal(formatStreamCancelReason([undefined, undefined]), "cancelled");
  assert.equal(formatStreamCancelReason(["", undefined]), "cancelled");
  assert.equal(formatStreamCancelReason(["request_signal_aborted", undefined]), "request_signal_aborted");
  assert.equal(formatStreamCancelReason(new Error("socket closed")), "socket closed");
});

test("extractQualityRejectionCancelReason unwraps nested tee cancel arrays", () => {
  const marker = createQualityRejectionCancelReason({
    status: 502,
    reason: "streaming upstream error",
    message: "Our servers are currently overloaded.",
    code: "server_error",
  });
  assert.deepEqual(extractQualityRejectionCancelReason([undefined, marker]), marker);
  assert.deepEqual(extractQualityRejectionCancelReason([marker, marker]), marker);
  assert.equal(extractQualityRejectionCancelReason([undefined, undefined]), null);
});

test("validateResponseQuality + releaseQualityClone records 502 upstream error instead of 499 Client disconnected: ,", async () => {
  const spy = { errors: [], disconnects: [], completes: 0, aborts: [] };
  const overloadMsg = "Our servers are currently overloaded. Please try again later.";
  const original = createMockStreamResponse(
    [
      sseFrame({ type: "response.created", response: { status: "in_progress" } }, "response.created"),
      sseFrame(
        {
          type: "response.failed",
          response: { status: "failed", error: { code: "server_error", message: overloadMsg } },
        },
        "response.failed"
      ),
    ],
    spy
  );

  const clone = original.clone();
  const quality = await validateResponseQuality(clone, true, {});
  assert.equal(quality.valid, false);
  assert.equal(quality.reason, "streaming upstream error");
  assert.equal(quality.status, 502);
  assert.equal(quality.errorMessage, overloadMsg);

  releaseQualityClone(clone, original, quality);
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(spy.disconnects, [], "must NOT log a false 499 client disconnect");
  assert.equal(spy.errors.length, 1);
  assert.equal(spy.errors[0].statusCode, 502);
  assert.equal(spy.errors[0].message, overloadMsg);
  assert.equal(spy.aborts.length, 1);
});

test("validateResponseQuality classifies rate-limit SSE errors as 429 on stream cancellation", async () => {
  const spy = { errors: [], disconnects: [], completes: 0, aborts: [] };
  const original = createMockStreamResponse(
    [
      sseFrame(
        { type: "error", error: { code: "rate_limit_exceeded", message: "Too many requests" } },
        "error"
      ),
    ],
    spy
  );

  const clone = original.clone();
  const quality = await validateResponseQuality(clone, true, {});
  assert.equal(quality.valid, false);
  assert.equal(quality.status, 429);

  releaseQualityClone(clone, original, quality);
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(spy.disconnects, []);
  assert.equal(spy.errors.length, 1);
  assert.equal(spy.errors[0].statusCode, 429);
  assert.equal(spy.errors[0].message, "Too many requests");
});

test("releaseQualityClone preserves 499 client disconnect when peek failed with AbortError", async () => {
  const spy = { errors: [], disconnects: [], completes: 0, aborts: [] };
  const original = createMockStreamResponse(
    [sseFrame({ type: "response.created", response: { status: "in_progress" } })],
    spy
  );
  releaseQualityClone({} as Response, original, {
    valid: false,
    reason: "stream aborted",
    status: 499,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(spy.errors, []);
  assert.deepEqual(spy.disconnects, ["request_signal_aborted"]);
});

test("handleComboChat records provider circuit breaker failure on streaming upstream error across providers", async () => {
  resetAllCircuitBreakers();
  const failingProvider = "codex-quality-breaker-test";
  const healthyProvider = "backup-quality-breaker-test";

  const makeOverloadedSse = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              sseFrame({
                type: "response.failed",
                response: {
                  status: "failed",
                  error: { code: "server_error", message: "Our servers are currently overloaded." },
                },
              })
            )
          );
          controller.close();
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } }
    );

  const makeHealthySse = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(sseFrame({ choices: [{ delta: { content: "ok-fallback" } }] }))
          );
          controller.close();
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } }
    );

  const result = await handleComboChat({
    body: { stream: true, messages: [{ role: "user", content: "hi" }] },
    combo: {
      name: "quality-breaker-combo",
      strategy: "priority",
      models: [`${failingProvider}/model-a`, `${healthyProvider}/model-b`],
      config: { maxRetries: 0, retryDelayMs: 0 },
    },
    handleSingleModel: async (_body: unknown, model: string) =>
      model.startsWith(failingProvider) ? makeOverloadedSse() : makeHealthySse(),
    isModelAvailable: async () => true,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    settings: null,
    allCombos: null,
    relayOptions: null as never,
  });

  assert.equal(result.ok, true);
  assert.match(await result.text(), /ok-fallback/);
  const breaker = getCircuitBreaker(failingProvider);
  assert.ok(
    breaker.failureCount >= 1,
    `expected ${failingProvider} circuit breaker to record streaming upstream error, got failureCount=${breaker.failureCount}`
  );
});

test("DefaultExecutor strips rs_resp_* and stored item references on stateless OpenAI Responses fallback", () => {
  const executor = new DefaultExecutor("openai");
  const originalInput = [
    {
      type: "message",
      role: "user",
      id: "msg_resp_07fb2ebf_0",
      content: [{ type: "input_text", text: "hi" }],
    },
    {
      type: "reasoning",
      id: "rs_resp_07fb2ebf57e1d02a016b197a63f23087d2953016f158452731_0",
      summary: [{ type: "summary_text", text: "internal thought" }],
    },
    {
      type: "item_reference",
      id: "rs_abc123",
    },
    {
      type: "function_call",
      id: "fc_resp_07fb2ebf_1",
      call_id: "call_1",
      name: "lookup",
      arguments: "{}",
    },
  ];
  const rawBody = {
    model: "gpt-6.1-sol",
    store: false,
    input: originalInput,
  };

  const transformed = executor.transformRequest("gpt-6.1-sol", rawBody, true, {}) as {
    input: Array<Record<string, unknown>>;
  };

  assert.equal(transformed.input.length, 2);
  assert.equal(transformed.input[0].type, "message");
  assert.equal(transformed.input[0].id, undefined);
  assert.equal(transformed.input[1].type, "function_call");
  assert.equal(transformed.input[1].id, undefined);
  assert.equal(transformed.input[1].call_id, "call_1");
  // Must not mutate the caller's input items (combo retries reuse the request body).
  assert.equal(originalInput[0].id, "msg_resp_07fb2ebf_0");
  assert.equal(originalInput[3].id, "fc_resp_07fb2ebf_1");
});

test("DefaultExecutor strips synthetic rs_resp_* IDs even without store=false while preserving native stateful IDs", () => {
  const executor = new DefaultExecutor("openai");
  const transformed = executor.transformRequest(
    "gpt-6.1-sol",
    {
      model: "gpt-6.1-sol",
      store: true,
      input: [
        {
          type: "reasoning",
          id: "rs_resp_07fb2ebf57e1d02a016b197a63f23087d2953016f158452731_0",
          summary: [],
        },
        {
          type: "message",
          role: "assistant",
          id: "msg_resp_07fb2ebf_1",
          content: [{ type: "output_text", text: "from codex" }],
        },
        {
          type: "message",
          role: "user",
          id: "msg_native_openai_123",
          content: [{ type: "input_text", text: "follow-up" }],
        },
      ],
    },
    true,
    {}
  ) as { input: Array<Record<string, unknown>> };

  assert.equal(transformed.input.length, 2);
  assert.equal(transformed.input[0].id, undefined, "synthetic msg_resp_* id stripped");
  assert.equal(
    transformed.input[1].id,
    "msg_native_openai_123",
    "native stateful OpenAI id preserved when store=true"
  );
});
