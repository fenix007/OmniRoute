import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-perf-models-metrics-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "perf-models-metrics-test-secret";

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const combosDb = await import("../../src/lib/db/combos.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const rateLimitDb = await import("../../src/lib/db/providers/rateLimit.ts");
const callLogStats = await import("../../src/lib/db/callLogStats.ts");
const v1ModelsCatalog = await import("../../src/app/api/v1/models/catalog.ts");

function resetStorage() {
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  v1ModelsCatalog.__resetCatalogBuilderRunsForTest();
  delete process.env.OMNIROUTE_MODELS_CATALOG_ALLOWLIST;
  delete process.env.OMNIROUTE_MODELS_CATALOG_DISABLE_AUTO;
  delete process.env.OMNIROUTE_PROVIDER_METRICS_CACHE_TTL_MS;
}

test.beforeEach(() => {
  resetStorage();
});

test.after(() => {
  delete process.env.OMNIROUTE_MODELS_CATALOG_ALLOWLIST;
  delete process.env.OMNIROUTE_MODELS_CATALOG_DISABLE_AUTO;
  delete process.env.OMNIROUTE_PROVIDER_METRICS_CACHE_TTL_MS;
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("call_logs covering indexes are created and used by getProviderMetrics query plan", () => {
  const db = core.getDbInstance();
  db.prepare(
    `INSERT INTO call_logs (id, timestamp, provider, status, duration, error_summary)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run("idx-ok-1", "2026-12-09T10:00:00.000Z", "codex", 200, 120, null);
  db.prepare(
    `INSERT INTO call_logs (id, timestamp, provider, status, duration, error_summary)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run("idx-err-1", "2026-12-09T10:01:00.000Z", "codex", 502, 80, "bad gateway");

  const planRows = db
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT
         c.provider,
         COUNT(*) as totalRequests,
         SUM(CASE WHEN status >= 200 AND status < 400 THEN 1 ELSE 0 END) as totalSuccesses,
         ROUND(AVG(duration)) as avgLatencyMs,
         MAX(timestamp) as lastRequestAt,
         MAX(
           CASE
             WHEN (status IS NOT NULL AND (status < 200 OR status >= 400))
               OR error_summary IS NOT NULL
             THEN timestamp
             ELSE NULL
           END
         ) as lastErrorAt,
         (
           SELECT c2.status
           FROM call_logs c2
           WHERE c2.provider = c.provider
           ORDER BY c2.timestamp DESC, c2.id DESC
           LIMIT 1
         ) as lastStatus,
         (
           SELECT c3.status
           FROM call_logs c3
           WHERE c3.provider = c.provider
             AND (
               (c3.status IS NOT NULL AND (c3.status < 200 OR c3.status >= 400))
               OR c3.error_summary IS NOT NULL
             )
           ORDER BY c3.timestamp DESC, c3.id DESC
           LIMIT 1
         ) as lastErrorStatus
       FROM call_logs c
       WHERE c.provider IS NOT NULL AND c.provider != '-'
       GROUP BY c.provider`
    )
    .all() as Array<{ detail?: string }>;

  const planText = planRows.map((r) => r.detail || "").join("\n");
  const coveringMatches = planText.match(/COVERING INDEX idx_cl_provider_metrics/g) || [];
  assert.equal(
    coveringMatches.length,
    3,
    `expected idx_cl_provider_metrics covering index for main query + both subqueries:\n${planText}`
  );
});

test("getProviderMetrics respects OMNIROUTE_PROVIDER_METRICS_CACHE_TTL_MS and throws when DB closed", () => {
  process.env.OMNIROUTE_PROVIDER_METRICS_CACHE_TTL_MS = "5000";
  const db = core.getDbInstance();
  db.prepare(
    `INSERT INTO call_logs (id, timestamp, provider, status, duration, error_summary)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run("cache-1", "2026-12-09T10:00:00.000Z", "codex", 200, 100, null);

  const first = callLogStats.getProviderMetrics();
  assert.equal(first.find((r) => r.provider === "codex")?.totalRequests, 1);

  db.prepare(
    `INSERT INTO call_logs (id, timestamp, provider, status, duration, error_summary)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run("cache-2", "2026-12-09T10:01:00.000Z", "codex", 200, 200, null);

  // Within TTL: served from cache without re-scanning SQLite.
  const cached = callLogStats.getProviderMetrics();
  assert.equal(cached.find((r) => r.provider === "codex")?.totalRequests, 1);

  // After explicit reset: fresh query sees new row.
  callLogStats.__resetProviderMetricsCacheForTest();
  const refreshed = callLogStats.getProviderMetrics();
  assert.equal(refreshed.find((r) => r.provider === "codex")?.totalRequests, 2);

  // Closed DB must still fail rather than serving stale cache.
  db.close();
  assert.throws(() => callLogStats.getProviderMetrics());
});

test("distinct unrestricted API keys share ONE /v1/models catalog build while scoped keys stay isolated", async () => {
  await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    accessToken: "tok-codex",
    email: "codex@example.com",
    name: "Codex Test",
  });

  const keyA = await apiKeysDb.createApiKey("unrestricted-a", "machine-1");
  const keyB = await apiKeysDb.createApiKey("unrestricted-b", "machine-1");
  const scopedKey = await apiKeysDb.createApiKey("scoped-c", "machine-1");
  await apiKeysDb.updateApiKeyPermissions(scopedKey.id, {
    allowedModels: ["codex/gpt-6.1-sol"],
  });

  const resA = await v1ModelsCatalog.getUnifiedModelsResponse(
    new Request("http://localhost/v1/models", {
      headers: { Authorization: `Bearer ${keyA.key}` },
    })
  );
  const resB = await v1ModelsCatalog.getUnifiedModelsResponse(
    new Request("http://localhost/v1/models", {
      headers: { Authorization: `Bearer ${keyB.key}` },
    })
  );

  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  assert.equal(
    v1ModelsCatalog.__getCatalogBuilderRunsForTest(),
    1,
    "two distinct unrestricted API keys must share the same cached catalog build"
  );
  assert.equal(await resB.text(), await resA.text());

  const resScoped = await v1ModelsCatalog.getUnifiedModelsResponse(
    new Request("http://localhost/v1/models", {
      headers: { Authorization: `Bearer ${scopedKey.key}` },
    })
  );
  assert.equal(resScoped.status, 200);
  assert.equal(
    v1ModelsCatalog.__getCatalogBuilderRunsForTest(),
    2,
    "a key with allowedModels must build its own scoped catalog"
  );
  const scopedJson = (await resScoped.json()) as { data: Array<{ id: string }> };
  assert.ok(scopedJson.data.length > 0);
  assert.ok(
    scopedJson.data.every((m) => m.id.includes("gpt-6.1-sol")),
    "scoped key must only receive allowed models"
  );
});

test("transient cooldowns, errors, and token refreshes do NOT invalidate /v1/models cache", async () => {
  const conn = await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    accessToken: "tok-1",
    refreshToken: "ref-1",
    email: "runtime@example.com",
    name: "Codex Runtime",
  });
  const id = String(conn.id);
  const req = new Request("http://localhost/v1/models");

  assert.equal((await v1ModelsCatalog.getUnifiedModelsResponse(req)).status, 200);
  assert.equal(v1ModelsCatalog.__getCatalogBuilderRunsForTest(), 1);

  rateLimitDb.markConnectionRateLimitedUntil(id, 3000);
  rateLimitDb.clearConnectionRateLimit(id);
  await providersDb.updateProviderConnection(id, {
    backoffLevel: 2,
    lastError: "502 server_error",
    lastErrorAt: new Date().toISOString(),
    errorCode: "502.0",
    lastHealthCheckAt: new Date().toISOString(),
    accessToken: "tok-2",
    refreshToken: "ref-2",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });

  assert.equal((await v1ModelsCatalog.getUnifiedModelsResponse(req)).status, 200);
  assert.equal(
    v1ModelsCatalog.__getCatalogBuilderRunsForTest(),
    1,
    "runtime cooldown/error/token updates must not force a /v1/models catalog rebuild"
  );
});

test("OMNIROUTE_MODELS_CATALOG_ALLOWLIST=codex,combo,kiro exposes only codex, real combos (no auto/*), and kiro", async () => {
  await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    accessToken: "tok-codex",
    email: "c@example.com",
    name: "Codex",
  });
  await providersDb.createProviderConnection({
    provider: "kiro",
    authType: "oauth",
    accessToken: "tok-kiro",
    email: "k@example.com",
    name: "Kiro",
  });
  await providersDb.createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-openai-test",
    name: "OpenAI",
  });
  await providersDb.createProviderConnection({
    provider: "opencode-go",
    authType: "apikey",
    apiKey: "sk-ocg-test",
    name: "OpenCode Go",
  });
  await combosDb.createCombo({
    name: "coding-high",
    models: ["codex/gpt-6.1-sol", "opencode-go/glm-5.2"],
    strategy: "priority",
  });

  process.env.OMNIROUTE_MODELS_CATALOG_ALLOWLIST = "codex,combo,kiro";
  const res = await v1ModelsCatalog.getUnifiedModelsResponse(
    new Request("http://localhost/v1/models")
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { data: Array<{ id: string; owned_by: string }> };
  const owners = new Set(body.data.map((m) => m.owned_by));
  const ids = body.data.map((m) => m.id);

  assert.ok(owners.has("codex"), "codex models must be present");
  assert.ok(owners.has("kiro"), "kiro models must be present");
  assert.ok(owners.has("combo"), "user-configured combos must be present");
  assert.ok(ids.includes("coding-high"), "real combo coding-high must be advertised");

  assert.ok(!ids.some((id) => id.startsWith("auto/")), "built-in auto/* combos must be excluded");
  assert.ok(!owners.has("openai"), "openai models must be excluded");
  assert.ok(!owners.has("opencode-go"), "opencode-go models must be excluded");
  assert.ok(!owners.has("opencode"), "opencode models must be excluded");
  for (const owner of owners) {
    assert.ok(
      owner === "codex" || owner === "combo" || owner === "kiro",
      `unexpected owned_by in filtered /v1/models: ${owner}`
    );
  }
});

test("getHiddenModelsByProvider matches getModelIsHidden precedence for explicit customModels isHidden=false", () => {
  const db = core.getDbInstance();
  db.prepare(
    `INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)`
  ).run("modelCompatOverrides", "codex", JSON.stringify([{ id: "gpt-6.1-sol", isHidden: true }]));
  db.prepare(
    `INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)`
  ).run("customModels", "codex", JSON.stringify([{ id: "gpt-6.1-sol", isHidden: false }]));

  assert.equal(modelsDb.getModelIsHidden("codex", "gpt-6.1-sol"), false);
  const bulk = modelsDb.getHiddenModelsByProvider();
  assert.equal(bulk.get("codex")?.has("gpt-6.1-sol") ?? false, false);
});
