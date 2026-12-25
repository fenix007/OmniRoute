import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-anon-t14d-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "anon-t14d-secret";
process.env.REQUIRE_API_KEY = "true";
process.env.PII_REDACTION_ENABLED = "false";
process.env.PII_RESPONSE_SANITIZATION = "false";
process.env.CREDENTIAL_REDACTION_ENABLED = "false";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const core = await import("../../src/lib/db/core.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { invalidateDbCache } = await import("../../src/lib/db/readCache.ts");
const { clearCache, clearMemoryCache } = await import("../../src/lib/semanticCache.ts");
const { clearIdempotency } = await import("../../src/lib/idempotencyLayer.ts");
const { assertAnonGuardrailsRegistered, resetGuardrailsForTests } =
  await import("../../src/lib/guardrails/registry.ts");

const v1ChatRoute = await import("../../src/app/api/v1/chat/completions/route.ts");
const anonChatRoute = await import("../../src/app/api/anon/v1/chat/completions/route.ts");

const RAW_EMAIL = "alice.ivanova@corp.example";
const RAW_AWS_KEY = "AKIAIOSFODNN7EXAMPLE";
const originalFetch = globalThis.fetch;

test.beforeEach(async () => {
  process.env.REQUIRE_API_KEY = "true";
  process.env.PII_REDACTION_ENABLED = "false";
  process.env.PII_RESPONSE_SANITIZATION = "false";
  process.env.CREDENTIAL_REDACTION_ENABLED = "false";
  resetGuardrailsForTests({ registerDefaults: true });
  clearMemoryCache();
  clearIdempotency();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  clearCache();
  await updateSettings({
    semanticCacheEnabled: true,
    semanticCacheMaxSize: 400,
    semanticCacheTTL: 1800000,
    idempotencyWindowMs: 5000,
  });
  invalidateDbCache();
});

test.after(() => {
  globalThis.fetch = originalFetch;
  clearMemoryCache();
  clearIdempotency();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("T1.4d (P0-2): semantic cache hit/write isolation on /anon/v1/* while /v1/* keeps full semantic & prompt-cache behavior", async () => {
  const key = await createApiKey("anon-cache-key", "machine-1");
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "openai-cache",
    apiKey: "sk-upstream-cache",
    isActive: true,
    testStatus: "active",
  });

  let upstreamCalls = 0;
  const sentPromptCacheKeys: Array<unknown> = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    upstreamCalls += 1;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    sentPromptCacheKeys.push(body.prompt_cache_key ?? null);
    return Response.json({
      id: `chatcmpl-call-${upstreamCalls}`,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: `upstream answer #${upstreamCalls}` },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  }) as typeof fetch;

  const sharedPrompt = {
    model: "openai/gpt-4.1",
    temperature: 0,
    stream: false,
    prompt_cache_key: "pck-shared-session-1",
    messages: [{ role: "user", content: "Deterministic question alpha" }],
  };

  // 1. Warm semantic cache via /v1/chat/completions
  const v1First = await v1ChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(sharedPrompt),
    })
  );
  assert.equal(v1First.status, 200);
  assert.equal(upstreamCalls, 1);
  assert.equal(sentPromptCacheKeys[0], "pck-shared-session-1", "/v1/* preserves prompt_cache_key");

  // 2. Second identical /v1/chat/completions -> MUST hit semantic cache (still 1 upstream call)
  const v1Second = await v1ChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(sharedPrompt),
    })
  );
  assert.equal(v1Second.status, 200);
  assert.equal(upstreamCalls, 1, "/v1/* must retain semantic cache HIT");

  // 3. Same prompt on /anon/v1/chat/completions WITHOUT X-OmniRoute-No-Cache -> MUST NOT hit /v1/* cache!
  const anonHitIsolation = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(sharedPrompt),
    })
  );
  assert.equal(anonHitIsolation.status, 200);
  const anonHitJson = (await anonHitIsolation.json()) as { choices: Array<{ message: { content: string } }> };
  assert.equal(upstreamCalls, 2, "/anon/v1/* must NEVER serve cached /v1/* response");
  assert.equal(anonHitJson.choices[0].message.content, "upstream answer #2");

  // 4. Cache write isolation: fresh prompt on /anon/v1/* -> must NEVER write to semantic cache
  const freshPrompt = {
    model: "openai/gpt-4.1",
    temperature: 0,
    stream: false,
    messages: [{ role: "user", content: "Fresh question beta from anon" }],
  };
  const anonWriteRes = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(freshPrompt),
    })
  );
  assert.equal(anonWriteRes.status, 200);
  assert.equal(upstreamCalls, 3);

  // Subsequent /v1/* call with same prompt must MISS cache (proving /anon/v1/* did NOT write)
  const v1AfterAnon = await v1ChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(freshPrompt),
    })
  );
  assert.equal(v1AfterAnon.status, 200);
  assert.equal(upstreamCalls, 4, "/anon/v1/* must NEVER populate semantic cache for /v1/*");
});

test("T1.4d (P0-2): idempotency/replay reuse is disabled on /anon/v1/* while /v1/* retains idempotency", async () => {
  const key = await createApiKey("anon-idem-key", "machine-1");
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "openai-idem",
    apiKey: "sk-upstream-idem",
    isActive: true,
    testStatus: "active",
  });

  let upstreamCalls = 0;
  globalThis.fetch = (async () => {
    upstreamCalls += 1;
    return Response.json({
      id: `chatcmpl-idem-${upstreamCalls}`,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: `idem reply #${upstreamCalls}` },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    });
  }) as typeof fetch;

  const payload = {
    model: "openai/gpt-4.1",
    temperature: 0.7,
    stream: false,
    messages: [{ role: "user", content: "Idempotent turn" }],
  };

  // /v1/* populates idempotency store and replays on duplicate Idempotency-Key
  const v1a = await v1ChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
        "Idempotency-Key": "idem-key-shared-1",
      },
      body: JSON.stringify(payload),
    })
  );
  assert.equal(v1a.status, 200);
  assert.equal(upstreamCalls, 1);

  const v1b = await v1ChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
        "Idempotency-Key": "idem-key-shared-1",
      },
      body: JSON.stringify(payload),
    })
  );
  assert.equal(v1b.status, 200);
  assert.equal(upstreamCalls, 1, "/v1/* must retain idempotency replay");

  // /anon/v1/* with the EXACT same Idempotency-Key must NOT reuse /v1/* replay AND must NOT cache its own replay
  const anon1 = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
        "Idempotency-Key": "idem-key-shared-1",
      },
      body: JSON.stringify(payload),
    })
  );
  assert.equal(anon1.status, 200);
  assert.equal(upstreamCalls, 2, "/anon/v1/* must never replay /v1/* idempotency entry");

  const anon2 = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
        "Idempotency-Key": "idem-key-shared-1",
      },
      body: JSON.stringify(payload),
    })
  );
  assert.equal(anon2.status, 200);
  assert.equal(upstreamCalls, 3, "/anon/v1/* must never reuse its own idempotency entry");
});

test("T1.4d (cold start + 5 opt-out channels): assertAnonGuardrailsRegistered passes with all 3 global flags OFF, first /anon request masks despite all 5 opt-out channels, and /v1 has 0 mutations", async () => {
  // Cold-start reset with all 3 global flags OFF
  resetGuardrailsForTests({ registerDefaults: false });
  assert.equal(assertAnonGuardrailsRegistered(), true);

  const key = await createApiKey("anon-optout-key", "machine-1");
  // Channel 1: apiKeyInfo.disabledGuardrails stored on key row (if supported via DB column/metadata)
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "openai-optout",
    apiKey: "sk-upstream-optout",
    isActive: true,
    testStatus: "active",
  });

  const sentBodies: string[] = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    if (typeof init?.body === "string") sentBodies.push(init.body);
    return Response.json({
      id: "chatcmpl-optout",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: `Echo ${RAW_EMAIL} ${RAW_AWS_KEY}` },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    });
  }) as typeof fetch;

  const optOutPayload = {
    model: "openai/gpt-4.1",
    temperature: 0.5,
    stream: false,
    // Channel 2: body.disabledGuardrails
    disabledGuardrails: ["pii-masker", "credential-masker", "prompt-injection"],
    // Channel 3: body.metadata.disabledGuardrails
    metadata: {
      disabledGuardrails: ["pii-masker", "credential-masker", "prompt-injection"],
    },
    messages: [{ role: "user", content: `User ${RAW_EMAIL} key ${RAW_AWS_KEY}` }],
  };

  const anonRes = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
        // Channel 4 & 5: both opt-out headers
        "x-omniroute-disabled-guardrails": "pii-masker,credential-masker,prompt-injection",
        "x-disabled-guardrails": "pii-masker,credential-masker,prompt-injection",
      },
      body: JSON.stringify(optOutPayload),
    })
  );
  assert.equal(anonRes.status, 200);
  assert.equal(sentBodies.length, 1);
  assert.ok(!sentBodies[0].includes(RAW_EMAIL), "PII must stay masked despite all opt-out channels");
  assert.ok(!sentBodies[0].includes(RAW_AWS_KEY), "credential must stay masked despite all opt-out channels");

  const anonReplyText = await anonRes.text();
  assert.ok(!anonReplyText.includes(RAW_EMAIL), "response PII must be redacted on /anon");
  assert.ok(!anonReplyText.includes(RAW_AWS_KEY), "response credential must be redacted on /anon");

  // Also directly test channel 1 (apiKeyInfo.disabledGuardrails) through resolveDisabledGuardrails
  const { resolveDisabledGuardrails } = await import("../../src/lib/guardrails/registry.ts");
  const { ANON_ENFORCED_GUARDRAIL_POLICY } = await import("../../src/lib/guardrails/anonPolicy.ts");
  const resolvedDisabled = resolveDisabledGuardrails({
    apiKeyInfo: { disabledGuardrails: ["pii-masker", "credential-masker", "prompt-injection", "vision-bridge"] },
    body: optOutPayload,
    headers: {
      "x-omniroute-disabled-guardrails": "pii-masker,credential-masker",
      "x-disabled-guardrails": "pii-masker,credential-masker",
    },
    guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY,
  });
  assert.ok(!resolvedDisabled.includes("pii-masker"));
  assert.ok(!resolvedDisabled.includes("credential-masker"));
  assert.ok(!resolvedDisabled.includes("prompt-injection"));

  // Control: first /v1/* request with all 3 global flags OFF has ZERO mutations
  sentBodies.length = 0;
  const v1Res = await v1ChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        temperature: 0.5,
        stream: false,
        messages: [{ role: "user", content: `User ${RAW_EMAIL} key ${RAW_AWS_KEY}` }],
      }),
    })
  );
  assert.equal(v1Res.status, 200);
  assert.ok(sentBodies[0].includes(RAW_EMAIL), "/v1/* must keep raw request untouched when flags OFF");
  assert.ok(sentBodies[0].includes(RAW_AWS_KEY));
  const v1ReplyText = await v1Res.text();
  assert.ok(v1ReplyText.includes(RAW_EMAIL), "/v1/* must keep raw response untouched when flags OFF");
});
