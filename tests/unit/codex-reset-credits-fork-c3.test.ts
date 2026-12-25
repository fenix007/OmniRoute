import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-c3-reset-credits-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "test-c3-api-key-secret";
process.env.JWT_SECRET = "test-c3-jwt-signing-secret-32chars!!";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const resetCredits = await import("../../src/lib/usage/codexResetCredits.ts");
const listRoute = await import("../../src/app/api/usage/[connectionId]/codex-reset-credits/route.ts");
const consumeRoute = await import("../../src/app/api/usage/codex-reset-credit/route.ts");

const originalFetch = globalThis.fetch;

async function resetStorage() {
  resetCredits.__resetCodexResetCreditListStateForTests();
  resetCredits.__resetCodexResetCreditFailureBackoffsForTests();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

async function authHeaders() {
  const token = await new SignJWT({ authenticated: true })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setJti(randomUUID())
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(process.env.JWT_SECRET!));
  return { cookie: `auth_token=${token}`, "content-type": "application/json" };
}

async function createCodexConnection() {
  return providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: `Codex C3 ${Date.now()}`,
    email: `c3-${Date.now()}@example.test`,
    accessToken: "codex-c3-access-token",
    refreshToken: "codex-c3-refresh-token",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    providerSpecificData: { workspaceId: "ws-c3" },
  });
}

test.beforeEach(async () => {
  globalThis.fetch = originalFetch;
  await resetStorage();
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("C3 GET /api/usage/[connectionId]/codex-reset-credits shim returns credits and caches them", async () => {
  const conn = await createCodexConnection();
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();

  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        available_count: 1,
        credits: [{ credit_id: "cred-1", expires_at: expiresAt, status: "available" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    )) as typeof fetch;

  const response = await listRoute.GET(
    new Request(`http://localhost/api/usage/${conn.id}/codex-reset-credits`, {
      headers: await authHeaders(),
    }),
    { params: Promise.resolve({ connectionId: conn.id }) }
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.availableCount, 1);
  assert.equal(body.credits[0].expiresAt, expiresAt);
  assert.equal(resetCredits.getCachedCodexResetCredits(conn.id)?.availableCount, 1);
});

test("C3 GET shim backs off after upstream 429 without re-calling upstream", async () => {
  const conn = await createCodexConnection();
  let fetchCalls = 0;

  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "60" },
    });
  }) as typeof fetch;

  const headers = await authHeaders();
  const first = await listRoute.GET(
    new Request(`http://localhost/api/usage/${conn.id}/codex-reset-credits`, { headers }),
    { params: Promise.resolve({ connectionId: conn.id }) }
  );
  assert.equal(first.status, 429);
  assert.equal(fetchCalls, 1);

  const second = await listRoute.GET(
    new Request(`http://localhost/api/usage/${conn.id}/codex-reset-credits`, { headers }),
    { params: Promise.resolve({ connectionId: conn.id }) }
  );
  assert.equal(second.status, 429);
  const body = await second.json();
  assert.equal(body.code, "codex_reset_credit_backoff");
  assert.equal(fetchCalls, 1, "backoff must suppress repeated upstream fetches");
});

test("C3 POST /api/usage/codex-reset-credit fences on expectedCreditExpiresAt and returns 409 credit_changed", async () => {
  const conn = await createCodexConnection();
  const actualExpiry = new Date(Date.now() + 86_400_000).toISOString();
  const staleExpiry = new Date(Date.now() + 43_200_000).toISOString();
  let consumeCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/consume")) {
      consumeCalls += 1;
      return new Response(JSON.stringify({ outcome: "reset" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("rate-limit-reset-credits")) {
      return new Response(
        JSON.stringify({
          available_count: 1,
          credits: [{ credit_id: "cred-99", expires_at: actualExpiry, status: "available" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ rate_limit: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const headers = await authHeaders();
  const mismatch = await consumeRoute.POST(
    new Request("http://localhost/api/usage/codex-reset-credit", {
      method: "POST",
      headers,
      body: JSON.stringify({
        connectionId: conn.id,
        idempotencyKey: "idem-mismatch-1",
        expectedCreditExpiresAt: staleExpiry,
      }),
    })
  );
  assert.equal(mismatch.status, 409);
  assert.equal((await mismatch.json()).code, "credit_changed");
  assert.equal(consumeCalls, 0, "mismatched expectedCreditExpiresAt must never call /consume");

  const matched = await consumeRoute.POST(
    new Request("http://localhost/api/usage/codex-reset-credit", {
      method: "POST",
      headers,
      body: JSON.stringify({
        connectionId: conn.id,
        idempotencyKey: "idem-match-1",
        expectedCreditExpiresAt: actualExpiry,
      }),
    })
  );
  assert.equal(matched.status, 200);
  assert.equal((await matched.json()).outcome, "reset");
  assert.equal(consumeCalls, 1);
});
