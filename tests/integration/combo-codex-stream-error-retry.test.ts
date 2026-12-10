import test from "node:test";
import assert from "node:assert/strict";
import { createChatPipelineHarness } from "./_chatPipelineHarness.ts";

const h = await createChatPipelineHarness("combo-codex-stream-error-retry");
const { updateProviderConnection } = await import("../../src/lib/db/providers.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { clearSessions } = await import("../../open-sse/services/sessionManager.ts");

await import("../../open-sse/services/compression/strategySelector.ts");
await import("../../open-sse/services/compression/stats.ts");

const AFFINITY_TTL_MS = 30 * 60_000;
const encoder = new TextEncoder();

test.beforeEach(async () => {
  await h.resetStorage();
});
test.afterEach(async () => {
  clearSessions();
  await h.resetStorage();
});
test.after(async () => {
  await h.cleanup();
});

function getCodexAffinityRows(): Array<{ key: string; connection_id: string }> {
  const db = getDbInstance();
  const rows = db
    .prepare("SELECT key, value FROM key_value WHERE namespace = ? AND key LIKE 'codex:%'")
    .all("session_account_affinity") as Array<{ key: string; value: string }>;
  return rows.map((row) => ({
    key: row.key,
    connection_id: JSON.parse(row.value).connectionId as string,
  }));
}

function codexStreamSuccess(text: string): Response {
  const response = {
    id: "resp_stream_ok",
    object: "response",
    model: "gpt-6.1-sol",
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
    ],
    usage: { input_tokens: 12, output_tokens: 6 },
  };
  return new Response(
    [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_stream_ok", status: "in_progress" } })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
      `data: [DONE]\n\n`,
    ].join(""),
    { headers: { "Content-Type": "text/event-stream" } }
  );
}

/**
 * Reproduces the exact production Codex SSE sequence: chunk 1 carries only
 * lifecycle scaffolding (`response.created` + `response.metadata`), which
 * passes `peekCodexSseTransientError` and returns HTTP 200 SSE to `combo.ts`;
 * chunk 2 arrives later with `response.failed` ("Our servers are currently
 * overloaded"), hitting `validateResponseQuality` -> `streaming upstream error`.
 */
function codexDelayedPreOutputOverload(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          [
            `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_fail", status: "in_progress" } })}\n\n`,
            `event: response.metadata\ndata: ${JSON.stringify({ type: "response.metadata" })}\n\n`,
          ].join("")
        )
      );
      setTimeout(() => {
        try {
          controller.enqueue(
            encoder.encode(
              `event: response.failed\ndata: ${JSON.stringify({
                type: "response.failed",
                response: {
                  id: "resp_fail",
                  status: "failed",
                  error: {
                    code: "server_error",
                    message: "Our servers are currently overloaded. Please try again later.",
                  },
                },
              })}\n\n`
            )
          );
          controller.close();
        } catch {
          // Stream may already be cancelled.
        }
      }, 15);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function openaiStreamFallback(text: string): Response {
  const response = {
    id: "resp_fallback_ok",
    object: "response",
    model: "gpt-6.1-sol",
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
    ],
    usage: { input_tokens: 12, output_tokens: 6 },
  };
  return new Response(
    [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_fallback_ok", status: "in_progress" } })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
      `data: [DONE]\n\n`,
    ].join(""),
    { headers: { "Content-Type": "text/event-stream" } }
  );
}

test("streaming Codex pre-output 502 evicts affinity and retries alternate Codex account before combo fallback", async () => {
  await h.settingsDb.updateSettings({
    fallbackStrategy: "fill-first",
    codexSessionAffinityTtlMs: AFFINITY_TTL_MS,
  });

  const first = await h.seedConnection("codex", { name: "degraded-codex", priority: 1 });
  const second = await h.seedConnection("codex", { name: "healthy-codex", priority: 2 });
  await updateProviderConnection(first.id, { accessToken: "tok-first", authType: "oauth" });
  await updateProviderConnection(second.id, { accessToken: "tok-second", authType: "oauth" });
  await h.seedConnection("openai", { apiKey: "tok-fallback" });
  const apiKey = await h.seedApiKey();

  await h.combosDb.createCombo({
    name: "gpt-6.1-sol-stream-retry",
    strategy: "priority",
    config: { maxRetries: 0, retryDelayMs: 0, failoverBeforeRetry: true },
    models: ["codex/gpt-6.1-sol", "openai/gpt-6.1-sol"],
  });

  const attempts: string[] = [];
  globalThis.fetch = async (url, init: RequestInit = {}) => {
    const address = String(url);
    if (address.includes("/usage")) {
      return new Response("{}", { headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("chatgpt.com/backend-api/codex/responses")) {
      const body = JSON.parse(String(init.body));
      if (body.instructions === "Reply with OK only.") {
        return codexStreamSuccess("OK");
      }
      const token = new Headers(init.headers).get("authorization");
      const account = token === "Bearer tok-first" ? "first" : "second";
      attempts.push(account);
      return account === "first"
        ? codexDelayedPreOutputOverload()
        : codexStreamSuccess("Alternate Codex streamed OK");
    }
    attempts.push("fallback");
    return openaiStreamFallback("Fallback should not be used");
  };

  const sessionHeader = "sess-codex-overload-recovery";
  const turn1 = await h.handleChat(
    h.buildRequest({
      url: "http://localhost/v1/responses",
      authKey: apiKey.key,
      headers: { "x-session-id": sessionHeader },
      body: {
        model: "gpt-6.1-sol-stream-retry",
        stream: true,
        input: [{ role: "user", content: "Turn 1" }],
      },
    })
  );

  assert.equal(turn1.status, 200);
  const turn1Body = await turn1.text();
  assert.match(turn1Body, /Alternate Codex streamed OK/);
  assert.deepEqual(attempts, ["first", "second"]);

  const affinityRows = getCodexAffinityRows();
  assert.equal(affinityRows.length, 1);
  assert.equal(
    affinityRows[0].connection_id,
    second.id,
    "affinity pin must move from degraded account to the healthy alternate Codex account"
  );

  // Turn 2 in the same session must stick to `second` without hitting `first`.
  attempts.length = 0;
  const turn2 = await h.handleChat(
    h.buildRequest({
      url: "http://localhost/v1/responses",
      authKey: apiKey.key,
      headers: { "x-session-id": sessionHeader },
      body: {
        model: "gpt-6.1-sol-stream-retry",
        stream: true,
        input: [{ role: "user", content: "Turn 2" }],
      },
    })
  );
  assert.equal(turn2.status, 200);
  assert.match(await turn2.text(), /Alternate Codex streamed OK/);
  assert.deepEqual(attempts, ["second"]);
});

test("streaming Codex pre-output 502 evicts affinity and falls back to next combo provider when all Codex accounts fail", async () => {
  await h.settingsDb.updateSettings({
    fallbackStrategy: "fill-first",
    codexSessionAffinityTtlMs: AFFINITY_TTL_MS,
  });

  const first = await h.seedConnection("codex", { name: "bad-codex-1", priority: 1 });
  const second = await h.seedConnection("codex", { name: "bad-codex-2", priority: 2 });
  await updateProviderConnection(first.id, { accessToken: "tok-first", authType: "oauth" });
  await updateProviderConnection(second.id, { accessToken: "tok-second", authType: "oauth" });
  await h.seedConnection("openai", { apiKey: "tok-fallback" });
  const apiKey = await h.seedApiKey();

  await h.combosDb.createCombo({
    name: "gpt-6.1-sol-stream-fallback",
    strategy: "priority",
    config: { maxRetries: 0, retryDelayMs: 0, failoverBeforeRetry: true },
    models: ["codex/gpt-6.1-sol", "openai/gpt-6.1-sol"],
  });

  const attempts: string[] = [];
  globalThis.fetch = async (url, init: RequestInit = {}) => {
    const address = String(url);
    if (address.includes("/usage")) {
      return new Response("{}", { headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("chatgpt.com/backend-api/codex/responses")) {
      const body = JSON.parse(String(init.body));
      if (body.instructions === "Reply with OK only.") {
        return codexStreamSuccess("OK");
      }
      const token = new Headers(init.headers).get("authorization");
      const account = token === "Bearer tok-first" ? "first" : "second";
      attempts.push(account);
      return codexDelayedPreOutputOverload();
    }
    attempts.push("fallback");
    return openaiStreamFallback("Fallback provider answered");
  };

  const res = await h.handleChat(
    h.buildRequest({
      url: "http://localhost/v1/responses",
      authKey: apiKey.key,
      headers: { "x-session-id": "sess-codex-all-overloaded" },
      body: {
        model: "gpt-6.1-sol-stream-fallback",
        stream: true,
        input: [{ role: "user", content: "Need fallback" }],
      },
    })
  );

  assert.equal(res.status, 200);
  assert.match(await res.text(), /Fallback provider answered/);
  assert.deepEqual(attempts, ["first", "second", "fallback"]);
  assert.deepEqual(
    getCodexAffinityRows(),
    [],
    "failed Codex accounts must not retain session affinity pin"
  );
});

test("streaming Codex pre-output 502 respects API key allowedConnections and evicts affinity before fallback", async () => {
  await h.settingsDb.updateSettings({
    fallbackStrategy: "fill-first",
    codexSessionAffinityTtlMs: AFFINITY_TTL_MS,
  });

  const first = await h.seedConnection("codex", { name: "allowed-codex", priority: 1 });
  const second = await h.seedConnection("codex", { name: "disallowed-codex", priority: 2 });
  await updateProviderConnection(first.id, { accessToken: "tok-first", authType: "oauth" });
  await updateProviderConnection(second.id, { accessToken: "tok-second", authType: "oauth" });
  const fallback = await h.seedConnection("openai", { apiKey: "tok-fallback" });

  await h.combosDb.createCombo({
    name: "gpt-6.1-sol-allowlist",
    strategy: "priority",
    config: { maxRetries: 0, retryDelayMs: 0, failoverBeforeRetry: true },
    models: ["codex/gpt-6.1-sol", "openai/gpt-6.1-sol"],
  });

  const apiKey = await h.seedApiKey({ allowedConnections: [first.id, fallback.id] });

  const attempts: string[] = [];
  globalThis.fetch = async (url, init: RequestInit = {}) => {
    const address = String(url);
    if (address.includes("/usage")) {
      return new Response("{}", { headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("chatgpt.com/backend-api/codex/responses")) {
      const body = JSON.parse(String(init.body));
      if (body.instructions === "Reply with OK only.") {
        return codexStreamSuccess("OK");
      }
      const token = new Headers(init.headers).get("authorization");
      const account = token === "Bearer tok-first" ? "first" : "second";
      attempts.push(account);
      return codexDelayedPreOutputOverload();
    }
    attempts.push("fallback");
    return openaiStreamFallback("Fallback allowed");
  };

  const res = await h.handleChat(
    h.buildRequest({
      url: "http://localhost/v1/responses",
      authKey: apiKey.key,
      headers: { "x-session-id": "sess-codex-allowlist" },
      body: {
        model: "gpt-6.1-sol-allowlist",
        stream: true,
        input: [{ role: "user", content: "Allowlist check" }],
      },
    })
  );

  assert.equal(res.status, 200);
  assert.match(await res.text(), /Fallback allowed/);
  assert.deepEqual(attempts, ["first", "fallback"]);
  assert.deepEqual(getCodexAffinityRows(), []);
});
