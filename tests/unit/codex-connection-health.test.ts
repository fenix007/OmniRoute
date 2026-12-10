import test from "node:test";
import assert from "node:assert/strict";

const health = await import("../../open-sse/services/codexConnectionHealth.ts");
const routing = await import("../../src/sse/services/codexQuotaDeadlineRouting.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");

const NOW = Date.parse("2026-10-19T12:00:00Z");
const MIN = 60_000;

test.beforeEach(() => {
  health.resetCodexConnectionHealth();
  quotaCache.__clearForTests();
});

test("a connection without events is fully healthy", () => {
  assert.equal(health.codexConnectionHealthFactor("a", ["a", "b"], NOW), 1);
});

test("recent overloads demote a connection and the penalty decays over the 90m window", () => {
  health.recordCodexOverload("a", NOW - MIN);
  health.recordCodexOverload("a", NOW - MIN);
  const fresh = health.codexConnectionHealthFactor("a", ["a", "b"], NOW);
  const later = health.codexConnectionHealthFactor("a", ["a", "b"], NOW + 30 * MIN);
  const expired = health.codexConnectionHealthFactor("a", ["a", "b"], NOW + 95 * MIN);

  assert.ok(fresh < 0.5, `fresh=${fresh}`);
  assert.ok(later > fresh && later < 1, `later=${later}`);
  assert.equal(expired, 1, "events outside the 90m overload window no longer count");
});

test("escalating overload cooldown steps 2m -> 10m -> 30m and stays capped across 30m probes", () => {
  const c1 = health.recordCodexOverloadCooldownMs(
    "codex",
    "acc-1",
    502,
    "Our servers are currently overloaded. Please try again later.",
    NOW
  );
  const c2 = health.recordCodexOverloadCooldownMs(
    "codex",
    "acc-1",
    502,
    "Our servers are currently overloaded. Please try again later.",
    NOW + 3 * MIN
  );
  const c3 = health.recordCodexOverloadCooldownMs(
    "codex",
    "acc-1",
    503,
    "server_is_overloaded",
    NOW + 14 * MIN
  );
  const c4 = health.recordCodexOverloadCooldownMs(
    "codex",
    "acc-1",
    502,
    "Our servers are currently overloaded.",
    NOW + 45 * MIN
  );
  assert.equal(c1, 2 * MIN);
  assert.equal(c2, 10 * MIN);
  assert.equal(c3, 30 * MIN);
  assert.equal(c4, 30 * MIN);

  // Non-codex or non-overload errors return 0 (do not quarantine).
  assert.equal(
    health.recordCodexOverloadCooldownMs("openai", "acc-2", 502, "Our servers are overloaded", NOW),
    0
  );
  assert.equal(
    health.recordCodexOverloadCooldownMs("codex", "acc-2", 502, "upstream connect error", NOW),
    0
  );
});

test("repeated excess slow starts demote a connection relative to peers while single slow starts do not", () => {
  health.recordCodexSlowStart("slow", NOW - MIN);
  health.recordCodexSlowStart("slow", NOW - 2 * MIN);
  assert.equal(health.codexConnectionHealthFactor("slow", ["slow", "fast"], NOW), 1);

  health.recordCodexSlowStart("slow", NOW - 3 * MIN);
  const demoted3 = health.codexConnectionHealthFactor("slow", ["slow", "fast"], NOW);
  assert.ok(demoted3 < 1 && demoted3 > 0.5, `demoted3=${demoted3}`);

  health.recordCodexSlowStart("slow", NOW - 4 * MIN);
  health.recordCodexSlowStart("slow", NOW - 5 * MIN);
  const demoted5 = health.codexConnectionHealthFactor("slow", ["slow", "fast"], NOW);
  assert.ok(demoted5 < demoted3, `demoted5=${demoted5} should be < demoted3=${demoted3}`);

  // If peers have the same slow starts (global slowdown), nobody is demoted.
  for (let i = 1; i <= 5; i++) health.recordCodexSlowStart("fast", NOW - i * MIN);
  assert.equal(health.codexConnectionHealthFactor("slow", ["slow", "fast"], NOW), 1);
});

test("deep overload pressure can demote down to MIN_FACTOR (0.02)", () => {
  for (let i = 0; i < 60; i++) health.recordCodexOverload("bad", NOW - 1000);
  const factor = health.codexConnectionHealthFactor("bad", ["bad", "good"], NOW);
  assert.equal(factor, 0.02);
});

test("TTFT is judged against peers, not in absolute terms", () => {
  for (let i = 0; i < 5; i++) {
    health.recordCodexTtft("slow", 8000, NOW - i * 1000);
    health.recordCodexTtft("fast", 3500, NOW - i * 1000);
  }
  const slow = health.codexConnectionHealthFactor("slow", ["slow", "fast"], NOW);
  assert.ok(Math.abs(slow - 3500 / 8000) < 1e-9, `slow=${slow}`);
  assert.equal(health.codexConnectionHealthFactor("fast", ["slow", "fast"], NOW), 1);

  // A uniformly slow pool demotes nobody.
  for (let i = 0; i < 5; i++) health.recordCodexTtft("other", 8000, NOW - i * 1000);
  assert.equal(health.codexConnectionHealthFactor("slow", ["slow", "other"], NOW), 1);
});

test("too few TTFT samples are not trusted", () => {
  for (let i = 0; i < 4; i++) health.recordCodexTtft("slow", 9000, NOW - i * 1000);
  for (let i = 0; i < 5; i++) health.recordCodexTtft("fast", 3000, NOW - i * 1000);
  assert.equal(health.codexConnectionHealthFactor("slow", ["slow", "fast"], NOW), 1);
});

test("only overload responses count as overload failures", () => {
  assert.ok(
    health.isCodexOverloadFailure(
      502,
      "Our servers are currently overloaded. Please try again later"
    )
  );
  assert.ok(health.isCodexOverloadFailure(503, "server_is_overloaded"));
  assert.ok(!health.isCodexOverloadFailure(429, "Our servers are currently overloaded"));
  assert.ok(!health.isCodexOverloadFailure(502, "upstream connect error"));
  assert.ok(!health.isCodexOverloadFailure(401, "unauthorized"));
});

function connection(id: string) {
  return {
    id,
    priority: 1,
    lastUsedAt: new Date(NOW - 10 * MIN).toISOString(),
    providerSpecificData: {},
  };
}

test("quota-deadline sends a new session to the healthy account when quota is equal", () => {
  for (const id of ["throttled", "healthy"]) {
    quotaCache.setQuotaCache(id, "codex", {
      session: { remainingPercentage: 60, resetAt: "2026-10-19T17:00:00Z" },
      weekly: { remainingPercentage: 80, resetAt: "2026-10-23T12:00:00Z" },
    });
  }
  health.recordCodexOverload("throttled", NOW - MIN);

  const picked = routing.selectCodexDeadlineConnection(
    [connection("throttled"), connection("healthy")],
    NOW
  );
  assert.equal(picked?.connection.id, "healthy");
  assert.equal(picked?.score.healthFactor, 1);
});

test("a demoted account still wins when its quota is far more urgent", () => {
  quotaCache.setQuotaCache("urgent", "codex", {
    session: { remainingPercentage: 60, resetAt: "2026-10-19T17:00:00Z" },
    weekly: { remainingPercentage: 95, resetAt: "2026-10-19T18:00:00Z" },
  });
  quotaCache.setQuotaCache("relaxed", "codex", {
    session: { remainingPercentage: 60, resetAt: "2026-10-19T17:00:00Z" },
    weekly: { remainingPercentage: 10, resetAt: "2026-10-26T12:00:00Z" },
  });

  const picked = routing.selectCodexDeadlineConnection(
    [connection("urgent"), connection("relaxed")],
    NOW,
    (id) => (id === "urgent" ? 0.5 : 1)
  );
  assert.equal(picked?.connection.id, "urgent");
});
