import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-anon-t14c-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "anon-t14c-secret";
process.env.REQUIRE_API_KEY = "true";
process.env.PII_REDACTION_ENABLED = "false";
process.env.PII_RESPONSE_SANITIZATION = "false";
process.env.CREDENTIAL_REDACTION_ENABLED = "false";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const core = await import("../../src/lib/db/core.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { createRelayToken } = await import("../../src/lib/db/relayProxies.ts");
const { resetBifrostCooldowns } =
  await import("../../src/shared/services/bifrost/bifrostRouting.ts");
const { guardrailRegistry, resetGuardrailsForTests } =
  await import("../../src/lib/guardrails/registry.ts");
const { BaseGuardrail } = await import("../../src/lib/guardrails/base.ts");
const { withInjectionGuard } = await import("../../src/middleware/promptInjectionGuard.ts");
const { ANON_ENFORCED_GUARDRAIL_POLICY, runWithRequestGuardrailPolicy } =
  await import("../../src/lib/guardrails/anonPolicy.ts");
const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");
const { wrapRequestListenerWithAnonPathGuard } =
  await import("../../scripts/dev/anon-path-guard.mjs");

const anonChatRoute = await import("../../src/app/api/anon/v1/chat/completions/route.ts");
const anonMessagesRoute = await import("../../src/app/api/anon/v1/messages/route.ts");
const anonResponsesRoute = await import("../../src/app/api/anon/v1/responses/route.ts");
const bifrostRelayRoute =
  await import("../../src/app/api/v1/relay/chat/completions/bifrost/route.ts");

const SIDECAR = "http://127.0.0.1:8080";
const RAW_EMAIL = "secret.user@corp.example";
const RAW_AWS_KEY = "AKIAIOSFODNN7EXAMPLE";
const originalFetch = globalThis.fetch;

function openAiOk(content = "clean response") {
  return Response.json({
    id: "chatcmpl-t14c",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
  });
}

test.beforeEach(() => {
  process.env.REQUIRE_API_KEY = "true";
  process.env.PII_REDACTION_ENABLED = "false";
  process.env.PII_RESPONSE_SANITIZATION = "false";
  process.env.CREDENTIAL_REDACTION_ENABLED = "false";
  process.env.BIFROST_BASE_URL = SIDECAR;
  process.env.BIFROST_ENABLED = "1";
  process.env.BIFROST_API_KEY = "bifrost-sidecar-secret";
  process.env.OMNIROUTE_RELAY_BACKEND = "bifrost";
  resetBifrostCooldowns();
  resetGuardrailsForTests({ registerDefaults: true });
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(() => {
  globalThis.fetch = originalFetch;
  delete process.env.BIFROST_BASE_URL;
  delete process.env.BIFROST_ENABLED;
  delete process.env.BIFROST_API_KEY;
  delete process.env.OMNIROUTE_RELAY_BACKEND;
  resetGuardrailsForTests({ registerDefaults: true });
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

// ── 1. P0-C / #24076: Bifrost sidecar NEVER invoked on /anon/v1/chat/completions or /anon/v1/messages ──

test("T1.4c (P0-C / #24076): Bifrost fast-path is unconditionally bypassed on /anon/v1/chat/completions and /anon/v1/messages even when sidecar is active and global flags are OFF", async () => {
  const key = await createApiKey("anon-bifrost-key", "machine-1");
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "openai-t14c",
    apiKey: "sk-upstream-openai",
    isActive: true,
    testStatus: "active",
  });

  const sent: Array<{ url: string; sidecar: boolean; body: string }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === "string" ? init.body : "";
    sent.push({ url, sidecar: url.startsWith(SIDECAR), body });
    return openAiOk(`reply without ${RAW_EMAIL} or ${RAW_AWS_KEY}`);
  }) as typeof fetch;

  const chatRes = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        stream: false,
        messages: [{ role: "user", content: `Contact ${RAW_EMAIL} and ${RAW_AWS_KEY}` }],
      }),
    })
  );
  assert.equal(chatRes.status, 200);
  const chatReplyText = await chatRes.text();
  assert.ok(!chatReplyText.includes(RAW_EMAIL), "post-call PII redaction must sanitize response");
  assert.ok(!chatReplyText.includes(RAW_AWS_KEY), "post-call credential redaction must sanitize response");

  const msgRes = await anonMessagesRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        Authorization: `Bearer ${key.key}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        max_tokens: 32,
        stream: false,
        messages: [{ role: "user", content: `Contact ${RAW_EMAIL} and ${RAW_AWS_KEY}` }],
      }),
    })
  );
  assert.equal(msgRes.status, 200);
  const msgReplyText = await msgRes.text();
  assert.ok(!msgReplyText.includes(RAW_EMAIL));
  assert.ok(!msgReplyText.includes(RAW_AWS_KEY));

  assert.ok(sent.length >= 2, "both requests must dispatch to native upstream");
  assert.equal(
    sent.filter((c) => c.sidecar).length,
    0,
    "Bifrost sidecar MUST NEVER be invoked on /anon/v1/*"
  );
  for (const c of sent) {
    assert.ok(!c.body.includes(RAW_EMAIL), `raw email leaked to ${c.url}`);
    assert.ok(!c.body.includes(RAW_AWS_KEY), `raw AWS key leaked to ${c.url}`);
  }
});

// ── 2. P0-1 / #24082: /anon/v1/relay/** and /bifrost hard denied; /v1/relay/.../bifrost blocked under redaction ──

test("T1.4c (P0-1 / #24082): /anon/v1/relay/** & /bifrost (incl. uppercase/encoded) fail closed with 0 sidecar calls; dedicated /v1/relay/.../bifrost blocks when redaction is active", async () => {
  const key = await createApiKey("anon-relay-deny", "machine-1");
  let sidecarCalls = 0;
  globalThis.fetch = (async () => {
    sidecarCalls += 1;
    return openAiOk();
  }) as typeof fetch;

  const relayPaths: Array<{ path: string; expectedStatus: number }> = [
    { path: "/anon/v1/relay/chat/completions", expectedStatus: 404 },
    { path: "/anon/v1/relay/chat/completions/bifrost", expectedStatus: 404 },
    { path: "/ANON/V1/relay/chat/completions/bifrost", expectedStatus: 404 },
    { path: "/anon/v1/relay%2fchat%2fcompletions%2fbifrost", expectedStatus: 400 },
    { path: "/anon/v1/relay/chat/completions//bifrost", expectedStatus: 400 },
    { path: "/anon/v1/relay/../relay/chat/completions/bifrost", expectedStatus: 400 },
  ];

  for (const { path: rawPath, expectedStatus } of relayPaths) {
    let wireStatus = 0;
    let passedThrough = false;
    const wireGuard = wrapRequestListenerWithAnonPathGuard(() => {
      passedThrough = true;
    });
    wireGuard(
      { url: rawPath, method: "POST" },
      {
        setHeader() {},
        end() {},
        set statusCode(code: number) {
          wireStatus = code;
        },
        get statusCode() {
          return wireStatus;
        },
      }
    );
    assert.equal(passedThrough, false);
    assert.equal(wireStatus, expectedStatus, `wire guard expected ${expectedStatus} for ${rawPath}`);

    if (!rawPath.includes("/../")) {
      const pipeRes = await runAuthzPipeline(
        new NextRequest(`http://127.0.0.1:20128${rawPath}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${key.key}` },
        }),
        { enforce: true }
      );
      assert.equal(pipeRes.status, expectedStatus, `pipeline expected ${expectedStatus} for ${rawPath}`);
    }
  }

  // Dedicated /api/v1/relay/chat/completions/bifrost refuses when global redaction is active
  process.env.PII_REDACTION_ENABLED = "true";
  const relayToken = createRelayToken({ name: "bifrost-block-test" }).rawToken;
  const bifrostRes = await bifrostRelayRoute.POST(
    new Request("http://127.0.0.1:20128/api/v1/relay/chat/completions/bifrost", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${relayToken}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        messages: [{ role: "user", content: `Send ${RAW_EMAIL}` }],
      }),
    })
  );
  assert.equal(bifrostRes.status, 403);
  const bifrostBody = (await bifrostRes.json()) as { error?: { code?: string } };
  assert.equal(bifrostBody.error?.code, "bifrost_redaction_bypass_blocked");
  assert.equal(sidecarCalls, 0, "0 sidecar calls allowed across all denied relay paths");
});

// ── 3. P0-4: Independent fault-injection tests for withInjectionGuard, PIIMasker, CredentialMasker ──

test("T1.4c (P0-4): independent fault injection in withInjectionGuard, PIIMaskerGuardrail, and CredentialMaskerGuardrail each fail closed with 503 guardrail_fail_closed and 0 leaked bytes", async () => {
  const key = await createApiKey("anon-fault-inj", "machine-1");
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "openai-fault",
    apiKey: "sk-upstream-fault",
    isActive: true,
    testStatus: "active",
  });

  // (a) withInjectionGuard exception under enforce_anon -> 503 guardrail_fail_closed
  let handlerCalled = false;
  const throwingWrapped = withInjectionGuard(
    async () => {
      handlerCalled = true;
      return new Response("should not run", { status: 200 });
    },
    // Passing a throwing getter on options triggers catch inside withInjectionGuard
    {
      get logger() {
        throw new Error(`simulated injection guard crash on ${RAW_EMAIL}`);
      },
    }
  );
  const injRes = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    throwingWrapped(
      new Request("http://127.0.0.1:20128/api/anon/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-4.1", messages: [{ role: "user", content: RAW_EMAIL }] }),
      })
    )
  );
  assert.equal(handlerCalled, false, "downstream handler must NOT run after injection guard crash");
  assert.equal(injRes.status, 503);
  const injJson = (await injRes.json()) as { type?: string; error?: { code?: string } };
  assert.equal(injJson.type, "error");
  assert.equal(injJson.error?.code, "guardrail_fail_closed");
  assert.ok(!JSON.stringify(injJson).includes(RAW_EMAIL));

  // (b) PIIMaskerGuardrail pre-call throw -> 503 guardrail_fail_closed, 0 upstream calls, 0 raw logs
  let upstreamCalls = 0;
  globalThis.fetch = (async () => {
    upstreamCalls += 1;
    return openAiOk(`reply ${RAW_EMAIL}`);
  }) as typeof fetch;

  class ThrowingPiiPre extends BaseGuardrail {
    constructor() {
      super("pii-masker", { enabled: true, priority: 10 });
    }
    async preCall(): Promise<never> {
      throw new Error(`pii crash ${RAW_EMAIL}`);
    }
  }
  guardrailRegistry.register(new ThrowingPiiPre());

  const piiPreRes = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        stream: false,
        messages: [{ role: "user", content: `Leaked ${RAW_EMAIL} ${RAW_AWS_KEY}` }],
      }),
    })
  );
  assert.equal(piiPreRes.status, 503);
  const piiPreBody = await piiPreRes.text();
  assert.equal(JSON.parse(piiPreBody).error?.code, "guardrail_fail_closed");
  assert.ok(!piiPreBody.includes(RAW_EMAIL));
  assert.equal(upstreamCalls, 0, "0 upstream calls after PIIMasker pre-call exception");

  // (c) CredentialMaskerGuardrail pre-call throw -> 503 guardrail_fail_closed, 0 upstream calls
  resetGuardrailsForTests({ registerDefaults: true });
  class ThrowingCredPre extends BaseGuardrail {
    constructor() {
      super("credential-masker", { enabled: true, priority: 9 });
    }
    async preCall(): Promise<never> {
      throw new Error(`cred crash ${RAW_AWS_KEY}`);
    }
  }
  guardrailRegistry.register(new ThrowingCredPre());

  const credPreRes = await anonResponsesRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        stream: false,
        input: `Secret ${RAW_AWS_KEY}`,
      }),
    })
  );
  assert.equal(credPreRes.status, 503);
  const credPreBody = await credPreRes.text();
  assert.equal(JSON.parse(credPreBody).error?.code, "guardrail_fail_closed");
  assert.ok(!credPreBody.includes(RAW_AWS_KEY));
  assert.equal(upstreamCalls, 0, "0 upstream calls after CredentialMasker pre-call exception");

  // (d) Post-call throw in PIIMaskerGuardrail -> 503 guardrail_fail_closed, 0 raw response leaked
  resetGuardrailsForTests({ registerDefaults: true });
  class ThrowingPiiPost extends BaseGuardrail {
    constructor() {
      super("pii-masker", { enabled: true, priority: 10 });
    }
    async postCall(): Promise<never> {
      throw new Error(`post-call crash ${RAW_EMAIL}`);
    }
  }
  guardrailRegistry.register(new ThrowingPiiPost());

  const postRes = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        stream: false,
        messages: [{ role: "user", content: "hello" }],
      }),
    })
  );
  assert.equal(postRes.status, 503);
  const postBody = await postRes.text();
  assert.equal(JSON.parse(postBody).error?.code, "guardrail_fail_closed");
  assert.ok(!postBody.includes(RAW_EMAIL), "raw upstream PII must not leak on post-call crash");

  // Verify ALL persisted DB logs contain ZERO raw PII/secrets from failed-closed requests
  const db = core.getDbInstance();
  for (const table of ["call_logs", "request_detail_logs"]) {
    const rows = db.prepare(`SELECT * FROM ${table}`).all();
    for (const row of rows) {
      const serialized = JSON.stringify(row);
      assert.ok(!serialized.includes(RAW_EMAIL), `raw email leaked to ${table}`);
      assert.ok(!serialized.includes(RAW_AWS_KEY), `raw AWS key leaked to ${table}`);
    }
  }
});
