import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";

process.env.JWT_SECRET = "dashboard-ingress-synthetic-signing-secret";
const { GET, HEAD } = await import("../../src/app/api/auth/dashboard-access/route.ts");
const { classifyRoute } = await import("../../src/server/authz/classify.ts");

function makeRequest(headers: HeadersInit = {}) {
  return new Request("https://router.example/api/auth/dashboard-access", { headers });
}

async function makeCookie(secret = process.env.JWT_SECRET!, expired = false) {
  const token = await new SignJWT({ authenticated: true })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setJti(randomUUID())
    .setExpirationTime(expired ? "-1h" : "1h")
    .sign(new TextEncoder().encode(secret));
  return `auth_token=${token}`;
}

test("dashboard ingress accepts a verified session for GET and HEAD without caching", async () => {
  for (const handler of [GET, HEAD]) {
    const response = await handler(makeRequest({ cookie: await makeCookie() }));
    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("vary"), "Cookie");
  }
});

test("dashboard ingress rejects absent, forged and expired sessions", async () => {
  for (const headers of [
    {},
    { cookie: "auth_token=forged" },
    { cookie: await makeCookie("a-different-synthetic-signing-secret") },
    { cookie: await makeCookie(process.env.JWT_SECRET!, true) },
    { authorization: "Bearer synthetic-client-key", "x-omniroute-auth-kind": "dashboard_session" },
  ]) {
    assert.equal((await GET(makeRequest(headers))).status, 401);
  }
});

test("even a configured master API key cannot replace the dashboard session", async () => {
  const previous = process.env.OMNIROUTE_API_KEY;
  process.env.OMNIROUTE_API_KEY = "synthetic-dashboard-ingress-master-key";
  try {
    const response = await GET(
      makeRequest({ authorization: `Bearer ${process.env.OMNIROUTE_API_KEY}` })
    );
    assert.equal(response.status, 401);
  } finally {
    if (previous === undefined) delete process.env.OMNIROUTE_API_KEY;
    else process.env.OMNIROUTE_API_KEY = previous;
  }
});

test("dashboard-access classification is exact read-only PUBLIC without widening siblings", () => {
  assert.equal(classifyRoute("/api/auth/dashboard-access", "GET").routeClass, "PUBLIC");
  assert.equal(classifyRoute("/api/auth/dashboard-access", "HEAD").routeClass, "PUBLIC");
  assert.equal(classifyRoute("/api/auth/dashboard-access", "POST").routeClass, "MANAGEMENT");
  assert.equal(classifyRoute("/api/auth/dashboard-access-extra", "GET").routeClass, "MANAGEMENT");
});
