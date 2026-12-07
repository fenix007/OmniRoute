import test from "node:test";
import assert from "node:assert/strict";

import { BaseExecutor } from "../../open-sse/executors/base.ts";

class RetryTestExecutor extends BaseExecutor {
  constructor() {
    super("test-provider", {
      baseUrls: ["https://primary.example/v1/chat/completions"],
      headers: { "X-Test-Header": "base" },
    });
  }
}

const OK_BODY = JSON.stringify({
  id: "chatcmpl-ok",
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

function makeOpen429Response(
  state: { cancelled: boolean },
  onCancel?: () => Promise<void> | void
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"error":{"message":"rate limited"}}'));
    },
    cancel() {
      state.cancelled = true;
      return onCancel?.();
    },
  });
  return new Response(stream, {
    status: 429,
    headers: { "content-type": "application/json" },
  });
}

test("BaseExecutor cancels discarded 429 response body before intra-URL retry", async () => {
  const originalFetch = globalThis.fetch;
  const originalDelayMs = BaseExecutor.RETRY_CONFIG.delayMs;
  const originalMaxAttempts = BaseExecutor.RETRY_CONFIG.maxAttempts;
  const bodyState = { cancelled: false };
  let attempts = 0;

  BaseExecutor.RETRY_CONFIG.delayMs = 5;
  BaseExecutor.RETRY_CONFIG.maxAttempts = 1;
  globalThis.fetch = (async () => {
    attempts += 1;
    if (attempts === 1) {
      return makeOpen429Response(bodyState);
    }
    return new Response(OK_BODY, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const executor = new RetryTestExecutor();
    const result = await executor.execute({
      model: "gpt-4.1",
      body: { model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "test-key" },
    });

    assert.equal(attempts, 2);
    assert.equal(result.response.status, 200);
    assert.equal(bodyState.cancelled, true, "discarded 429 response body must be cancelled");
  } finally {
    globalThis.fetch = originalFetch;
    BaseExecutor.RETRY_CONFIG.delayMs = originalDelayMs;
    BaseExecutor.RETRY_CONFIG.maxAttempts = originalMaxAttempts;
  }
});

test("BaseExecutor ignores cancel rejection on discarded 429 body and still retries", async () => {
  const originalFetch = globalThis.fetch;
  const originalDelayMs = BaseExecutor.RETRY_CONFIG.delayMs;
  const originalMaxAttempts = BaseExecutor.RETRY_CONFIG.maxAttempts;
  const bodyState = { cancelled: false };
  let attempts = 0;

  BaseExecutor.RETRY_CONFIG.delayMs = 5;
  BaseExecutor.RETRY_CONFIG.maxAttempts = 1;
  globalThis.fetch = (async () => {
    attempts += 1;
    if (attempts === 1) {
      return makeOpen429Response(bodyState, async () => {
        throw new Error("socket already closed");
      });
    }
    return new Response(OK_BODY, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const executor = new RetryTestExecutor();
    const result = await executor.execute({
      model: "gpt-4.1",
      body: { model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "test-key" },
    });

    assert.equal(attempts, 2);
    assert.equal(result.response.status, 200);
    assert.equal(bodyState.cancelled, true);
  } finally {
    globalThis.fetch = originalFetch;
    BaseExecutor.RETRY_CONFIG.delayMs = originalDelayMs;
    BaseExecutor.RETRY_CONFIG.maxAttempts = originalMaxAttempts;
  }
});

test("BaseExecutor preserves returned 429 body when skipUpstreamRetry is true", async () => {
  const originalFetch = globalThis.fetch;
  const bodyState = { cancelled: false };

  globalThis.fetch = (async () => makeOpen429Response(bodyState)) as typeof fetch;

  try {
    const executor = new RetryTestExecutor();
    const result = await executor.execute({
      model: "gpt-4.1",
      body: { model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "test-key" },
      skipUpstreamRetry: true,
    });

    assert.equal(result.response.status, 429);
    assert.equal(bodyState.cancelled, false, "returned 429 response body must stay readable");
    await result.response.body?.cancel();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
