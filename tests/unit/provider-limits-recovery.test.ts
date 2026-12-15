import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-provider-limits-recovery-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "test-provider-limits-recovery-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const providerLimitsDb = await import("../../src/lib/db/providerLimits.ts");
const providerLimits = await import("../../src/lib/usage/providerLimits.ts");

const originalFetch = globalThis.fetch;

async function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

async function withMockedFetch(fetchImpl: typeof fetch, fn: () => Promise<void>) {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await fn();
  } finally {
    globalThis.fetch = previousFetch;
  }
}

async function createGlmConnectionWithTransientCooldown() {
  return providersDb.createProviderConnection({
    provider: "glm",
    authType: "apikey",
    name: `GLM Recovery ${Date.now()}`,
    apiKey: "glm-test-key",
    testStatus: "unavailable",
    rateLimitedUntil: new Date(Date.now() + 60_000).toISOString(),
    lastError: "rate limit exceeded",
    lastErrorType: "rate_limited",
    lastErrorSource: "executor",
    errorCode: 429,
    backoffLevel: 2,
  });
}

function glmQuotaResponse() {
  // Mirrors open-sse/services/usage/glm.ts: TOKENS_LIMIT window with remaining.
  return new Response(
    JSON.stringify({
      code: 200,
      success: true,
      data: {
        planName: "max",
        limits: [
          {
            type: "TOKENS_LIMIT",
            unit: 3,
            number: 5,
            percentage: 13,
            nextResetTime: Math.floor(Date.now() / 1000) + 3 * 3600,
            models: [],
          },
        ],
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

test.beforeEach(async () => {
  globalThis.fetch = originalFetch;
  await resetStorage();
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("successful GLM quota refresh clears transient rate-limit state", async () => {
  const connection = await createGlmConnectionWithTransientCooldown();
  const connectionId = (connection as { id: string }).id;

  await withMockedFetch((() => glmQuotaResponse()) as typeof fetch, async () => {
    await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  });

  const updated = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  assert.equal(updated.testStatus, "active", "testStatus should be reset to active");
  assert.equal(updated.rateLimitedUntil, undefined, "rateLimitedUntil should be cleared");
  assert.equal(updated.errorCode, undefined, "errorCode should be cleared");
  assert.equal(updated.lastErrorType, undefined, "lastErrorType should be cleared");
  assert.equal(updated.backoffLevel, 0, "backoffLevel should be reset to 0");
});

async function createGlmConnectionWithStatus(status: string) {
  return providersDb.createProviderConnection({
    provider: "glm",
    authType: "apikey",
    name: "GLM " + status + " " + Date.now(),
    apiKey: "glm-test-key",
    testStatus: status,
    lastError: "permanent failure",
    lastErrorType: "permanent",
    errorCode: 403,
    backoffLevel: 1,
  });
}

test("successful quota refresh does not clear terminal credits_exhausted status", async () => {
  const connection = await createGlmConnectionWithStatus("credits_exhausted");
  const connectionId = (connection as { id: string }).id;

  await withMockedFetch((() => glmQuotaResponse()) as typeof fetch, async () => {
    await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  });

  const updated = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  assert.equal(updated.testStatus, "credits_exhausted");
  assert.equal(updated.lastErrorType, "permanent");
});

test("successful quota refresh does not clear terminal banned status", async () => {
  const connection = await createGlmConnectionWithStatus("banned");
  const connectionId = (connection as { id: string }).id;

  await withMockedFetch((() => glmQuotaResponse()) as typeof fetch, async () => {
    await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  });

  const updated = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  assert.equal(updated.testStatus, "banned");
});

test("successful quota refresh does not clear terminal expired status", async () => {
  const connection = await createGlmConnectionWithStatus("expired");
  const connectionId = (connection as { id: string }).id;

  await withMockedFetch((() => glmQuotaResponse()) as typeof fetch, async () => {
    await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  });

  const updated = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  assert.equal(updated.testStatus, "expired");
});

test("Codex stale quota fallback preserves banked reset credits", async () => {
  const connection = await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: `Codex Banked Credits ${Date.now()}`,
    accessToken: "codex-access-token",
    refreshToken: "codex-refresh-token",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  });
  const connectionId = (connection as { id: string }).id;

  providerLimitsDb.setProviderLimitsCache(connectionId, {
    quotas: { session: { used: 10, total: 100, remainingPercentage: 90 } },
    plan: "pro",
    message: null,
    fetchedAt: "2026-01-01T00:00:00.000Z",
    source: "scheduled",
    bankedResetCredits: 2,
  });

  await withMockedFetch(
    (() => new Response("server unavailable", { status: 500 })) as typeof fetch,
    async () => {
      const result = await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");

      assert.equal(result.usage._stale, true);
      assert.equal(result.usage.bankedResetCredits, 2);
      assert.deepEqual(result.usage.quotas, {
        session: { used: 10, total: 100, remainingPercentage: 90 },
      });
    }
  );
});

test("error-only quota response does not clear transient state", async () => {
  const connection = await createGlmConnectionWithTransientCooldown();
  const connectionId = (connection as { id: string }).id;

  await withMockedFetch(
    (() =>
      new Response(JSON.stringify({ message: "GLM quota API error (429)" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
    async () => {
      // The live GLM usage path throws on a 429 (it does not return an error
      // envelope), so the fetch rejects. The transient-state assertions below then
      // confirm the throw happened BEFORE maybeClearRecoveredQuotaState — i.e. an
      // errored refresh never clears the connection's cooldown.
      await assert.rejects(
        () => providerLimits.fetchAndPersistProviderLimits(connectionId, "manual"),
        /429/
      );
    }
  );

  const updated = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  assert.equal(updated.testStatus, "unavailable", "transient state should not be cleared on error");
  assert.equal(updated.lastErrorType, "rate_limited");
});

test("partial quota refresh does not clear a quota cooldown before its reset", async () => {
  const resetAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const created = await providersDb.createProviderConnection({
    provider: "kimi-coding",
    authType: "oauth",
    accessToken: "kimi-access-token",
    refreshToken: "kimi-refresh-token",
    testStatus: "unavailable",
    isActive: true,
    lastError: "usage limit reached",
    lastErrorType: "quota_exhausted",
    errorCode: 403,
    rateLimitedUntil: resetAt,
    backoffLevel: 1,
  });
  const connectionId = (created as { id: string }).id;
  const connection = await providersDb.getProviderConnectionById(connectionId);

  await providerLimits.maybeClearRecoveredQuotaState(connection, {
    quotas: {
      Ratelimit: { remainingPercentage: 0 },
      Weekly: { remainingPercentage: 62 },
    },
  });
  const after = await providersDb.getProviderConnectionById(connectionId);

  assert.equal(after.testStatus, "unavailable");
  assert.equal(after.lastErrorType, "quota_exhausted");
  assert.equal(after.rateLimitedUntil, resetAt);
});

test("Claude subscription quota recovery clears synthetic cooldown once the real window resets", async () => {
  // Reproduces the reported deadlock: a Claude subscription 429 persists a synthetic
  // 1h rateLimitedUntil (SUBSCRIPTION_QUOTA_COOLDOWN_MS, no parseable upstream reset).
  // The scheduled poller later fetches the REAL quota windows and finds the session
  // window has already reset with quota available — the connection must clear even
  // though the synthetic rateLimitedUntil is still in the future.
  const syntheticRateLimitedUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const created = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    accessToken: "claude-access-token",
    refreshToken: "claude-refresh-token",
    testStatus: "unavailable",
    isActive: true,
    lastError: "usage limit reached",
    lastErrorType: "quota_exhausted",
    errorCode: 429,
    rateLimitedUntil: syntheticRateLimitedUntil,
    backoffLevel: 1,
  });
  const connectionId = (created as { id: string }).id;
  const connection = await providersDb.getProviderConnectionById(connectionId);

  const realResetInThePast = new Date(Date.now() - 60 * 1000).toISOString();
  const result = await providerLimits.maybeClearRecoveredQuotaState(connection, {
    quotas: {
      "session (5h)": { remaining: 87, remainingPercentage: 87, resetAt: realResetInThePast },
      "weekly (7d)": { remaining: 62, remainingPercentage: 62, resetAt: realResetInThePast },
    },
  });

  assert.equal(result.testStatus, "active", "returned snapshot should be cleared");
  assert.equal(result.rateLimitedUntil, null, "returned snapshot should drop rateLimitedUntil");
  assert.equal(result.lastErrorType, null, "returned snapshot should drop lastErrorType");

  const after = await providersDb.getProviderConnectionById(connectionId);
  assert.equal(after.testStatus, "active", "Sonnet/Opus connection should be usable again");
  assert.equal(after.rateLimitedUntil, undefined, "synthetic cooldown must be cleared");
  assert.equal(after.lastErrorType, undefined, "quota_exhausted marker must be cleared");
  assert.equal(after.backoffLevel, 0, "backoff level should reset to 0");
});

test("Claude subscription quota still exhausted keeps the connection locked (no real recovery yet)", async () => {
  // Inverse of the above: the real session window is still exhausted with no parseable
  // reset (mirrors the existing kimi-coding test's semantics) — must stay locked even
  // though other windows (e.g. weekly) show remaining quota.
  const syntheticRateLimitedUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const created = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    accessToken: "claude-access-token",
    refreshToken: "claude-refresh-token",
    testStatus: "unavailable",
    isActive: true,
    lastError: "usage limit reached",
    lastErrorType: "quota_exhausted",
    errorCode: 429,
    rateLimitedUntil: syntheticRateLimitedUntil,
    backoffLevel: 1,
  });
  const connectionId = (created as { id: string }).id;
  const connection = await providersDb.getProviderConnectionById(connectionId);

  const result = await providerLimits.maybeClearRecoveredQuotaState(connection, {
    quotas: {
      "session (5h)": { remaining: 0, remainingPercentage: 0 },
      "weekly (7d)": { remaining: 62, remainingPercentage: 62 },
    },
  });

  assert.equal(result.testStatus, "unavailable", "still-exhausted session window must stay locked");

  const after = await providersDb.getProviderConnectionById(connectionId);
  assert.equal(after.testStatus, "unavailable");
  assert.equal(after.lastErrorType, "quota_exhausted");
  assert.equal(after.rateLimitedUntil, syntheticRateLimitedUntil);
});

test("CAS primitive clears when expected state matches", async () => {
  const created = await createGlmConnectionWithTransientCooldown();
  const connectionId = (created as { id: string }).id;
  const before = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;

  const applied = await providersDb.clearConnectionErrorIfUnchanged(connectionId, {
    testStatus: (before.testStatus as string) ?? null,
    lastErrorAt: (before.lastErrorAt as string) ?? null,
    rateLimitedUntil: (before.rateLimitedUntil as string) ?? null,
  });

  assert.equal(applied, true, "CAS UPDATE should apply when expected state matches");
  const after = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  assert.equal(after.testStatus, "active");
  assert.equal(after.rateLimitedUntil, undefined);
  assert.equal(after.backoffLevel, 0);
});

test("CAS primitive aborts when state changed concurrently", async () => {
  const created = await createGlmConnectionWithTransientCooldown();
  const connectionId = (created as { id: string }).id;
  const before = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;

  // Simulate a concurrent markAccountUnavailable writing a fresh error state.
  const newLastErrorAt = new Date(Date.now() + 1000).toISOString();
  const newRateLimitedUntil = new Date(Date.now() + 120_000).toISOString();
  await providersDb.updateProviderConnection(connectionId, {
    lastErrorAt: newLastErrorAt,
    rateLimitedUntil: newRateLimitedUntil,
    lastError: "fresh 429",
    errorCode: 429,
    backoffLevel: 3,
  });

  const applied = await providersDb.clearConnectionErrorIfUnchanged(connectionId, {
    testStatus: (before.testStatus as string) ?? null,
    lastErrorAt: (before.lastErrorAt as string) ?? null,
    rateLimitedUntil: (before.rateLimitedUntil as string) ?? null,
  });

  assert.equal(applied, false, "CAS UPDATE should abort when state changed");
  const after = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  assert.equal(after.testStatus, "unavailable", "fresh mark should be preserved");
  assert.equal(after.backoffLevel, 3, "fresh backoff level should be preserved");
  assert.equal(after.lastError, "fresh 429");
});

test("quota recovery path does NOT overwrite a concurrent mark (TOCTOU closed)", async () => {
  const created = await createGlmConnectionWithTransientCooldown();
  const connectionId = (created as { id: string }).id;
  const snapshotBeforeClear = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  const expectedLastErrorAt = (snapshotBeforeClear.lastErrorAt as string) ?? null;

  // Mock fetch so that DURING the quota fetch (between read and clear), a
  // concurrent mark writes a fresh error state. This deterministically
  // reproduces the TOCTOU window the CAS primitive is meant to close.
  const concurrentMarkFetch = (() => {
    // Simulate concurrent markAccountUnavailable writing fresh state.
    providersDb.updateProviderConnection(connectionId, {
      lastErrorAt: new Date(Date.now() + 1000).toISOString(),
      rateLimitedUntil: new Date(Date.now() + 120_000).toISOString(),
      lastError: "fresh concurrent 429",
      errorCode: 429,
      backoffLevel: 3,
    });
    return glmQuotaResponse();
  }) as typeof fetch;

  await withMockedFetch(concurrentMarkFetch, async () => {
    await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  });

  const after = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  // Recovery should have aborted (CAS miss) — fresh mark must survive.
  assert.notEqual(
    after.lastErrorAt,
    expectedLastErrorAt,
    "fresh lastErrorAt must not be overwritten by recovery clear"
  );
  assert.equal(after.testStatus, "unavailable", "fresh testStatus must survive");
  assert.equal(after.backoffLevel, 3, "fresh backoff level must survive");
  assert.equal(after.lastError, "fresh concurrent 429");
});

function claudeUsageResponseWithQueuedExtraUsage() {
  // Session/weekly windows are fully recovered (low utilization, future reset)
  // but extra_usage.queued stays true — the two states are orthogonal upstream.
  return new Response(
    JSON.stringify({
      tier: "pro",
      five_hour: {
        utilization: 5,
        resets_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      },
      seven_day: {
        utilization: 10,
        resets_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      },
      extra_usage: { queued: true },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function claudeBootstrapResponseForExtraUsageTest() {
  return new Response(
    JSON.stringify({
      oauth_account: {
        account_uuid: "account-uuid-extra-usage-test",
        account_email: "claude-extra-usage@example.test",
        organization_uuid: "org-uuid-extra-usage-test",
        organization_name: "Extra Usage Test Org",
        organization_type: "pro",
        organization_rate_limit_tier: "pro",
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

test("Claude extra-usage block stays locked through the real sync chain when recovered quota windows coexist with extraUsage.queued=true", async () => {
  // Walks the REAL call order inside fetchLiveProviderLimitsWithOptions:
  //   syncClaudeExtraUsageStateIfNeeded  → re-asserts the extra-usage block
  //   maybeClearRecoveredQuotaState      → must NOT undo it just because the
  //                                        session/weekly quota windows look
  //                                        recovered in the same fetch.
  const created = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: `Claude Extra Usage ${Date.now()} ${Math.random()}`,
    email: `claude-extra-usage-${Date.now()}@example.test`,
    accessToken: "claude-access-token",
    refreshToken: "claude-refresh-token",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    testStatus: "unavailable",
    isActive: true,
    lastError: "Claude extra usage was detected and blocked by this connection policy.",
    lastErrorType: "quota_exhausted",
    lastErrorSource: "extra_usage",
    errorCode: 429,
    rateLimitedUntil: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    backoffLevel: 1,
    // blockExtraUsage defaults to enabled (policy is opt-out via `=== false`).
    providerSpecificData: {},
  });
  const connectionId = (created as { id: string }).id;

  await withMockedFetch(
    (async (url) => {
      const urlText = String(url);
      if (urlText.includes("/api/claude_cli/bootstrap")) {
        return claudeBootstrapResponseForExtraUsageTest();
      }
      return claudeUsageResponseWithQueuedExtraUsage();
    }) as typeof fetch,
    async () => {
      const result = await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
      assert.equal(
        result.connection.testStatus,
        "unavailable",
        "returned snapshot must stay blocked"
      );
      assert.equal(result.connection.lastErrorSource, "extra_usage");
    }
  );

  const after = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  assert.equal(after.testStatus, "unavailable", "connection must remain unavailable");
  assert.equal(after.lastErrorType, "quota_exhausted");
  assert.equal(
    after.lastErrorSource,
    "extra_usage",
    "extra_usage marker must survive the general recovery-clearing logic"
  );
});

test("quota refresh does not clear active Codex 502 server_error overload quarantine", async () => {
  const quarantineUntil = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const created = await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: `Codex Overload Quarantine ${Date.now()}`,
    accessToken: "codex-access-token",
    refreshToken: "codex-refresh-token",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    testStatus: "unavailable",
    isActive: true,
    lastError: "Our servers are currently overloaded. Please try again later.",
    lastErrorType: "server_error",
    errorCode: "502.0",
    rateLimitedUntil: quarantineUntil,
    backoffLevel: 2,
  });
  const connectionId = (created as { id: string }).id;
  await providersDb.updateProviderConnection(connectionId, { backoffLevel: 2 });
  const connection = (await providersDb.getProviderConnectionById(
    connectionId
  )) as Parameters<typeof providerLimits.maybeClearRecoveredQuotaState>[0];

  const result = await providerLimits.maybeClearRecoveredQuotaState(connection, {
    quotas: {
      session: { used: 0, total: 100, remainingPercentage: 100 },
      weekly: { used: 4, total: 100, remainingPercentage: 96 },
    },
  });

  assert.equal(result.testStatus, "unavailable", "active 502 quarantine must stay unavailable");
  assert.equal(result.rateLimitedUntil, quarantineUntil);
  assert.equal(result.lastErrorType, "server_error");

  const after = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  assert.equal(after.testStatus, "unavailable");
  assert.equal(after.rateLimitedUntil, quarantineUntil);
  assert.equal(after.lastErrorType, "server_error");
  assert.equal(after.backoffLevel, 2);

  // Also verify through the full fetchAndPersistProviderLimits sync chain
  // (reproducing the 60s /api/usage/{id} poll against chatgpt.com/backend-api/wham/usage).
  await withMockedFetch(
    (async () =>
      new Response(
        JSON.stringify({
          plan_type: "plus",
          rate_limit: {
            primary_window: {
              used_percent: 0,
              reset_at: Math.floor(Date.now() / 1000) + 3 * 3600,
              limit_window_seconds: 18000,
            },
            secondary_window: {
              used_percent: 4,
              reset_at: Math.floor(Date.now() / 1000) + 3 * 86400,
              limit_window_seconds: 604800,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as unknown as typeof fetch,
    async () => {
      const synced = await providerLimits.fetchAndPersistProviderLimits(connectionId, "scheduled");
      assert.equal(synced.connection.testStatus, "unavailable");
      assert.equal(synced.connection.rateLimitedUntil, quarantineUntil);
    }
  );

  const afterSync = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  assert.equal(afterSync.testStatus, "unavailable");
  assert.equal(afterSync.rateLimitedUntil, quarantineUntil);
  assert.equal(afterSync.lastErrorType, "server_error");
  assert.equal(afterSync.backoffLevel, 2);
});

test("quota refresh does not clear active 5xx cooldown even when lastErrorType is absent or rate_limited", async () => {
  const futureUntil = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  for (const variant of [
    { lastErrorType: null, errorCode: "502.0" },
    { lastErrorType: "rate_limited", errorCode: 529 },
  ]) {
    const created = await providersDb.createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: `Codex 5xx Variant ${Date.now()} ${Math.random()}`,
      accessToken: "codex-access-token",
      refreshToken: "codex-refresh-token",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      testStatus: "unavailable",
      isActive: true,
      lastError: "Overloaded",
      lastErrorType: variant.lastErrorType,
      errorCode: variant.errorCode,
      rateLimitedUntil: futureUntil,
      backoffLevel: 1,
    });
    const connectionId = (created as { id: string }).id;
    const connection = (await providersDb.getProviderConnectionById(
      connectionId
    )) as Parameters<typeof providerLimits.maybeClearRecoveredQuotaState>[0];

    const result = await providerLimits.maybeClearRecoveredQuotaState(connection, {
      quotas: { session: { used: 0, total: 100, remainingPercentage: 100 } },
    });

    assert.equal(result.testStatus, "unavailable");
    assert.equal(result.rateLimitedUntil, futureUntil);
  }
});

test("quota refresh clears Codex 502 server_error state once its quarantine has elapsed", async () => {
  const elapsedUntil = new Date(Date.now() - 60 * 1000).toISOString();
  const created = await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: `Codex Elapsed Quarantine ${Date.now()}`,
    accessToken: "codex-access-token",
    refreshToken: "codex-refresh-token",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    testStatus: "unavailable",
    isActive: true,
    lastError: "Our servers are currently overloaded. Please try again later.",
    lastErrorType: "server_error",
    errorCode: "502.0",
    rateLimitedUntil: elapsedUntil,
    backoffLevel: 2,
  });
  const connectionId = (created as { id: string }).id;
  const connection = (await providersDb.getProviderConnectionById(
    connectionId
  )) as Parameters<typeof providerLimits.maybeClearRecoveredQuotaState>[0];

  const result = await providerLimits.maybeClearRecoveredQuotaState(connection, {
    quotas: {
      session: { used: 0, total: 100, remainingPercentage: 100 },
    },
  });

  assert.equal(result.testStatus, "active");
  assert.equal(result.rateLimitedUntil, null);
  assert.equal(result.lastErrorType, null);

  const after = (await providersDb.getProviderConnectionById(connectionId)) as Record<
    string,
    unknown
  >;
  assert.equal(after.testStatus, "active");
  assert.equal(after.rateLimitedUntil, undefined);
  assert.equal(after.lastErrorType, undefined);
  assert.equal(after.backoffLevel, 0);
});
