import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-codex-oauth-recovery-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const { refreshCodexToken, isUnrecoverableRefreshError, _clearRejectedCodexRefreshTokens } =
  await import("../../open-sse/services/tokenRefresh.ts");
const { buildUnrecoverableRefreshCredentialsUpdate, scheduleCodexBackgroundUnauthorizedRecovery } =
  await import("../../open-sse/handlers/chatCore/codexAuthFailure.ts");
const { checkConnection } = await import("../../src/lib/tokenHealthCheck.ts");
const { probeOAuthAccessToken, OAUTH_TEST_CONFIG } =
  await import("../../src/lib/providers/oauthTestConfig.ts");
const { syncAllProviderLimits } = await import("../../src/lib/usage/providerLimits.ts");

const originalFetch = globalThis.fetch;

function makeJwtWithExp(expSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ exp: expSec, sub: "user-123" })).toString(
    "base64url"
  );
  return `${header}.${payload}.sig`;
}

function resetDb(): void {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  _clearRejectedCodexRefreshTokens();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("refreshCodexToken sends JSON payload with refresh_reason, decodes JWT exp, and preserves refresh_token", async () => {
  const captured: Array<{ url: string; init?: RequestInit }> = [];
  const expSec = Math.floor(Date.now() / 1000) + 864_000;
  const jwtAccessToken = makeJwtWithExp(expSec);

  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    captured.push({ url: String(url), init });
    return new Response(
      JSON.stringify({
        access_token: jwtAccessToken,
        expires_in: 3600,
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const result = await refreshCodexToken("rt-keep-me", null, null, {
    refreshReason: "unauthorized_recovery",
  });

  assert.equal(captured.length, 1);
  const headers = captured[0].init?.headers as Record<string, string>;
  assert.equal(headers["Content-Type"], "application/json");
  assert.equal(headers.Accept, "application/json");
  const body = JSON.parse(String(captured[0].init?.body));
  assert.equal(body.grant_type, "refresh_token");
  assert.equal(body.refresh_token, "rt-keep-me");
  assert.equal(body.refresh_reason, "unauthorized_recovery");
  assert.equal("scope" in body, false);
  assert.ok(captured[0].init?.signal instanceof AbortSignal);

  assert.equal(result.accessToken, jwtAccessToken);
  assert.equal(result.refreshToken, "rt-keep-me");
  assert.equal(result.expiresAt, new Date(expSec * 1000).toISOString());
});

test("refreshCodexToken caches SHA-256 fingerprint of rejected refresh tokens and blocks replays", async () => {
  let networkCalls = 0;
  globalThis.fetch = (async () => {
    networkCalls += 1;
    return new Response(
      JSON.stringify({
        error: { code: "refresh_token_invalidated", message: "Refresh token invalidated" },
      }),
      { status: 400, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const first = await refreshCodexToken("dead-codex-rt", null, null, {
    refreshReason: "unauthorized_recovery",
  });
  const second = await refreshCodexToken("dead-codex-rt", null, null, {
    refreshReason: "unauthorized_recovery",
  });

  assert.equal(networkCalls, 1, "dead refresh token must not be replayed against Auth0");
  assert.deepEqual(first, {
    error: "unrecoverable_refresh_error",
    code: "refresh_token_invalidated",
  });
  assert.deepEqual(second, first);
});

test("refreshCodexToken keeps 5xx errors transient without poisoning the rejected-token cache", async () => {
  let networkCalls = 0;
  globalThis.fetch = (async () => {
    networkCalls += 1;
    if (networkCalls === 1) {
      return new Response("upstream error", { status: 503 });
    }
    return new Response(
      JSON.stringify({
        access_token: "recovered-at",
        refresh_token: "rotated-rt",
        expires_in: 7200,
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const first = await refreshCodexToken("transient-rt", null);
  const second = await refreshCodexToken("transient-rt", null);

  assert.equal(first, null);
  assert.equal(second.accessToken, "recovered-at");
  assert.equal(second.refreshToken, "rotated-rt");
  assert.equal(networkCalls, 2);
});

test("scheduleCodexBackgroundUnauthorizedRecovery deduplicates concurrent calls and recovers on refresh success", async () => {
  let refreshCalls = 0;
  const persisted: Array<Record<string, unknown>> = [];
  const creds: Record<string, unknown> = {
    connectionId: "conn-bg-recover",
    refreshToken: "rt-1",
    accessToken: "old-at",
  };

  const runOne = () =>
    scheduleCodexBackgroundUnauthorizedRecovery({
      connectionId: "conn-bg-recover",
      credentials: creds,
      isUnrecoverableRefreshError,
      wasRefreshTokenRotated: () => false,
      onCredentialsRefreshed: async (update) => {
        persisted.push(update);
      },
      refreshCredentials: async (input, persistFn) => {
        refreshCalls += 1;
        assert.equal(input.refreshReason, "unauthorized_recovery");
        await new Promise((resolve) => setTimeout(resolve, 20));
        const next = { accessToken: "fresh-at", refreshToken: "rt-2" };
        await persistFn?.(next);
        return next;
      },
    });

  await Promise.all([runOne(), runOne(), runOne()]);

  assert.equal(refreshCalls, 1);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].accessToken, "fresh-at");
  assert.equal(persisted[0].testStatus, "active");
  assert.equal(persisted[0].isActive, true);
});

test("scheduleCodexBackgroundUnauthorizedRecovery records exact errorCode on confirmed rejection and preserves isActive on transient failure", async () => {
  const rejectedUpdates: Array<Record<string, unknown>> = [];
  await scheduleCodexBackgroundUnauthorizedRecovery({
    connectionId: "conn-bg-dead",
    credentials: { connectionId: "conn-bg-dead", refreshToken: "rt-dead" },
    isUnrecoverableRefreshError,
    wasRefreshTokenRotated: () => false,
    onCredentialsRefreshed: async (update) => {
      rejectedUpdates.push(update);
    },
    refreshCredentials: async () => ({
      error: "unrecoverable_refresh_error",
      code: "refresh_token_invalidated",
    }),
  });

  assert.equal(rejectedUpdates.length, 1);
  assert.equal(rejectedUpdates[0].testStatus, "expired");
  assert.equal(rejectedUpdates[0].isActive, false);
  assert.equal(rejectedUpdates[0].errorCode, "refresh_token_invalidated");
  assert.equal(rejectedUpdates[0].lastErrorType, "unrecoverable_refresh_error");
  assert.equal(rejectedUpdates[0].lastErrorSource, "oauth");

  const transientUpdates: Array<Record<string, unknown>> = [];
  await scheduleCodexBackgroundUnauthorizedRecovery({
    connectionId: "conn-bg-transient",
    credentials: { connectionId: "conn-bg-transient", refreshToken: "rt-temp" },
    parsedMessage: "[401]: Encountered invalidated oauth token for user",
    isUnrecoverableRefreshError,
    wasRefreshTokenRotated: () => false,
    onCredentialsRefreshed: async (update) => {
      transientUpdates.push(update);
    },
    refreshCredentials: async () => null,
  });

  assert.equal(transientUpdates.length, 1);
  assert.equal(transientUpdates[0].testStatus, "expired");
  assert.equal("isActive" in transientUpdates[0], false);
  assert.equal(transientUpdates[0].errorCode, "oauth_token_invalidated");
});

test("buildUnrecoverableRefreshCredentialsUpdate preserves specific refresh error codes", () => {
  const update = buildUnrecoverableRefreshCredentialsUpdate({
    provider: "codex",
    refreshResult: { error: "unrecoverable_refresh_error", code: "invalid_grant" },
    now: "2026-12-08T18:00:00.000Z",
  });
  assert.equal(update.testStatus, "expired");
  assert.equal(update.isActive, false);
  assert.equal(update.errorCode, "invalid_grant");
  assert.equal(update.lastErrorType, "unrecoverable_refresh_error");
  assert.equal(update.lastErrorSource, "oauth");
});

test("oauthTestConfig sends current Codex CLI originator, User-Agent, and chatgpt-account-id", async () => {
  assert.equal(OAUTH_TEST_CONFIG.codex.extraHeaders?.originator, "codex_cli_rs");
  assert.equal(OAUTH_TEST_CONFIG.codex.extraHeaders?.["User-Agent"], "codex_cli_rs/0.177.1");

  let capturedHeaders: Record<string, string> = {};
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    return new Response("{}", { status: 400 });
  }) as typeof fetch;

  const probe = await probeOAuthAccessToken({
    provider: "codex",
    accessToken: "at-probe",
    providerSpecificData: { workspaceId: "ws-probe-1" },
  });

  assert.deepEqual(probe, { valid: true, status: 400 });
  assert.equal(capturedHeaders["chatgpt-account-id"], "ws-probe-1");
  assert.equal(capturedHeaders.originator, "codex_cli_rs");
});

test("checkConnection probes inactive system-expired Codex connections and restores isActive, while skipping manually disabled or confirmed-dead accounts", async () => {
  resetDb();
  let probeCalls = 0;
  globalThis.fetch = (async () => {
    probeCalls += 1;
    return new Response(JSON.stringify({ error: { message: "bad body" } }), { status: 400 });
  }) as typeof fetch;

  const systemExpired = await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "System Expired",
    email: "sys-exp@example.com",
    accessToken: "valid-at",
    refreshToken: "rt-1",
    expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(),
    testStatus: "expired",
    lastError: "[401]: transient outage",
    lastErrorType: "oauth_token_invalidated",
    isActive: false,
  });

  const manuallyDisabled = await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "Manually Disabled",
    email: "manual@example.com",
    accessToken: "valid-at",
    refreshToken: "rt-2",
    expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(),
    testStatus: "active",
    isActive: false,
  });

  const confirmedDead = await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "Confirmed Dead",
    email: "dead@example.com",
    accessToken: "dead-at",
    refreshToken: "rt-3",
    expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(),
    testStatus: "expired",
    lastErrorType: "unrecoverable_refresh_error",
    errorCode: "refresh_token_invalidated",
    isActive: false,
  });

  await checkConnection(systemExpired);
  await checkConnection(manuallyDisabled);
  await checkConnection(confirmedDead);

  assert.equal(probeCalls, 1, "only the system-expired recoverable account should be probed");

  const updatedSystem = await providersDb.getProviderConnectionById(
    (systemExpired as { id: string }).id
  );
  const updatedManual = await providersDb.getProviderConnectionById(
    (manuallyDisabled as { id: string }).id
  );
  const updatedDead = await providersDb.getProviderConnectionById(
    (confirmedDead as { id: string }).id
  );

  assert.equal(updatedSystem?.testStatus, "active");
  assert.equal(updatedSystem?.isActive, true);
  assert.equal(updatedManual?.isActive, false);
  assert.equal(updatedDead?.isActive, false);
  assert.equal(updatedDead?.testStatus, "expired");
});

test("syncAllProviderLimits runs one serialized unauthorized_recovery refresh on Codex /wham/usage 401 and marks confirmed rejection expired", async () => {
  resetDb();
  const prevSpacing = process.env.PROVIDER_LIMITS_SYNC_SPACING_MS;
  process.env.PROVIDER_LIMITS_SYNC_SPACING_MS = "0";

  const recoveredConn = await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "Codex Recoverable",
    email: "recover@example.com",
    accessToken: "stale-at",
    refreshToken: "rt-recover",
    expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(),
    testStatus: "active",
    isActive: true,
    providerSpecificData: { workspaceId: "ws-recover" },
  });

  const deadConn = await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "Codex Dead",
    email: "dead-usage@example.com",
    accessToken: "dead-at",
    refreshToken: "rt-dead-usage",
    expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(),
    testStatus: "active",
    isActive: true,
    providerSpecificData: { workspaceId: "ws-dead" },
  });

  const refreshReasons: string[] = [];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const target = String(url);
    if (target.includes("/oauth/token")) {
      const body = JSON.parse(String(init?.body || "{}"));
      refreshReasons.push(body.refresh_reason);
      if (body.refresh_token === "rt-recover") {
        return new Response(
          JSON.stringify({
            access_token: "fresh-at-from-usage",
            refresh_token: "rt-recover-2",
            expires_in: 864000,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ error: { code: "refresh_token_invalidated" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    if (target.includes("/wham/usage")) {
      const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization;
      if (auth === "Bearer fresh-at-from-usage") {
        return new Response(
          JSON.stringify({
            plan_type: "plus",
            rate_limit: {
              limit_reached: false,
              primary_window: { used_percent: 10, reset_after_seconds: 1200 },
              secondary_window: { used_percent: 5, reset_after_seconds: 86400 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ error: { code: "token_revoked" } }), { status: 401 });
    }
    throw new Error(`unexpected fetch ${target}`);
  }) as typeof fetch;

  try {
    await syncAllProviderLimits({ source: "scheduled" });

    assert.deepEqual(refreshReasons, ["unauthorized_recovery", "unauthorized_recovery"]);

    const updatedRecovered = await providersDb.getProviderConnectionById(
      (recoveredConn as { id: string }).id
    );
    assert.equal(updatedRecovered?.accessToken, "fresh-at-from-usage");
    assert.equal(updatedRecovered?.refreshToken, "rt-recover-2");
    assert.equal(updatedRecovered?.testStatus, "active");
    assert.equal(updatedRecovered?.isActive, true);

    const updatedDead = await providersDb.getProviderConnectionById(
      (deadConn as { id: string }).id
    );
    assert.equal(updatedDead?.testStatus, "expired");
    assert.equal(updatedDead?.isActive, false);
    assert.equal(updatedDead?.lastErrorType, "unrecoverable_refresh_error");
    assert.equal(updatedDead?.errorCode, "refresh_token_invalidated");
  } finally {
    if (prevSpacing === undefined) delete process.env.PROVIDER_LIMITS_SYNC_SPACING_MS;
    else process.env.PROVIDER_LIMITS_SYNC_SPACING_MS = prevSpacing;
  }
});
