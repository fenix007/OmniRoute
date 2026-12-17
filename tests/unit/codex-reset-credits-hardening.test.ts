import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-codex-reset-hardening-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "test-codex-reset-hardening-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const resetCredits = await import("../../src/lib/usage/codexResetCredits.ts");
const resetCreditsRoute =
  await import("../../src/app/api/usage/[connectionId]/codex-reset-credits/route.ts");
const { resetQuotaFetchThrottle } = await import("../../open-sse/services/quotaFetchThrottle.ts");

const originalFetch = globalThis.fetch;
const originalMinInterval = process.env.OMNIROUTE_QUOTA_FETCH_MIN_INTERVAL_MS;
const originalBackoffMs = process.env.OMNIROUTE_CODEX_RESET_CREDITS_FAILURE_BACKOFF_MS;
const originalInitialPassword = process.env.INITIAL_PASSWORD;
const originalRequireApiKey = process.env.REQUIRE_API_KEY;

async function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

async function createCodexConnection(overrides: Record<string, unknown> = {}) {
  return providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: `Codex Hardening ${Date.now()} ${Math.random()}`,
    email: `codex-hardening-${Date.now()}-${Math.random()}@example.test`,
    accessToken: "codex-access-token-v1",
    refreshToken: "codex-refresh-token-v1",
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    providerSpecificData: { workspaceId: "workspace-hardening" },
    ...overrides,
  });
}

test.beforeEach(async () => {
  globalThis.fetch = originalFetch;
  process.env.OMNIROUTE_QUOTA_FETCH_MIN_INTERVAL_MS = "0";
  delete process.env.OMNIROUTE_CODEX_RESET_CREDITS_FAILURE_BACKOFF_MS;
  delete process.env.INITIAL_PASSWORD;
  delete process.env.REQUIRE_API_KEY;
  resetQuotaFetchThrottle();
  resetCredits.__resetCodexResetCreditFailureBackoffsForTests();
  resetCredits.__resetCodexResetCreditListStateForTests();
  await resetStorage();
});

test.after(() => {
  globalThis.fetch = originalFetch;
  if (originalMinInterval === undefined) delete process.env.OMNIROUTE_QUOTA_FETCH_MIN_INTERVAL_MS;
  else process.env.OMNIROUTE_QUOTA_FETCH_MIN_INTERVAL_MS = originalMinInterval;
  if (originalBackoffMs === undefined)
    delete process.env.OMNIROUTE_CODEX_RESET_CREDITS_FAILURE_BACKOFF_MS;
  else process.env.OMNIROUTE_CODEX_RESET_CREDITS_FAILURE_BACKOFF_MS = originalBackoffMs;
  if (originalInitialPassword === undefined) delete process.env.INITIAL_PASSWORD;
  else process.env.INITIAL_PASSWORD = originalInitialPassword;
  if (originalRequireApiKey === undefined) delete process.env.REQUIRE_API_KEY;
  else process.env.REQUIRE_API_KEY = originalRequireApiKey;
  resetQuotaFetchThrottle();
  resetCredits.__resetCodexResetCreditFailureBackoffsForTests();
  resetCredits.__resetCodexResetCreditListStateForTests();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("listCodexResetCredits does not force OAuth refresh or retry on 403, but does retry once on 401", async () => {
  const forbiddenConn = (await createCodexConnection()) as { id: string };
  const forbiddenUrls: string[] = [];

  globalThis.fetch = async (url) => {
    forbiddenUrls.push(String(url));
    return new Response(JSON.stringify({ detail: "waf_forbidden_secret" }), { status: 403 });
  };

  await assert.rejects(
    () => resetCredits.listCodexResetCredits(forbiddenConn.id),
    (error: unknown) =>
      error instanceof resetCredits.CodexResetCreditError &&
      error.status === 502 &&
      error.code === "codex_reset_credit_upstream_error" &&
      error.upstreamStatus === 403 &&
      error.fromBackoff === false
  );
  assert.equal(forbiddenUrls.length, 1, "403 must not force-refresh OAuth or retry upstream");

  const expiredConn = (await createCodexConnection()) as { id: string };
  let creditsHits = 0;
  let tokenRefreshHits = 0;

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes("oauth/token")) {
      tokenRefreshHits += 1;
      return Response.json({
        access_token: "codex-access-token-refreshed",
        refresh_token: "codex-refresh-token-refreshed",
        expires_in: 3600,
      });
    }
    if (target.endsWith("/rate-limit-reset-credits")) {
      creditsHits += 1;
      if (creditsHits === 1) {
        return new Response("unauthorized", { status: 401 });
      }
      return Response.json({
        credits: [
          { id: "credit-after-401", status: "available", expires_at: "2099-01-01T00:00:00Z" },
        ],
      });
    }
    return new Response("unexpected", { status: 500 });
  };

  const recovered = await resetCredits.listCodexResetCredits(expiredConn.id);
  assert.equal(recovered.availableCount, 1);
  assert.equal(tokenRefreshHits, 1, "401 must trigger exactly one OAuth refresh");
  assert.equal(creditsHits, 2, "401 must retry GET reset credits exactly once");
});

test("consumeCodexResetCredit does not force refresh or add extra retry on 403 for GET or POST", async () => {
  const connGet403 = (await createCodexConnection()) as { id: string };
  const get403Calls: string[] = [];

  globalThis.fetch = async (url) => {
    get403Calls.push(String(url));
    return new Response("forbidden", { status: 403 });
  };

  await assert.rejects(
    () => resetCredits.consumeCodexResetCredit(connGet403.id, "redeem-get-403"),
    (error: unknown) =>
      error instanceof resetCredits.CodexResetCreditError &&
      error.status === 403 &&
      error.upstreamStatus === 403
  );
  assert.equal(get403Calls.length, 1, "403 on GET credits must not trigger refresh or retry");

  const connPost403 = (await createCodexConnection()) as { id: string };
  const post403Calls: Array<{ url: string; method?: string }> = [];

  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    post403Calls.push({ url: target, method: init.method });
    if (target.endsWith("/rate-limit-reset-credits")) {
      return Response.json({ credits: [{ id: "credit-1", status: "available" }] });
    }
    if (target.includes("/rate-limit-reset-credits/consume")) {
      return new Response("forbidden", { status: 403 });
    }
    return new Response("unexpected", { status: 500 });
  };

  await assert.rejects(
    () => resetCredits.consumeCodexResetCredit(connPost403.id, "redeem-post-403"),
    (error: unknown) =>
      error instanceof resetCredits.CodexResetCreditError &&
      error.status === 403 &&
      error.upstreamStatus === 403
  );
  assert.equal(
    post403Calls.length,
    2,
    "403 on POST consume must stop after the single GET + single POST (no extra refresh/retry)"
  );
});

test("negative backoff suppresses repeated upstream fetches, handles network errors as 502, and invalidates on token change", async () => {
  const conn = (await createCodexConnection()) as { id: string };
  let fetchCount = 0;

  globalThis.fetch = async () => {
    fetchCount += 1;
    throw new TypeError("socket hang up");
  };

  await assert.rejects(
    () => resetCredits.listCodexResetCredits(`  ${conn.id}  `),
    (error: unknown) =>
      error instanceof resetCredits.CodexResetCreditError &&
      error.status === 502 &&
      error.code === "codex_reset_credit_upstream_error" &&
      error.upstreamStatus === null &&
      error.fromBackoff === false
  );
  assert.equal(fetchCount, 1);

  await assert.rejects(
    () => resetCredits.listCodexResetCredits(conn.id),
    (error: unknown) =>
      error instanceof resetCredits.CodexResetCreditError &&
      error.status === 502 &&
      error.code === "codex_reset_credit_upstream_error" &&
      error.upstreamStatus === null &&
      error.fromBackoff === true
  );
  assert.equal(fetchCount, 1, "active negative backoff must skip upstream fetch");

  // Re-authentication changes accessToken -> stale negative backoff must invalidate immediately.
  await providersDb.updateProviderConnection(conn.id, {
    accessToken: "codex-access-token-v2-reauthed",
  });
  globalThis.fetch = async () => {
    fetchCount += 1;
    return Response.json({
      credits: [{ id: "credit-fresh", status: "available", expires_at: "2099-05-01T00:00:00Z" }],
    });
  };

  const listed = await resetCredits.listCodexResetCredits(conn.id);
  assert.equal(listed.availableCount, 1);
  assert.equal(fetchCount, 2, "token change must invalidate negative backoff immediately");
});

test("consumeCodexResetCredit bypasses negative backoff and clears both positive and negative caches on success", async () => {
  const conn = (await createCodexConnection()) as { id: string };
  resetCredits.__setCachedCodexResetCreditsForTests(conn.id, {
    availableCount: 1,
    credits: [{ expiresAt: "2099-05-01T00:00:00.000Z" }],
  });

  // Prime negative backoff with a 429 + Retry-After header.
  globalThis.fetch = async () =>
    new Response("rate limited", { status: 429, headers: { "retry-after": "600" } });
  await assert.rejects(() => resetCredits.listCodexResetCredits(conn.id));

  let listHits = 0;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith("/rate-limit-reset-credits")) {
      listHits += 1;
      return Response.json({
        credits: [
          { id: "credit-redeemable", status: "available", expires_at: "2099-05-01T00:00:00Z" },
        ],
      });
    }
    if (target.includes("/rate-limit-reset-credits/consume")) {
      return Response.json({ code: "reset" });
    }
    if (target.includes("/backend-api/wham/usage")) {
      return Response.json({
        plan_type: "plus",
        rate_limit: { primary_window: { used_percent: 0 } },
      });
    }
    return new Response("unexpected", { status: 500 });
  };

  const redeemed = await resetCredits.consumeCodexResetCredit(conn.id, "redeem-bypass-backoff");
  assert.equal(redeemed.outcome, "reset");
  assert.equal(listHits, 1, "consume must bypass negative backoff");
  assert.equal(
    resetCredits.getCachedCodexResetCredits(conn.id),
    null,
    "successful consume must clear positive reset-credit cache"
  );

  // Subsequent listCodexResetCredits must NOT be stuck in previous negative backoff.
  const listed = await resetCredits.listCodexResetCredits(conn.id);
  assert.equal(listed.availableCount, 1);
  assert.equal(listHits, 2, "successful consume must clear negative backoff");
});

test("listCodexResetCredits deduplicates concurrent in-flight requests and paces genuine fetches via throttleQuotaFetch", async () => {
  const connA = (await createCodexConnection()) as { id: string };
  const connB = (await createCodexConnection()) as { id: string };

  let fetchCalls = 0;
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  globalThis.fetch = async () => {
    fetchCalls += 1;
    await gate;
    return Response.json({ credits: [] });
  };

  const p1 = resetCredits.listCodexResetCredits(connA.id);
  const p2 = resetCredits.listCodexResetCredits(` ${connA.id} `);
  const p3 = resetCredits.listCodexResetCredits(connA.id);
  releaseFirst();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(
    fetchCalls,
    1,
    "concurrent calls for normalized connectionId must collapse to 1 fetch"
  );
  assert.deepEqual(r1, r2);
  assert.deepEqual(r2, r3);

  // Verify throttleQuotaFetch paces two distinct real fetches when enabled.
  process.env.OMNIROUTE_QUOTA_FETCH_MIN_INTERVAL_MS = "35";
  resetQuotaFetchThrottle();
  const startTimes: number[] = [];
  globalThis.fetch = async () => {
    startTimes.push(Date.now());
    return Response.json({ credits: [] });
  };

  await Promise.all([
    resetCredits.listCodexResetCredits(connA.id),
    resetCredits.listCodexResetCredits(connB.id),
  ]);
  assert.equal(startTimes.length, 2);
  assert.ok(
    startTimes[1] - startTimes[0] >= 25,
    `expected throttle spacing >= 25ms, got ${startTimes[1] - startTimes[0]}ms`
  );
});

test("GET /api/usage/[connectionId]/codex-reset-credits logs upstreamStatus safely once and suppresses spam on backoff hits", async () => {
  const conn = (await createCodexConnection()) as { id: string };
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ secret_token: "do-not-log-me" }), { status: 403 });

  const warnLogs: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnLogs.push(args);
  };

  try {
    const first = await resetCreditsRoute.GET(
      new Request(`http://localhost/api/usage/${conn.id}/codex-reset-credits`),
      { params: Promise.resolve({ connectionId: conn.id }) }
    );
    const firstBody = await first.json();
    assert.equal(first.status, 502);
    assert.deepEqual(firstBody, {
      code: "codex_reset_credit_upstream_error",
      error: "Codex reset-credit API request failed.",
    });

    const second = await resetCreditsRoute.GET(
      new Request(`http://localhost/api/usage/${conn.id}/codex-reset-credits`),
      { params: Promise.resolve({ connectionId: conn.id }) }
    );
    const secondBody = await second.json();
    assert.equal(second.status, 502);
    assert.deepEqual(secondBody, firstBody);
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(warnLogs.length, 1, "backoff hits must not spam server logs");
  const serializedLog = JSON.stringify(warnLogs[0]);
  assert.match(serializedLog, /"upstreamStatus":403/);
  assert.equal(serializedLog.includes("do-not-log-me"), false);
  assert.equal(serializedLog.includes("codex-access-token"), false);
});

for (const staleOutcome of ["success", "error"] as const) {
  test(`successful consume invalidates in-flight list (${staleOutcome}) so new list fetches fresh and stale list cannot pollute caches`, async () => {
    const conn = (await createCodexConnection()) as { id: string };
    let listCallCount = 0;
    let releaseStaleA!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStaleA = resolve;
    });
    let staleStarted!: () => void;
    const staleStartedPromise = new Promise<void>((resolve) => {
      staleStarted = resolve;
    });

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.endsWith("/rate-limit-reset-credits")) {
        listCallCount += 1;
        if (listCallCount === 1) {
          staleStarted();
          await staleGate;
          if (staleOutcome === "error") {
            return new Response("upstream failure", { status: 502 });
          }
          return Response.json({
            credits: [
              { id: "stale-credit-1", status: "available", expires_at: "2099-01-01T00:00:00Z" },
              { id: "stale-credit-2", status: "available", expires_at: "2099-02-01T00:00:00Z" },
            ],
          });
        }
        if (listCallCount === 2) {
          // consume's GET credits
          return Response.json({
            credits: [
              { id: "credit-to-spend", status: "available", expires_at: "2099-01-01T00:00:00Z" },
            ],
          });
        }
        // Fresh list B (and any follow-up check) after consume
        return Response.json({ credits: [] });
      }
      if (target.includes("/rate-limit-reset-credits/consume")) {
        return Response.json({ code: "reset" });
      }
      if (target.includes("/backend-api/wham/usage")) {
        return Response.json({
          plan_type: "plus",
          rate_limit: { primary_window: { used_percent: 0 } },
        });
      }
      return new Response("unexpected", { status: 500 });
    };

    const listAPromise = resetCredits.listCodexResetCredits(conn.id);
    await staleStartedPromise;

    const redeemed = await resetCredits.consumeCodexResetCredit(conn.id, `redeem-${staleOutcome}`);
    assert.equal(redeemed.outcome, "reset");

    // GET B starts AFTER consume and MUST NOT join stale GET A.
    const listBResult = await resetCredits.listCodexResetCredits(conn.id);
    assert.deepEqual(listBResult, { availableCount: 0, credits: [] });
    assert.equal(listCallCount, 3, "GET B must issue a fresh upstream fetch after consume");

    // Now let stale GET A finish.
    releaseStaleA();
    if (staleOutcome === "error") {
      await assert.rejects(() => listAPromise);
    } else {
      await listAPromise;
    }

    // Positive cache must keep B's fresh empty snapshot, and negative backoff must stay clear.
    assert.deepEqual(resetCredits.getCachedCodexResetCredits(conn.id), {
      availableCount: 0,
      credits: [],
    });
    const listCAfterStale = await resetCredits.listCodexResetCredits(conn.id);
    assert.deepEqual(listCAfterStale, { availableCount: 0, credits: [] });
    assert.equal(
      listCallCount,
      4,
      "stale GET A must not install negative backoff blocking future lists"
    );
  });
}

test("DB error saving rotated credentials returns 500 without backoff, while network error after 401 rotation records new token fingerprint", async () => {
  // 1) Local DB persistence failure during refresh must return 500 and NOT install negative backoff.
  const connDbErr = (await createCodexConnection()) as { id: string };
  let dbErrCreditsHits = 0;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes("oauth/token")) {
      return Response.json({
        access_token: "rotated-token-db-fail",
        refresh_token: "rotated-refresh-db-fail",
        expires_in: 3600,
      });
    }
    if (target.endsWith("/rate-limit-reset-credits")) {
      dbErrCreditsHits += 1;
      if (dbErrCreditsHits === 1) return new Response("unauthorized", { status: 401 });
      return Response.json({ credits: [] });
    }
    return new Response("unexpected", { status: 500 });
  };

  const db = core.getDbInstance();
  const originalPrepare = db.prepare.bind(db);
  let failNextUpdate = true;
  db.prepare = ((sql: string) => {
    if (failNextUpdate && /^\s*UPDATE\s+provider_connections\b/i.test(sql)) {
      failNextUpdate = false;
      throw new Error("SQLITE_BUSY: simulated credential save failure");
    }
    return originalPrepare(sql);
  }) as typeof db.prepare;

  try {
    await assert.rejects(
      () => resetCredits.listCodexResetCredits(connDbErr.id),
      (error: unknown) =>
        error instanceof resetCredits.CodexResetCreditError &&
        error.status === 500 &&
        error.code === "codex_reset_credit_list_failed"
    );
  } finally {
    db.prepare = originalPrepare;
  }

  // Subsequent call must NOT be blocked by negative backoff.
  const afterDbErr = await resetCredits.listCodexResetCredits(connDbErr.id);
  assert.equal(afterDbErr.availableCount, 0);
  assert.equal(dbErrCreditsHits, 2, "DB error during refresh must not trigger negative backoff");

  // 2) 401 -> refresh A->B -> network error on attempt 2 must record backoff under token B's fingerprint.
  const connNetAfterRotate = (await createCodexConnection({
    accessToken: "token-A",
    refreshToken: "refresh-A",
  })) as { id: string };
  let rotatedCreditsHits = 0;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes("oauth/token")) {
      return Response.json({
        access_token: "token-B-rotated",
        refresh_token: "refresh-B-rotated",
        expires_in: 3600,
      });
    }
    if (target.endsWith("/rate-limit-reset-credits")) {
      rotatedCreditsHits += 1;
      if (rotatedCreditsHits === 1) return new Response("unauthorized", { status: 401 });
      throw new TypeError("ECONNRESET after token rotation");
    }
    return new Response("unexpected", { status: 500 });
  };

  await assert.rejects(
    () => resetCredits.listCodexResetCredits(connNetAfterRotate.id),
    (error: unknown) =>
      error instanceof resetCredits.CodexResetCreditError &&
      error.status === 502 &&
      error.upstreamStatus === null &&
      error.fromBackoff === false
  );
  assert.equal(rotatedCreditsHits, 2);

  // Next call loads rotated token-B from DB and MUST hit active negative backoff (no upstream fetch).
  await assert.rejects(
    () => resetCredits.listCodexResetCredits(connNetAfterRotate.id),
    (error: unknown) =>
      error instanceof resetCredits.CodexResetCreditError &&
      error.status === 502 &&
      error.upstreamStatus === null &&
      error.fromBackoff === true
  );
  assert.equal(
    rotatedCreditsHits,
    2,
    "backoff must be keyed to rotated token B so next call does not bypass backoff"
  );

  // 3) Body-read failure on a non-2xx response preserves the known HTTP upstreamStatus.
  const connBodyErr = (await createCodexConnection()) as { id: string };
  globalThis.fetch = async () =>
    ({
      ok: false,
      status: 502,
      headers: new Headers(),
      text: async () => {
        throw new TypeError("premature EOF reading 502 body");
      },
    }) as unknown as Response;

  await assert.rejects(
    () => resetCredits.listCodexResetCredits(connBodyErr.id),
    (error: unknown) =>
      error instanceof resetCredits.CodexResetCreditError &&
      error.status === 502 &&
      error.upstreamStatus === 502 &&
      error.fromBackoff === false
  );
});
