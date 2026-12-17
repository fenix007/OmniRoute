import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-kiro-429-backoff-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "test-kiro-429-backoff-secret";

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const tokenLimitsDb = await import("../../src/lib/db/tokenLimits.ts");
const auth = await import("../../src/sse/services/auth.ts");
const { handleChat } = await import("../../src/sse/handlers/chat.ts");
const { shouldSkipConnDisable } = await import("../../open-sse/services/combo/comboPredicates.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const {
  KIRO_429_WINDOW_MS,
  isKiroProvider,
  recordKiroRateLimitCooldownMs,
  resetKiroRateLimitCooldowns,
} = await import("../../open-sse/services/kiroRateLimitCooldown.ts");
const { applyComboTargetExhaustion } =
  await import("../../open-sse/services/combo/targetExhaustion.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { quotaRecoveryStillBlocked } =
  await import("../../src/lib/usage/providerLimits/recoveryPolicy.ts");

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

async function createKiroConnection(provider = "kiro") {
  return providersDb.createProviderConnection({
    provider,
    authType: "oauth",
    name: `Kiro ${provider} ${Date.now()} ${Math.random()}`,
    accessToken: "kiro-access-token",
    refreshToken: "kiro-refresh-token",
    isActive: true,
    testStatus: "active",
  }) as Promise<{ id: string }>;
}

test.beforeEach(() => {
  resetKiroRateLimitCooldowns();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(() => {
  resetKiroRateLimitCooldowns();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("recordKiroRateLimitCooldownMs escalates 15s -> 30s -> 60s -> 120s for kiro and kr, ignores quota_exhausted, and decays after 10m", () => {
  assert.equal(isKiroProvider("kiro"), true);
  assert.equal(isKiroProvider("kr"), true);
  assert.equal(isKiroProvider("KR"), true);
  assert.equal(isKiroProvider("codex"), false);

  const t0 = 1_700_000_000_000;
  assert.equal(
    recordKiroRateLimitCooldownMs("kiro", "conn-1", 429, "Too many requests", { nowMs: t0 }),
    15_000
  );
  // Burst within 2s dedup window stays at tier 1 (15s).
  assert.equal(
    recordKiroRateLimitCooldownMs("kiro", "conn-1", 429, "Too many requests", { nowMs: t0 + 500 }),
    15_000
  );
  assert.equal(
    recordKiroRateLimitCooldownMs("kr", "conn-1", 429, "Too many requests", { nowMs: t0 + 5_000 }),
    30_000
  );
  assert.equal(
    recordKiroRateLimitCooldownMs("kiro", "conn-1", 429, "Too many requests", {
      nowMs: t0 + 40_000,
    }),
    60_000
  );
  assert.equal(
    recordKiroRateLimitCooldownMs("kr", "conn-1", 429, "Too many requests", {
      nowMs: t0 + 110_000,
    }),
    120_000
  );
  assert.equal(
    recordKiroRateLimitCooldownMs("kiro", "conn-1", 429, "Too many requests", {
      nowMs: t0 + 240_000,
    }),
    120_000
  );

  // Quota-exhausted 429s must NOT be counted as RPM throttling events.
  assert.equal(
    recordKiroRateLimitCooldownMs("kiro", "conn-quota", 429, "Too many requests", {
      failureKind: "quota_exhausted",
      nowMs: t0,
    }),
    0
  );
  assert.equal(
    recordKiroRateLimitCooldownMs("kiro", "conn-quota", 429, "Too many requests", {
      reason: "quota_exhausted",
      nowMs: t0,
    }),
    0
  );
  assert.equal(
    recordKiroRateLimitCooldownMs("kiro", "conn-quota", 429, "Monthly usage limit reached", {
      nowMs: t0,
    }),
    0
  );
  // Non-Kiro / non-429 are ignored.
  assert.equal(
    recordKiroRateLimitCooldownMs("openai", "conn-o", 429, "Too many requests", { nowMs: t0 }),
    0
  );
  assert.equal(
    recordKiroRateLimitCooldownMs("kiro", "conn-1", 502, "Bad gateway", { nowMs: t0 }),
    0
  );

  // After the 10-minute sliding window expires, escalation decays back to 15s.
  assert.equal(
    recordKiroRateLimitCooldownMs("kiro", "conn-1", 429, "Too many requests", {
      nowMs: t0 + 240_000 + KIRO_429_WINDOW_MS + 1,
    }),
    15_000
  );
});

test("markAccountUnavailable escalates Kiro/kr 429 across intervening clearAccountError, extends active cooldown after burst window, and honors long Retry-After", async () => {
  const conn = await createKiroConnection("kiro");

  const originalNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try {
    // 1st 429 -> 15s persisted connection-wide cooldown.
    const first = await auth.markAccountUnavailable(
      conn.id,
      429,
      "Too many requests",
      "kiro",
      "claude-haiku-4.5",
      null,
      { persistUnavailableState: true, failureKind: "rate_limit" }
    );
    assert.equal(first.cooldownMs, 15_000);

    // Concurrent burst hit 500ms later during active cooldown must NOT extend/escalate.
    now += 500;
    const burst = await auth.markAccountUnavailable(
      conn.id,
      429,
      "Too many requests",
      "kiro",
      "claude-haiku-4.5",
      null,
      { persistUnavailableState: true, failureKind: "rate_limit" }
    );
    assert.equal(burst.cooldownMs, 14_500);

    // Repeat 429 4s later while still inside active cooldown -> escalates to 30s and extends DB cooldown!
    now += 4_000;
    const repeatWhileActive = await auth.markAccountUnavailable(
      conn.id,
      429,
      "Too many requests",
      "kiro",
      "claude-sonnet-4.5",
      null,
      { persistUnavailableState: true, failureKind: "rate_limit" }
    );
    assert.equal(repeatWhileActive.cooldownMs, 30_000);
    const updatedActive = (await providersDb.getProviderConnectionById(conn.id)) as {
      rateLimitedUntil?: string;
    };
    assert.equal(Date.parse(String(updatedActive.rateLimitedUntil)), now + 30_000);

    // Simulate cooldown expiry + one intervening 200 OK calling clearAccountError.
    now += 35_000;
    const beforeClear = (await providersDb.getProviderConnectionById(conn.id)) as Record<
      string,
      unknown
    >;
    await auth.clearAccountError(conn.id, beforeClear);

    // Next 429 must advance to 60s (NOT reset back to 5s or 15s!).
    now += 3_000;
    const afterSuccess = await auth.markAccountUnavailable(
      conn.id,
      429,
      "Too many requests",
      "kiro",
      "claude-haiku-4.5",
      null,
      { persistUnavailableState: true, failureKind: "rate_limit" }
    );
    assert.equal(afterSuccess.cooldownMs, 60_000);

    // Explicit longer Retry-After (180s) must always win over the RPM tier (even on kr alias).
    const krConn = await createKiroConnection("kr");
    const withRetryAfter = await auth.markAccountUnavailable(
      krConn.id,
      429,
      "Too many requests",
      "kr",
      "claude-haiku-4.5",
      null,
      { persistUnavailableState: true, failureKind: "rate_limit", retryAfterMs: 180_000 }
    );
    assert.equal(withRetryAfter.cooldownMs, 180_000);
  } finally {
    Date.now = originalNow;
  }
});

test("Kiro and kr do not enter transientRateLimitedProviders and do not bypass rateLimitedUntil in priority or round-robin combos", async () => {
  for (const provider of ["kiro", "kr"]) {
    const sets = {
      exhaustedProviders: new Set<string>(),
      exhaustedConnections: new Set<string>(),
      transientRateLimitedProviders: new Set<string>(),
    };
    applyComboTargetExhaustion(
      {
        provider,
        modelStr: `${provider}/claude-haiku-4.5`,
        rawModel: "claude-haiku-4.5",
      } as never,
      {
        result: { status: 429 },
        fallbackResult: { shouldFallback: true, cooldownMs: 15_000, reason: "rate_limit_exceeded" },
        errorText: "Too many requests",
        rawModel: "claude-haiku-4.5",
        isTokenLimitBreach: false,
        allAccountsRateLimited: false,
        sets,
        log: noopLog,
        tag: "COMBO",
        exhaustedLogLevel: "info",
      }
    );
    assert.equal(
      sets.transientRateLimitedProviders.has(provider),
      false,
      `${provider} must not be added to transientRateLimitedProviders`
    );
  }

  for (const strategy of ["priority", "round-robin"] as const) {
    const seenTargets: Array<{ model: string; allowRateLimitedConnection?: boolean }> = [];
    const res = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "hi" }] },
      combo: {
        name: `kiro-no-bypass-${strategy}`,
        strategy,
        models: ["kiro/claude-haiku-4.5", "kiro/claude-sonnet-4.5"],
        config: { maxRetries: 0, retryDelayMs: 0 },
      },
      handleSingleModel: async (
        _body: unknown,
        model: string,
        target?: { allowRateLimitedConnection?: boolean }
      ) => {
        seenTargets.push({
          model,
          allowRateLimitedConnection: target?.allowRateLimitedConnection,
        });
        return new Response(JSON.stringify({ error: { message: "Too many requests" } }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      },
      isModelAvailable: async () => true,
      log: noopLog,
      settings: null,
      allCombos: null,
      relayOptions: null as never,
    });
    assert.equal(res.status, 429);
    assert.equal(seenTargets.length, 2);
    assert.equal(
      seenTargets[1].allowRateLimitedConnection ?? false,
      false,
      `second Kiro target in ${strategy} combo must NOT receive allowRateLimitedConnection=true`
    );
  }
});

test("quotaRecoveryStillBlocked preserves active Kiro/kr RPM 429 cooldown despite positive monthly balance", () => {
  const nowMs = 1_700_000_000_000;
  const positiveMonthlyUsage = {
    quotas: {
      monthly: { used: 50, total: 500, remaining: 450, remainingPercentage: 90 },
    },
  };

  for (const provider of ["kiro", "kr"]) {
    assert.equal(
      quotaRecoveryStillBlocked(
        {
          id: "kiro-conn",
          provider,
          errorCode: 429,
          lastErrorType: "rate_limited",
          rateLimitedUntil: new Date(nowMs + 45_000).toISOString(),
        },
        positiveMonthlyUsage,
        nowMs
      ),
      true,
      `active ${provider} 429 RPM cooldown must not be cleared by positive monthly balance`
    );

    assert.equal(
      quotaRecoveryStillBlocked(
        {
          id: "kiro-conn",
          provider,
          errorCode: 429,
          lastErrorType: "rate_limited",
          rateLimitedUntil: new Date(nowMs - 1_000).toISOString(),
        },
        positiveMonthlyUsage,
        nowMs
      ),
      false,
      `expired ${provider} 429 RPM cooldown should clear normally`
    );
  }
});

function makeKiroEventStreamFrame(
  eventType: string,
  payloadObj: Record<string, unknown>
): Uint8Array {
  const enc = new TextEncoder();
  const nameBytes = enc.encode(":event-type");
  const valueBytes = enc.encode(eventType);
  const headersBuf = new Uint8Array(1 + nameBytes.length + 1 + 2 + valueBytes.length);
  headersBuf[0] = nameBytes.length;
  headersBuf.set(nameBytes, 1);
  headersBuf[1 + nameBytes.length] = 7; // AWS EventStream string header type
  headersBuf[2 + nameBytes.length] = (valueBytes.length >> 8) & 0xff;
  headersBuf[3 + nameBytes.length] = valueBytes.length & 0xff;
  headersBuf.set(valueBytes, 4 + nameBytes.length);

  const payloadBytes = enc.encode(JSON.stringify(payloadObj));
  const totalLen = 12 + headersBuf.length + payloadBytes.length + 4;
  const frame = new Uint8Array(totalLen);
  const view = new DataView(frame.buffer);
  view.setUint32(0, totalLen, false);
  view.setUint32(4, headersBuf.length, false);
  view.setUint32(8, crc32(frame.slice(0, 8)), false);
  frame.set(headersBuf, 12);
  frame.set(payloadBytes, 12 + headersBuf.length);
  view.setUint32(totalLen - 4, crc32(frame.slice(0, totalLen - 4)), false);
  return frame;
}

test("local API-key TOKEN_LIMIT_EXCEEDED never cools shared Kiro account or advances RPM tracker for other keys", async () => {
  assert.equal(
    shouldSkipConnDisable({ status: 429, errorCode: "TOKEN_LIMIT_EXCEEDED" }, false, false, "kiro"),
    true
  );

  await settingsDb.updateSettings({ requestRetry: 0, maxRetryIntervalSec: 0 });
  const conn = await createKiroConnection("kiro");
  const keyA = await apiKeysDb.createApiKey("Key A", "kiro-token-limit-machine");
  const keyB = await apiKeysDb.createApiKey("Key B", "kiro-token-limit-machine");
  const keyALimit = tokenLimitsDb.upsertTokenLimit({
    apiKeyId: keyA.id,
    scopeType: "provider",
    scopeValue: "kiro",
    tokenLimit: 100,
  });
  const { windowStart } = tokenLimitsDb.resetWindowIfElapsed(keyALimit);
  tokenLimitsDb.incrementWindowTokens(keyALimit.id, windowStart, 150);

  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = (async () => {
    upstreamCalls += 1;
    if (upstreamCalls === 1) {
      const frame = makeKiroEventStreamFrame("assistantResponseEvent", { content: "ok for key B" });
      return new Response(frame, {
        status: 200,
        headers: { "Content-Type": "application/vnd.amazon.eventstream" },
      });
    }
    return new Response(JSON.stringify({ message: "Too many requests" }), {
      status: 429,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    // 1) Key A exceeds its own local provider-scoped token limit (Tier 2 in chatCore.ts:2965)
    //    -> immediate 429 TOKEN_LIMIT_EXCEEDED, 0 upstream calls.
    const resKeyA = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${keyA.key}`,
        },
        body: JSON.stringify({
          model: "kiro/claude-haiku-4.5",
          stream: false,
          messages: [{ role: "user", content: "from key A" }],
        }),
      })
    );
    assert.equal(resKeyA.status, 429);
    const bodyA = (await resKeyA.json()) as { error?: { code?: string } };
    assert.equal(bodyA.error?.code, "TOKEN_LIMIT_EXCEEDED");
    assert.equal(upstreamCalls, 0, "local TOKEN_LIMIT_EXCEEDED must not reach upstream");

    const afterKeyA = (await providersDb.getProviderConnectionById(conn.id)) as Record<
      string,
      unknown
    >;
    assert.equal(afterKeyA.rateLimitedUntil ?? null, null);
    assert.equal(afterKeyA.backoffLevel ?? 0, 0);

    // 2) Key B immediately uses the exact same shared Kiro account without cooldown.
    const resKeyB = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${keyB.key}`,
        },
        body: JSON.stringify({
          model: "kiro/claude-haiku-4.5",
          stream: false,
          messages: [{ role: "user", content: "from key B" }],
        }),
      })
    );
    assert.equal(resKeyB.status, 200);
    const bodyB = await resKeyB.text();
    assert.match(bodyB, /ok for key B/);
    assert.equal(upstreamCalls, 1);

    // 3) The first real upstream 429 afterwards gets tier 1 (15s), proving Key A did not advance RPM tracker.
    const realFirst429 = await auth.markAccountUnavailable(
      conn.id,
      429,
      "Too many requests",
      "kiro",
      "claude-haiku-4.5",
      null,
      { persistUnavailableState: true, failureKind: "rate_limit" }
    );
    assert.equal(realFirst429.cooldownMs, 15_000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
