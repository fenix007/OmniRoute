import test from "node:test";
import assert from "node:assert/strict";
import {
  auth,
  cleanupStorage,
  providersDb,
  resetStorage,
  seedConnection,
} from "./_fixtures/sseAuthHarness";

const health = await import("../../open-sse/services/codexConnectionHealth.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

const MIN = 60_000;

test.beforeEach(async () => {
  health.resetCodexConnectionHealth();
  await resetStorage();
});

test.after(async () => {
  health.resetCodexConnectionHealth();
  cleanupStorage();
});

test("markAccountUnavailable escalates Codex 502 overload cooldowns (2m -> 10m -> 30m) without double-counting concurrent marks", async () => {
  const conn = await seedConnection("codex", { name: "throttled@example.com" });

  // 1st overload -> 2m quarantine
  const first = await auth.markAccountUnavailable(
    conn.id,
    502,
    "Our servers are currently overloaded. Please try again later.",
    "codex",
    "gpt-6.1-sol"
  );
  assert.equal(first.shouldFallback, true);
  assert.equal(first.cooldownMs, 2 * MIN);

  // Concurrent duplicate mark while cooldown is still active must NOT escalate to 10m.
  const duplicate = await auth.markAccountUnavailable(
    conn.id,
    502,
    "Our servers are currently overloaded. Please try again later.",
    "codex",
    "gpt-6.1-sol"
  );
  assert.equal(duplicate.shouldFallback, true);
  assert.ok(duplicate.cooldownMs > 0 && duplicate.cooldownMs <= 2 * MIN);

  // Simulate cooldown expiry & recovery, then 2nd overload -> 10m quarantine
  await providersDb.updateProviderConnection(conn.id, {
    rateLimitedUntil: null,
    testStatus: "active",
  });
  const second = await auth.markAccountUnavailable(
    conn.id,
    502,
    "Our servers are currently overloaded. Please try again later.",
    "codex",
    "gpt-6.1-sol"
  );
  assert.equal(second.cooldownMs, 10 * MIN);

  // Simulate cooldown expiry & recovery, then 3rd overload -> 30m quarantine
  await providersDb.updateProviderConnection(conn.id, {
    rateLimitedUntil: null,
    testStatus: "active",
  });
  const third = await auth.markAccountUnavailable(
    conn.id,
    503,
    "server_is_overloaded",
    "codex",
    "gpt-6.1-sol"
  );
  assert.equal(third.cooldownMs, 30 * MIN);
});

test("markAccountUnavailable keeps normal short cooldown for non-overload Codex 502", async () => {
  const conn = await seedConnection("codex", { name: "transient@example.com" });
  const result = await auth.markAccountUnavailable(
    conn.id,
    502,
    "upstream connect error or disconnect/reset before headers",
    "codex",
    "gpt-6.1-sol"
  );
  assert.equal(result.shouldFallback, true);
  assert.ok(result.cooldownMs < 2 * MIN, `expected short cooldown, got ${result.cooldownMs}`);
});

test("createSSEStream passthrough reports OpenAI no-credits response.failed as 429 instead of 502", async () => {
  let failurePayload: { status?: number; message?: string; code?: string } | null = null;
  const encoder = new TextEncoder();
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            type: "response.failed",
            response: {
              id: "resp_no_credits",
              object: "response",
              model: "gpt-6.1-sol",
              status: "failed",
              error: {
                code: "server_error",
                message:
                  "You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.",
              },
            },
          })}\n\n`
        )
      );
      controller.close();
    },
  });

  const stream = createSSEStream({
    mode: "passthrough",
    sourceFormat: FORMATS.OPENAI_RESPONSES,
    provider: "openai",
    model: "gpt-6.1-sol",
    body: { input: "hello" },
    onFailure(payload: { status?: number; message?: string; code?: string }) {
      failurePayload = payload;
    },
  });

  await assert.rejects(new Response(input.pipeThrough(stream)).text(), /no credits remaining/i);

  assert.ok(failurePayload, "expected onFailure payload");
  assert.equal(failurePayload.status, 429);
  assert.match(failurePayload.message ?? "", /no credits remaining/i);
});
