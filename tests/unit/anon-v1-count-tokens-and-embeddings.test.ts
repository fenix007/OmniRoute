import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-anon-t14b-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "anon-t14b-secret";
process.env.REQUIRE_API_KEY = "true";
process.env.PII_REDACTION_ENABLED = "false";
process.env.PII_RESPONSE_SANITIZATION = "false";
process.env.CREDENTIAL_REDACTION_ENABLED = "false";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const core = await import("../../src/lib/db/core.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { createProviderConnection, createProviderNode } =
  await import("../../src/lib/db/providers.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { invalidateDbCache } = await import("../../src/lib/db/readCache.ts");
const { getExecutor } = await import("../../open-sse/executors/index.ts");
const { guardrailRegistry, resetGuardrailsForTests } =
  await import("../../src/lib/guardrails/registry.ts");
const { BaseGuardrail } = await import("../../src/lib/guardrails/base.ts");

const v1CountTokensRoute = await import("../../src/app/api/v1/messages/count_tokens/route.ts");
const anonCountTokensRoute =
  await import("../../src/app/api/anon/v1/messages/count_tokens/route.ts");
const v1EmbeddingsRoute = await import("../../src/app/api/v1/embeddings/route.ts");
const anonEmbeddingsRoute = await import("../../src/app/api/anon/v1/embeddings/route.ts");

const originalFetch = globalThis.fetch;

const RAW_EMAIL = "ivan.petrov@example.com";
const RAW_SSN = "123-45-6789";
const RAW_AWS_KEY = "AKIAIOSFODNN7EXAMPLE";

function embeddingOkResponse() {
  return Response.json({
    object: "list",
    data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
    model: "text-embedding-3-small",
    usage: { prompt_tokens: 5, total_tokens: 5 },
  });
}

test.beforeEach(() => {
  process.env.REQUIRE_API_KEY = "true";
  process.env.PII_REDACTION_ENABLED = "false";
  process.env.PII_RESPONSE_SANITIZATION = "false";
  process.env.CREDENTIAL_REDACTION_ENABLED = "false";
  resetGuardrailsForTests({ registerDefaults: true });
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(() => {
  globalThis.fetch = originalFetch;
  resetGuardrailsForTests({ registerDefaults: true });
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

// ── P0-A: /anon/v1/messages/count_tokens and /anon/v1/v1/messages/count_tokens ──

test("T1.4b (P0-A): both /anon/v1/messages/count_tokens and /anon/v1/v1/messages/count_tokens are strictly local-only (0 executor.countTokens calls, 0 upstream bytes)", async () => {
  const key = await createApiKey("anon-count-tokens-key", "machine-1");
  await createProviderConnection({
    provider: "anthropic",
    authType: "apikey",
    name: "anthropic-count",
    apiKey: "sk-ant-test-key",
    isActive: true,
    testStatus: "active",
  });

  const anthropicExecutor = await getExecutor("anthropic");
  const originalCountTokens = anthropicExecutor.countTokens;
  let executorCountCalls = 0;
  let outboundFetchCalls = 0;

  anthropicExecutor.countTokens = (async () => {
    executorCountCalls += 1;
    return { input_tokens: 999, source: "provider" };
  }) as typeof anthropicExecutor.countTokens;

  globalThis.fetch = (async () => {
    outboundFetchCalls += 1;
    return Response.json({ input_tokens: 999 });
  }) as typeof fetch;

  try {
    const payload = {
      model: "anthropic/claude-sonnet-4-5",
      messages: [
        { role: "user", content: `Contact ${RAW_EMAIL} SSN ${RAW_SSN} AWS ${RAW_AWS_KEY}` },
      ],
    };

    for (const url of [
      "http://127.0.0.1:20128/anon/v1/messages/count_tokens",
      "http://127.0.0.1:20128/anon/v1/v1/messages/count_tokens",
    ]) {
      const res = await anonCountTokensRoute.POST(
        new Request(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${key.key}`,
          },
          body: JSON.stringify(payload),
        })
      );
      assert.equal(res.status, 200, `${url} must return 200 local estimate`);
      const body = (await res.json()) as { input_tokens: number; source?: string };
      assert.ok(body.input_tokens > 0, "local estimate must be positive");
      assert.notEqual(body.input_tokens, 999, "must NOT return upstream provider count");
    }

    assert.equal(executorCountCalls, 0, "executor.countTokens() MUST NEVER be invoked on /anon");
    assert.equal(outboundFetchCalls, 0, "0 outbound fetch calls permitted on /anon count_tokens");

    // Control: standard /v1/messages/count_tokens still calls upstream executor.countTokens()
    const stdRes = await v1CountTokensRoute.POST(
      new Request("http://127.0.0.1:20128/v1/messages/count_tokens", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key.key}`,
        },
        body: JSON.stringify(payload),
      })
    );
    assert.equal(stdRes.status, 200);
    assert.equal(executorCountCalls, 1, "standard /v1 count_tokens keeps upstream counting");
  } finally {
    anthropicExecutor.countTokens = originalCountTokens;
  }
});

// ── P0-B: /anon/v1/embeddings across ALL 4 dispatch branches + fail-closed + clientRawRequest scrub ──

test("T1.4b (P0-B): /anon/v1/embeddings masks PII & credentials before dispatch across all 4 branches (external, dynamic node, local/self-hosted, combo) and scrubs logs while /v1/embeddings stays unmodified", async () => {
  const key = await createApiKey("anon-emb-key", "machine-1");

  // Branch 1: External provider (openai)
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "openai-emb",
    apiKey: "sk-upstream-openai",
    isActive: true,
    testStatus: "active",
  });

  // Branch 2: Dynamic provider node (private no-auth host via dynamicNodeIdByPrefix)
  await createProviderNode({
    id: "openai-compatible-embeddings-dynemb",
    type: "openai-compatible",
    name: "Dynamic Emb Node",
    prefix: "dynemb",
    apiType: "embeddings",
    baseUrl: "http://127.0.0.1:18080/v1",
  });
  invalidateDbCache("provider_nodes");

  // Branch 3: Local/self-hosted provider (ollama-local -> isLocalEmbeddingProvider)
  await createProviderConnection({
    provider: "ollama-local",
    authType: "apikey",
    name: "ollama-local",
    apiKey: "ollama",
    isActive: true,
    testStatus: "active",
    providerSpecificData: { baseUrl: "http://127.0.0.1:11434/v1" },
  });

  // Branch 4: Embedding combo
  await createCombo({
    id: "combo-emb-1",
    name: "emb-combo",
    strategy: "priority",
    models: ["openai/text-embedding-3-small"],
    isActive: true,
  });

  const capturedBodies: Array<{ url: string; rawBody: string }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    const rawBody = typeof init?.body === "string" ? init.body : "";
    capturedBodies.push({ url, rawBody });
    return embeddingOkResponse();
  }) as typeof fetch;

  const sensitiveText = `Email ${RAW_EMAIL}, SSN ${RAW_SSN}, AWS ${RAW_AWS_KEY}`;

  const cases: Array<{ label: string; model: string; input: unknown }> = [
    { label: "external string", model: "openai/text-embedding-3-small", input: sensitiveText },
    {
      label: "external string[]",
      model: "openai/text-embedding-3-small",
      input: [sensitiveText, `Second ${RAW_EMAIL}`],
    },
    { label: "external token array", model: "openai/text-embedding-3-small", input: [101, 202, 303] },
    { label: "dynamic provider node", model: "dynemb/bge-m3", input: sensitiveText },
    { label: "local/self-hosted ollama-local", model: "ollama-local/nomic-embed-text", input: sensitiveText },
    { label: "embedding combo", model: "combo/emb-combo", input: sensitiveText },
  ];

  for (const c of cases) {
    capturedBodies.length = 0;
    const res = await anonEmbeddingsRoute.POST(
      new Request("http://127.0.0.1:20128/api/anon/v1/embeddings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key.key}`,
        },
        body: JSON.stringify({ model: c.model, input: c.input }),
      })
    );
    assert.equal(res.status, 200, `${c.label} must return 200`);
    assert.ok(capturedBodies.length >= 1, `${c.label} must dispatch upstream`);
    for (const call of capturedBodies) {
      assert.ok(!call.rawBody.includes(RAW_EMAIL), `${c.label}: raw email leaked to ${call.url}`);
      assert.ok(!call.rawBody.includes(RAW_SSN), `${c.label}: raw SSN leaked to ${call.url}`);
      assert.ok(!call.rawBody.includes(RAW_AWS_KEY), `${c.label}: raw AWS key leaked to ${call.url}`);
    }
  }

  // Verify ALL columns of call_logs & request_detail_logs contain 0 raw PII/credentials
  const db = core.getDbInstance();
  for (const table of ["call_logs", "request_detail_logs"]) {
    const rows = db.prepare(`SELECT * FROM ${table}`).all();
    for (const row of rows) {
      const serialized = JSON.stringify(row);
      assert.ok(!serialized.includes(RAW_EMAIL), `raw email leaked to ${table}`);
      assert.ok(!serialized.includes(RAW_SSN), `raw SSN leaked to ${table}`);
      assert.ok(!serialized.includes(RAW_AWS_KEY), `raw AWS key leaked to ${table}`);
    }
  }

  // Control: standard /v1/embeddings with global flags OFF leaves payload untouched
  capturedBodies.length = 0;
  const stdRes = await v1EmbeddingsRoute.POST(
    new Request("http://127.0.0.1:20128/api/v1/embeddings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
      },
      body: JSON.stringify({ model: "openai/text-embedding-3-small", input: sensitiveText }),
    })
  );
  assert.equal(stdRes.status, 200);
  assert.equal(capturedBodies.length, 1);
  assert.ok(
    capturedBodies[0].rawBody.includes(RAW_EMAIL),
    "standard /v1/embeddings must not mutate payload when global flags are OFF"
  );
});

test("T1.4b (P0-B fail-closed): guardrail exception on /anon/v1/embeddings returns 503 guardrail_fail_closed with 0 upstream calls", async () => {
  const key = await createApiKey("anon-emb-failclosed", "machine-1");
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "openai-emb-fc",
    apiKey: "sk-upstream-openai",
    isActive: true,
    testStatus: "active",
  });

  class ThrowingPiiGuardrail extends BaseGuardrail {
    constructor() {
      super("pii-masker", { enabled: true, priority: 10 });
    }
    async preCall(): Promise<never> {
      throw new Error(`simulated parser crash on ${RAW_EMAIL}`);
    }
  }
  guardrailRegistry.register(new ThrowingPiiGuardrail());

  let upstreamCalls = 0;
  globalThis.fetch = (async () => {
    upstreamCalls += 1;
    return embeddingOkResponse();
  }) as typeof fetch;

  const res = await anonEmbeddingsRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/embeddings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
      },
      body: JSON.stringify({
        model: "openai/text-embedding-3-small",
        input: `Secret ${RAW_EMAIL}`,
      }),
    })
  );

  assert.equal(res.status, 503);
  const body = (await res.json()) as { error?: { code?: string; message?: string } };
  assert.equal(body.error?.code, "guardrail_fail_closed");
  assert.ok(!JSON.stringify(body).includes(RAW_EMAIL), "503 body must not leak raw PII");
  assert.equal(upstreamCalls, 0, "0 upstream requests may be sent after fail-closed error");
});
