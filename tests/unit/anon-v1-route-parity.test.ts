import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-anon-v1-parity-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "anon-v1-parity-test-secret";
process.env.REQUIRE_API_KEY = "true";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const core = await import("../../src/lib/db/core.ts");
const { createApiKey, updateApiKeyPermissions } = await import("../../src/lib/db/apiKeys.ts");
const { createKeyGroup, addGroupPermission, addKeyToGroup } =
  await import("../../src/lib/db/apiKeyGroups.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { setBudget, recordCost, resetCostData } = await import("../../src/domain/costRules.ts");
const {
  ANON_ALLOWED_EXTERNAL_PATHS,
  ANON_ENFORCED_GUARDRAIL_POLICY,
  STANDARD_GUARDRAIL_POLICY,
  getActiveRequestGuardrailPolicy,
  inspectAnonPath,
  runWithRequestGuardrailPolicy,
} = await import("../../src/lib/guardrails/anonPolicy.ts");
const { classifyRoute } = await import("../../src/server/authz/classify.ts");
const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");
const { config: proxyConfig } = await import("../../src/proxy.ts");
const { getBodySizeLimit, MAX_BODY_BYTES_LLM_API } =
  await import("../../src/shared/middleware/bodySizeGuard.ts");
const { resolveCanonicalEndpointPath, resolveEndpointCategory } =
  await import("../../src/shared/constants/endpointCategories.ts");
const { wrapRequestListenerWithAnonPathGuard } =
  await import("../../scripts/dev/anon-path-guard.mjs");

const anonDeniedRoute = await import("../../src/app/api/anon/[...denied]/route.ts");
const anonResponsesRoute = await import("../../src/app/api/anon/v1/responses/route.ts");
const anonMessagesRoute = await import("../../src/app/api/anon/v1/messages/route.ts");
const anonChatRoute = await import("../../src/app/api/anon/v1/chat/completions/route.ts");
const anonEmbeddingsRoute = await import("../../src/app/api/anon/v1/embeddings/route.ts");
const anonCountTokensRoute =
  await import("../../src/app/api/anon/v1/messages/count_tokens/route.ts");

const originalFetch = globalThis.fetch;

test.beforeEach(() => {
  process.env.REQUIRE_API_KEY = "true";
  resetCostData();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

// ── 1. Thin adapter delegation & next.config.mjs / proxy.ts structural invariants ──

test("T1.4a: all 5 /api/anon/v1/** adapters are thin wrappers passing ANON_ENFORCED_GUARDRAIL_POLICY", () => {
  const expectedAdapters: Array<{ file: string; handler: string }> = [
    { file: "src/app/api/anon/v1/responses/route.ts", handler: "handleResponsesPost" },
    { file: "src/app/api/anon/v1/messages/route.ts", handler: "handleMessagesPost" },
    {
      file: "src/app/api/anon/v1/chat/completions/route.ts",
      handler: "handleChatCompletionsPost",
    },
    { file: "src/app/api/anon/v1/embeddings/route.ts", handler: "handleEmbeddingsPost" },
    {
      file: "src/app/api/anon/v1/messages/count_tokens/route.ts",
      handler: "handleCountTokensPost",
    },
  ];

  for (const { file, handler } of expectedAdapters) {
    const src = fs.readFileSync(path.resolve(file), "utf8");
    const nonEmptyLines = src.split("\n").filter((line) => line.trim().length > 0);
    assert.ok(
      nonEmptyLines.length <= 12,
      `${file} should remain a thin wrapper (<= 12 lines, got ${nonEmptyLines.length})`
    );
    assert.match(src, new RegExp(`\\b${handler}\\b`), `${file} must delegate to ${handler}`);
    assert.match(
      src,
      /\bANON_ENFORCED_GUARDRAIL_POLICY\b/,
      `${file} must pass ANON_ENFORCED_GUARDRAIL_POLICY`
    );
    assert.match(src, /\bOPTIONS\b/, `${file} must re-export OPTIONS`);
  }
});

test("T1.4a: next.config.mjs has ZERO /anon/v1/:path* wildcard, exactly 8 exact anon rewrites BEFORE /v1/*, and proxy matcher covers /anon", () => {
  const nextConfigSrc = fs.readFileSync(path.resolve("next.config.mjs"), "utf8");
  assert.doesNotMatch(
    nextConfigSrc,
    /source:\s*["']\/anon\/v1\/:path\*["']/,
    "next.config.mjs MUST NOT declare a broad /anon/v1/:path* wildcard rewrite"
  );

  const rewritesStart = nextConfigSrc.indexOf("async rewrites()");
  assert.ok(rewritesStart > 0, "rewrites() block must exist");
  const rewritesBlock = nextConfigSrc.slice(rewritesStart);
  const firstV1Idx = rewritesBlock.indexOf('source: "/v1/:path*"');
  assert.ok(firstV1Idx > 0, "/v1/:path* rule must exist");

  // Extract all /anon/... rewrite sources
  const anonSources = [...rewritesBlock.matchAll(/source:\s*["'](\/anon[^"']*)["']/g)].map((m) => ({
    source: m[1],
    index: m.index!,
  }));

  const anonV1Sources = anonSources.filter((s) => s.source.startsWith("/anon/v1/"));
  assert.equal(anonV1Sources.length, 8, "must declare exactly 8 /anon/v1/* exact rewrites");
  assert.deepEqual(
    anonV1Sources.map((s) => s.source).sort(),
    [...ANON_ALLOWED_EXTERNAL_PATHS].sort()
  );

  for (const entry of anonSources) {
    assert.ok(
      entry.index < firstV1Idx,
      `rewrite ${entry.source} must appear strictly BEFORE /v1/:path*`
    );
  }

  assert.ok(
    rewritesBlock.includes('source: "/anon/:path*"') &&
      rewritesBlock.includes('destination: "/api/anon/__denied__/:path*"'),
    "catch-all /anon/:path* must route to /api/anon/__denied__/:path*"
  );

  assert.ok(
    proxyConfig.matcher.some((m) => m.includes("anonseg([aA][nN][oO][nN])")),
    "src/proxy.ts matcher must include case-insensitive /anon matcher"
  );
});

// ── 2. Complete allow / deny / uppercase / traversal / encoding matrix ──

test("T1.4a: allow/deny/uppercase/traversal matrix across inspectAnonPath, classifyRoute, runAuthzPipeline, and [...denied]", async () => {
  const created = await createApiKey("anon-matrix-key", "machine-1");

  // 8 allowed paths (lowercase + clean uppercase + OPTIONS)
  const allowedWithCaseVariants = [
    ...ANON_ALLOWED_EXTERNAL_PATHS,
    "/ANON/V1/responses",
    "/ANON/V1/messages",
    "/ANON/V1/V1/messages",
    "/ANON/V1/chat/completions",
    "/ANON/V1/V1/chat/completions",
    "/ANON/V1/embeddings",
    "/ANON/V1/messages/count_tokens",
    "/ANON/V1/V1/messages/count_tokens",
  ];

  for (const p of allowedWithCaseVariants) {
    const inspected = inspectAnonPath(p);
    assert.equal(inspected.kind, "allowed", `expected allowed for ${p}`);
    const classified = classifyRoute(p, "POST");
    assert.equal(classified.routeClass, "CLIENT_API", `expected CLIENT_API for ${p}`);
    assert.equal(classified.reason, "client_api_anon", `expected client_api_anon for ${p}`);
    assert.ok(
      classified.normalizedPath.startsWith("/api/anon/v1/"),
      `${p} must normalize under /api/anon/v1/, got ${classified.normalizedPath}`
    );

    const optRes = await runAuthzPipeline(
      new NextRequest(`http://127.0.0.1:20128${p}`, { method: "OPTIONS" }),
      { enforce: true }
    );
    assert.equal(optRes.status, 204, `OPTIONS ${p} must return 204`);

    const postRes = await runAuthzPipeline(
      new NextRequest(`http://127.0.0.1:20128${p}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${created.key}` },
      }),
      { enforce: true }
    );
    assert.equal(postRes.status, 200, `authenticated POST ${p} must pass authz pipeline`);
    if (p !== p.toLowerCase()) {
      const rewriteHeader = postRes.headers.get("x-middleware-rewrite") ?? "";
      assert.ok(
        rewriteHeader.includes(classified.normalizedPath),
        `uppercase ${p} must rewrite to ${classified.normalizedPath}, got ${rewriteHeader}`
      );
    }
  }

  // Denied paths (relay, bifrost, responses/input_tokens, files, search, unknown, etc.)
  const deniedPaths = [
    "/anon",
    "/anon/v1",
    "/anon/v1/responses/input_tokens",
    "/ANON/V1/responses/input_tokens",
    "/anon/v1/relay/chat/completions",
    "/anon/v1/relay/chat/completions/bifrost",
    "/ANON/V1/relay/chat/completions/bifrost",
    "/anon/v1/files",
    "/anon/v1/batches",
    "/anon/v1/fal/run",
    "/anon/v1/providers/1/voices",
    "/anon/v1/search",
    "/anon/v1/web/fetch",
    "/anon/v1/images/generations",
    "/anon/v1/audio/speech",
    "/anon/v1/moderations",
    "/anon/v1/rerank",
    "/anon/v1/multimodal-embeddings",
    "/anon/v1/vscode/tok/responses",
    "/anon/v1/me/quota",
    "/anon/v1/models",
    "/anon/v1/unknown-endpoint",
    "/api/anon/v1/relay/chat/completions/bifrost",
    "/api/anon/v1/responses/input_tokens",
  ];

  for (const p of deniedPaths) {
    const inspected = inspectAnonPath(p);
    assert.equal(inspected.kind, "denied", `expected denied for ${p}`);
    const classified = classifyRoute(p, "POST");
    assert.equal(classified.reason, "anon_denied", `classifyRoute must deny ${p}`);
    assert.ok(
      !classified.normalizedPath.startsWith("/api/v1/"),
      `${p} must NEVER normalize to /api/v1/*`
    );

    const pipeRes = await runAuthzPipeline(
      new NextRequest(`http://127.0.0.1:20128${p}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${created.key}` },
      }),
      { enforce: true }
    );
    assert.equal(pipeRes.status, 404, `pipeline must return 404 for denied ${p}`);
    const pipeBody = (await pipeRes.json()) as { error?: { code?: string } };
    assert.equal(pipeBody.error?.code, "anon_route_not_allowed");

    const directRes = await anonDeniedRoute.POST(
      new Request(`http://127.0.0.1:20128${p}`, { method: "POST" })
    );
    assert.equal(directRes.status, 404, `[...denied] must return 404 for ${p}`);
    const directBody = (await directRes.json()) as { error?: { code?: string } };
    assert.equal(directBody.error?.code, "anon_route_not_allowed");
  }

  // Traversal / encoding / double-slash / double-encoding -> 400
  const traversalPaths = [
    "/anon/v1/../v1/responses",
    "/anon/v1/%2e%2e/v1/responses",
    "/anon/v1/%2E%2E/responses",
    "/anon/v1/chat%2fcompletions",
    "/anon/v1/chat%2Fcompletions",
    "/anon/v1/chat%5ccompletions",
    "/anon/v1/chat%5Ccompletions",
    "/anon/v1//responses",
    "/anon/v1/chat%252fcompletions",
    "/anon/v1/%252e%252e/responses",
    "/anon/v1/responses%00",
    "/anon/v1/relay%2fchat%2fcompletions%2fbifrost",
  ];

  for (const p of traversalPaths) {
    const inspected = inspectAnonPath(p);
    assert.equal(inspected.kind, "invalid_traversal", `expected invalid_traversal for ${p}`);
    const classified = classifyRoute(p, "POST");
    assert.equal(classified.reason, "anon_invalid_path", `classifyRoute must reject ${p}`);

    // Raw HTTP wire-level guard (runs before WHATWG URL normalization collapses `..`)
    let wireStatus = 0;
    let wireBody = "";
    let passedThrough = false;
    const wireGuard = wrapRequestListenerWithAnonPathGuard(() => {
      passedThrough = true;
    });
    wireGuard(
      { url: p, method: "POST" },
      {
        setHeader() {},
        end(chunk?: string) {
          wireBody = chunk ?? "";
        },
        set statusCode(code: number) {
          wireStatus = code;
        },
        get statusCode() {
          return wireStatus;
        },
      }
    );
    assert.equal(passedThrough, false, `wire guard must block ${p} before Next.js`);
    assert.equal(wireStatus, 400, `wire guard must return 400 for ${p}`);
    assert.equal(JSON.parse(wireBody).error?.code, "anon_invalid_path");

    // For paths that WHATWG URL does not silently collapse (`..` / `%2e%2e` dot segments),
    // verify pipeline & [...denied] ALSO independently return 400 as defense-in-depth.
    if (!/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(p)) {
      const req = new NextRequest(`http://127.0.0.1:20128${p}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${created.key}` },
      });
      const pipeRes = await runAuthzPipeline(req, { enforce: true });
      assert.equal(pipeRes.status, 400, `pipeline must reject traversal/encoded ${p} with 400`);
      const pipeBody = (await pipeRes.json()) as { error?: { code?: string } };
      assert.equal(pipeBody.error?.code, "anon_invalid_path");

      const directRes = await anonDeniedRoute.POST(
        new Request(`http://127.0.0.1:20128${p}`, { method: "POST" })
      );
      assert.equal(directRes.status, 400, `[...denied] must reject ${p} with 400`);
    }
  }
});

// ── 3. All 9 parity cases across the 5 /api/anon/v1/** adapters ──

test("T1.4a parity cases 1-2: missing, invalid, and inactive/banned API keys fail identically on all 5 /api/anon/v1/** routes", async () => {
  const routes = [
    {
      name: "responses",
      url: "http://127.0.0.1:20128/api/anon/v1/responses",
      call: (req: Request) => anonResponsesRoute.POST(req),
      body: { model: "openai/gpt-4.1", input: "hi" },
      anthropicEnvelope: false,
    },
    {
      name: "messages",
      url: "http://127.0.0.1:20128/api/anon/v1/messages",
      call: (req: Request) => anonMessagesRoute.POST(req),
      body: { model: "anthropic/claude-sonnet-4-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
      anthropicEnvelope: true,
    },
    {
      name: "chat/completions",
      url: "http://127.0.0.1:20128/api/anon/v1/chat/completions",
      call: (req: Request) => anonChatRoute.POST(req),
      body: { model: "openai/gpt-4.1", messages: [{ role: "user", content: "hi" }] },
      anthropicEnvelope: false,
    },
    {
      name: "embeddings",
      url: "http://127.0.0.1:20128/api/anon/v1/embeddings",
      call: (req: Request) => anonEmbeddingsRoute.POST(req),
      body: { model: "openai/text-embedding-3-small", input: "hello" },
      anthropicEnvelope: false,
    },
    {
      name: "messages/count_tokens",
      url: "http://127.0.0.1:20128/api/anon/v1/messages/count_tokens",
      call: (req: Request) => anonCountTokensRoute.POST(req),
      body: { model: "anthropic/claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] },
      anthropicEnvelope: true,
    },
  ];

  // Case 1: missing and invalid key -> 401
  for (const r of routes) {
    const missingRes = await r.call(
      new Request(r.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(r.body),
      })
    );
    assert.equal(missingRes.status, 401, `${r.name} must return 401 without key`);
    const missingJson = (await missingRes.json()) as Record<string, unknown>;
    if (r.anthropicEnvelope) {
      assert.equal(missingJson.type, "error", `${r.name} must use Anthropic error envelope`);
    }

    const invalidRes = await r.call(
      new Request(r.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer sk-invalid-anon-key",
        },
        body: JSON.stringify(r.body),
      })
    );
    assert.equal(invalidRes.status, 401, `${r.name} must return 401 for invalid key`);
  }

  // Case 2: banned/inactive API key -> 401/403
  const banned = await createApiKey("banned-key", "machine-1");
  await updateApiKeyPermissions(banned.id, { isActive: false });
  const bannedRes = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${banned.key}`,
      },
      body: JSON.stringify({ model: "openai/gpt-4.1", messages: [{ role: "user", content: "hi" }] }),
    })
  );
  assert.ok(
    bannedRes.status === 401 || bannedRes.status === 403,
    `inactive key must be rejected, got ${bannedRes.status}`
  );
});

test("T1.4a parity cases 3-7: allowedModels, api_key_groups (a8400be69b), allowedEndpoints, allowedConnections, budget, and rate-limit enforce identically on /api/anon/v1/*", async () => {
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "openai-test",
    apiKey: "sk-upstream-test",
    isActive: true,
    testStatus: "active",
  });

  // Case 3: allowedModels restriction
  const modelKey = await createApiKey("model-restricted", "machine-1");
  await updateApiKeyPermissions(modelKey.id, { allowedModels: ["openai/gpt-4.1-mini"] });
  const modelRes = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${modelKey.key}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
  );
  assert.equal(modelRes.status, 403, "allowedModels must reject forbidden model on /api/anon/v1/*");

  // Case 4: api_key_groups model permission rules (a8400be69b)
  const groupKey = await createApiKey("group-restricted", "machine-1");
  const group = createKeyGroup("anon-deny-group", "deny gpt-4.1");
  addGroupPermission(group.id, "openai/gpt-4.1", "deny", "openai");
  addKeyToGroup(groupKey.id, group.id);
  const groupRes = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${groupKey.key}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
  );
  assert.equal(groupRes.status, 403, "api_key_groups deny rule must block on /api/anon/v1/*");

  // Case 5a: allowedEndpoints canonical parity (anon embeddings rejected when key only allows chat)
  assert.equal(resolveCanonicalEndpointPath("/anon/v1/embeddings"), "/v1/embeddings");
  assert.equal(resolveCanonicalEndpointPath("/api/anon/v1/embeddings"), "/v1/embeddings");
  assert.equal(resolveCanonicalEndpointPath("/anon/v1/v1/messages"), "/v1/messages");
  assert.equal(
    resolveEndpointCategory(resolveCanonicalEndpointPath("/api/anon/v1/embeddings")),
    "embeddings"
  );
  const endpointKey = await createApiKey("chat-only-key", "machine-1");
  await updateApiKeyPermissions(endpointKey.id, { allowedEndpoints: ["chat"] });
  const endpointRes = await anonEmbeddingsRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/embeddings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${endpointKey.key}`,
      },
      body: JSON.stringify({ model: "openai/text-embedding-3-small", input: "hello" }),
    })
  );
  assert.equal(
    endpointRes.status,
    403,
    "allowedEndpoints=['chat'] must reject /api/anon/v1/embeddings"
  );

  // Case 5b: allowedConnections scope on embeddings
  const connScopedKey = await createApiKey("conn-scoped-key", "machine-1");
  await updateApiKeyPermissions(connScopedKey.id, { allowedConnections: ["non-existent-conn"] });
  const connRes = await anonEmbeddingsRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/embeddings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${connScopedKey.key}`,
      },
      body: JSON.stringify({ model: "openai/text-embedding-3-small", input: "hello" }),
    })
  );
  assert.equal(
    connRes.status,
    403,
    "allowedConnections scope must reject out-of-scope embedding key on /api/anon/v1/embeddings"
  );

  // Case 6: Budget / quota exhaustion (dailyLimitUsd = 0.01 with $1.00 recorded spend)
  const budgetKey = await createApiKey("budget-exhausted", "machine-1");
  setBudget(budgetKey.id, { dailyLimitUsd: 0.01 });
  recordCost(budgetKey.id, 1.0);
  const budgetRes = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${budgetKey.key}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
  );
  assert.ok(
    budgetRes.status === 402 || budgetRes.status === 429,
    `budget exhaustion must reject on /api/anon/v1/*, got ${budgetRes.status}`
  );

  // Case 7: Rate limit (maxRequestsPerMinute = 1)
  const rlKey = await createApiKey("rl-key", "machine-1");
  await updateApiKeyPermissions(rlKey.id, { maxRequestsPerMinute: 1 });
  globalThis.fetch = (async () =>
    Response.json({
      id: "chatcmpl-1",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })) as typeof fetch;

  const firstRl = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rlKey.key}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        stream: false,
        messages: [{ role: "user", content: "first" }],
      }),
    })
  );
  assert.equal(firstRl.status, 200);

  const secondRl = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rlKey.key}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        stream: false,
        messages: [{ role: "user", content: "second" }],
      }),
    })
  );
  assert.equal(secondRl.status, 429, "second request within 1 RPM must return 429");
});

test("T1.4a parity cases 8-9: Content-Type 415, bodySizeGuard parity, X-Correlation-Id preservation, and AsyncLocalStorage guardrail policy isolation", async () => {
  const key = await createApiKey("parity-8-9", "machine-1");

  // Case 8a: Content-Type 415 parity on /api/anon/v1/chat/completions and /api/anon/v1/messages
  const ctChat = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        Authorization: `Bearer ${key.key}`,
      },
      body: "hello",
    })
  );
  assert.equal(ctChat.status, 415);

  const ctMsg = await anonMessagesRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        Authorization: `Bearer ${key.key}`,
      },
      body: "hello",
    })
  );
  assert.equal(ctMsg.status, 415);

  // Case 8b: bodySizeGuard parity between /api/v1/* and /api/anon/v1/*
  assert.equal(getBodySizeLimit("/api/anon/v1/chat/completions"), MAX_BODY_BYTES_LLM_API);
  assert.equal(getBodySizeLimit("/api/anon/v1/responses"), MAX_BODY_BYTES_LLM_API);
  assert.equal(getBodySizeLimit("/api/anon/v1/messages"), MAX_BODY_BYTES_LLM_API);

  // Case 9: X-Correlation-Id preserved and AsyncLocalStorage policy strictly scoped per request
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "openai-corr",
    apiKey: "sk-upstream-corr",
    isActive: true,
    testStatus: "active",
  });
  let observedPolicyMode: string | undefined;
  globalThis.fetch = (async () => {
    observedPolicyMode = getActiveRequestGuardrailPolicy().mode;
    return Response.json({
      id: "chatcmpl-corr",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }) as typeof fetch;

  const corrRes = await anonChatRoute.POST(
    new Request("http://127.0.0.1:20128/api/anon/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
        "X-Correlation-Id": "corr-anon-test-123",
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
  );
  assert.equal(corrRes.status, 200);
  assert.equal(corrRes.headers.get("x-correlation-id"), "corr-anon-test-123");
  assert.equal(observedPolicyMode, "enforce_anon");
  assert.equal(
    getActiveRequestGuardrailPolicy().mode,
    STANDARD_GUARDRAIL_POLICY.mode,
    "AsyncLocalStorage policy must not leak outside request scope"
  );

  // Explicit helper sanity
  assert.equal(
    runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
      getActiveRequestGuardrailPolicy().mode
    ),
    "enforce_anon"
  );
});
