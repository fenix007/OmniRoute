import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-codex-t13a-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const providerLimitsDb = await import("../../src/lib/db/providerLimits.ts");
const codexFences = await import("../../src/lib/db/codexConnectionFences.ts");
const tokenRefreshMod = await import("../../open-sse/services/tokenRefresh.ts");
const credentialRefreshMod = await import("../../src/lib/usage/providerLimits/credentialRefresh.ts");
const providerLimitsMod = await import("../../src/lib/usage/providerLimits.ts");
const codexHealth = await import("../../open-sse/services/codexConnectionHealth.ts");
const codexLatency = await import("../../open-sse/services/codexAttemptLatency.ts");
const quotaDeadline = await import("../../src/sse/services/codexQuotaDeadlineRouting.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");
const resetCreditCache = await import("../../src/lib/usage/codexResetCreditCache.ts");
const routingStrategies = await import("../../src/shared/constants/routingStrategies.ts");
const comboConfig = await import("../../open-sse/services/comboConfig.ts");
const comboSchemas = await import("../../src/shared/validation/schemas/combo.ts");
const timeoutRunner = await import("../../open-sse/services/combo/targetTimeoutRunner.ts");
const sessionPromptCache = await import("../../open-sse/handlers/chatCore/sessionPromptCacheKey.ts");
const codexPromptCache = await import("../../open-sse/executors/codex/promptCacheKey.ts");
const sessionAffinity = await import("../../src/sse/services/sessionAffinityPin.ts");
const authMod = await import("../../src/sse/services/auth.ts");
const accountFallback = await import("../../open-sse/services/accountFallback.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function jwtWithExp(expSec: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: expSec })).toString("base64url");
  return `eyJhbGciOiJub25lIn0.${payload}.sig`;
}

// ── 1. unauthorized_recovery contract + dead-token cache + 238_codex_connection_fences ──

test("T1.3a: refreshCodexToken sends unauthorized_recovery JSON, parses JWT exp, and caches dead tokens", async () => {
  tokenRefreshMod._clearRejectedCodexRefreshTokens();
  const calls: Array<{ headers: Record<string, string>; body: string }> = [];
  const origFetch = globalThis.fetch;

  try {
    const expSec = Math.floor(Date.now() / 1000) + 7200;
    const nextJwt = jwtWithExp(expSec);
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls.push({
        headers: (init?.headers as Record<string, string>) || {},
        body: String(init?.body || ""),
      });
      return new Response(
        JSON.stringify({
          access_token: nextJwt,
          refresh_token: "rt-rotated-1",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const okResult = await tokenRefreshMod.refreshCodexToken("rt-live-1", null, null, {
      refreshReason: "unauthorized_recovery",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers["Content-Type"], "application/json");
    const sent = JSON.parse(calls[0].body);
    assert.equal(sent.refresh_reason, "unauthorized_recovery");
    assert.equal(sent.grant_type, "refresh_token");
    assert.equal(sent.refresh_token, "rt-live-1");
    assert.equal(sent.scope, undefined);
    assert.equal(okResult?.accessToken, nextJwt);
    assert.equal(okResult?.expiresAt, new Date(expSec * 1000).toISOString());

    // Dead refresh token is cached by SHA-256 fingerprint and never replayed.
    let deadFetchCount = 0;
    globalThis.fetch = (async () => {
      deadFetchCount += 1;
      return new Response(JSON.stringify({ error: { code: "refresh_token_invalidated" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const dead1 = await tokenRefreshMod.refreshCodexToken("rt-dead-unique-1", null, null, {
      refreshReason: "unauthorized_recovery",
    });
    const dead2 = await tokenRefreshMod.refreshCodexToken("rt-dead-unique-1", null, null, {
      refreshReason: "unauthorized_recovery",
    });
    assert.deepEqual(dead1, {
      error: "unrecoverable_refresh_error",
      code: "refresh_token_invalidated",
    });
    assert.deepEqual(dead2, dead1);
    assert.equal(deadFetchCount, 1, "rejected refresh_token must not be replayed");

    // Explicit import validation can opt out of negative cache.
    await tokenRefreshMod.refreshCodexToken("rt-dead-unique-1", null, null, {
      skipDeadTokenCache: true,
    });
    assert.equal(deadFetchCount, 2);
  } finally {
    globalThis.fetch = origFetch;
    tokenRefreshMod._clearRejectedCodexRefreshTokens();
  }
});

test("T1.3a: 238_codex_connection_fences preserves quota cache on token rotation, clears on owner change, and fences stale unauthorized_recovery", async () => {
  const conn = await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "codex-fence-test",
    email: "owner1@example.com",
    accessToken: "at-initial",
    refreshToken: "rt-initial",
    isActive: true,
    providerSpecificData: {
      workspaceId: "ws-owner-1",
      codexQuotaState: { usage5h: 10, limit5h: 100 },
    },
  });

  const fenceBefore = codexFences.readCodexConnectionFence(conn.id);
  assert.ok(fenceBefore, "238 trigger should populate codex_connection_fences on insert");
  providerLimitsDb.setProviderLimitsCache(conn.id, {
    quotas: { weekly: { remainingPercentage: 80 } },
    plan: "plus",
    message: null,
    fetchedAt: new Date().toISOString(),
  });

  // Token rotation updates credential_revision without changing owner_epoch or wiping cache.
  const rotated = await credentialRefreshMod.refreshAndUpdateCredentialsWithResolver(
    {
      id: conn.id,
      provider: "codex",
      accessToken: "at-initial",
      refreshToken: "rt-initial",
      providerSpecificData: conn.providerSpecificData as Record<string, unknown>,
    },
    async () =>
      ({
        needsRefresh: () => true,
        refreshCredentials: async (creds: Record<string, unknown>) => {
          assert.equal(creds.refreshReason, "unauthorized_recovery");
          return { accessToken: "at-rotated", refreshToken: "rt-rotated", expiresIn: 3600 };
        },
      }) as never,
    { allowRotatingRefresh: true, force: true }
  );
  assert.equal(rotated.refreshed, true);
  const fenceAfterRotate = codexFences.readCodexConnectionFence(conn.id);
  assert.equal(fenceAfterRotate?.ownerEpoch, fenceBefore.ownerEpoch);
  assert.equal(fenceAfterRotate?.credentialRevision, fenceBefore.credentialRevision + 1);
  assert.ok(
    providerLimitsDb.getProviderLimitsCache(conn.id),
    "providerLimitsCache must survive same-owner token rotation"
  );

  // Stale unauthorized_recovery captured before owner change must be rejected by expectedCodexFence.
  const staleSnapshot = {
    id: conn.id,
    provider: "codex",
    email: "owner1@example.com",
    authType: "oauth",
    accessToken: "at-rotated",
    refreshToken: "rt-rotated",
    providerSpecificData: { workspaceId: "ws-owner-1" },
  };
  await assert.rejects(
    async () => {
      await credentialRefreshMod.refreshAndUpdateCredentialsWithResolver(
        staleSnapshot,
        async () =>
          ({
            needsRefresh: () => true,
            refreshCredentials: async () => {
              // Concurrent owner replacement happens while refresh is in flight!
              await providersDb.updateProviderConnection(conn.id, {
                email: "owner2@example.com",
                providerSpecificData: { workspaceId: "ws-owner-2" },
              });
              return { accessToken: "at-stale-owner", refreshToken: "rt-stale-owner" };
            },
          }) as never,
        { allowRotatingRefresh: true, force: true }
      );
    },
    (err: unknown) => err instanceof codexFences.StaleCodexOperationError
  );

  const fenceAfterOwnerChange = codexFences.readCodexConnectionFence(conn.id);
  assert.notEqual(fenceAfterOwnerChange?.ownerEpoch, fenceBefore.ownerEpoch);
  assert.equal(
    providerLimitsDb.getProviderLimitsCache(conn.id),
    null,
    "238 owner_changed trigger must clear providerLimitsCache on owner switch"
  );
  const currentRow = await providersDb.getProviderConnectionById(conn.id);
  assert.equal(currentRow?.accessToken, "at-rotated", "stale refresh must not overwrite new owner");
});

// ── 2. quota-deadline routing + health steering + escalating overload quarantine + latency ──

test("T1.3a: quota-deadline strategy registered, steers away from overloaded/slow accounts, and escalates quarantine 2m->10m->30m", async () => {
  assert.ok(
    (routingStrategies.ACCOUNT_FALLBACK_STRATEGY_VALUES as readonly string[]).includes(
      "quota-deadline"
    )
  );
  codexHealth.resetCodexConnectionHealth();
  const now = Date.now();
  const connUrgent = "codex-urgent-1";
  const connRelaxed = "codex-relaxed-2";
  const connUnknown = "codex-unknown-3";

  quotaCache.setQuotaCache(connUrgent, "codex", {
    session: { remainingPercentage: 80, resetAt: new Date(now + 3600_000).toISOString() },
    weekly: { remainingPercentage: 90, resetAt: new Date(now + 12 * 3600_000).toISOString() },
  });
  quotaCache.setQuotaCache(connRelaxed, "codex", {
    session: { remainingPercentage: 80, resetAt: new Date(now + 3600_000).toISOString() },
    weekly: { remainingPercentage: 20, resetAt: new Date(now + 6 * 86_400_000).toISOString() },
  });
  resetCreditCache.setCachedCodexResetCredits(connUrgent, {
    availableCount: 1,
    credits: [{ expiresAt: new Date(now + 24 * 3600_000).toISOString() }],
  });

  const pool = [
    { id: connUrgent, priority: 1, lastUsedAt: new Date(now - 60_000).toISOString(), providerSpecificData: {} },
    { id: connRelaxed, priority: 2, lastUsedAt: new Date(now - 60_000).toISOString(), providerSpecificData: {} },
    { id: connUnknown, priority: 3, lastUsedAt: new Date(now - 60_000).toISOString(), providerSpecificData: {} },
  ];

  const pickedHealthy = quotaDeadline.selectCodexDeadlineConnection(pool, now);
  assert.equal(pickedHealthy?.connection.id, connUrgent);
  assert.ok((pickedHealthy?.score.weight ?? 0) > 2);

  // Escalating overload quarantine tiers: 2m -> 10m -> 30m
  const cd1 = codexHealth.recordCodexOverloadCooldownMs("codex", connUrgent, 502, "Our servers are currently overloaded", now);
  const cd2 = codexHealth.recordCodexOverloadCooldownMs("codex", connUrgent, 503, "server_is_overloaded", now + 1000);
  const cd3 = codexHealth.recordCodexOverloadCooldownMs("codex", connUrgent, 502, "at capacity", now + 2000);
  assert.equal(cd1, 2 * 60_000);
  assert.equal(cd2, 10 * 60_000);
  assert.equal(cd3, 30 * 60_000);

  // Quota poll must preserve an active overload quarantine cooldown.
  const preserved = await providerLimitsMod.maybeClearRecoveredQuotaState(
    {
      id: "codex-quarantine-preserve",
      provider: "codex",
      testStatus: "unavailable",
      rateLimitedUntil: new Date(Date.now() + 10 * 60_000).toISOString(),
      lastErrorType: "server_error",
      lastError: "Our servers are currently overloaded",
    },
    { quotas: { session: { remainingPercentage: 95 }, weekly: { remainingPercentage: 85 } } }
  );
  assert.equal(preserved.testStatus, "unavailable");
  assert.ok(preserved.rateLimitedUntil);

  // Multiple overloads reduce health factor sharply.
  assert.ok(codexHealth.codexConnectionHealthFactor(connUrgent, [connUrgent, connRelaxed], now + 3000) < 0.35);
});

test("T1.3a: CodexAttemptObserver measures lifecycle/useful/text/completed and feeds recordCodexTtft", async () => {
  codexHealth.resetCodexConnectionHealth();
  let t = 1_000;
  const snapshots: Array<ReturnType<codexLatency.CodexAttemptObserver["snapshot"]>> = [];
  const observer = new codexLatency.CodexAttemptObserver({
    connectionId: "codex-lat-1",
    transport: "http",
    now: () => t,
    sink: (sample) => snapshots.push(sample),
  });
  observer.setRequestClass(
    codexLatency.describeCodexRequestClass({
      model: "gpt-5.4",
      reasoning: { effort: "high" },
      input: "hello world",
    })
  );

  const chunks = [
    'data: {"type":"response.created"}\n\n',
    'data: {"type":"response.reasoning_summary_text.delta","delta":"..."}\n\n',
    'data: {"type":"response.output_text.delta","delta":"hi"}\n\n',
    'data: {"type":"response.completed"}\n\n',
  ];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      t = 1_200;
      controller.enqueue(encoder.encode(chunks[0]));
      t = 2_500;
      controller.enqueue(encoder.encode(chunks[1]));
      t = 3_100;
      controller.enqueue(encoder.encode(chunks[2]));
      t = 4_000;
      controller.enqueue(encoder.encode(chunks[3]));
      controller.close();
    },
  });

  const wrapped = codexLatency.observeCodexSseResponse(
    new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    observer
  );
  await wrapped.text();

  const finalSample = observer.snapshot();
  assert.equal(finalSample.outcome, "completed");
  assert.equal(finalSample.firstUsefulType, "response.reasoning_summary_text.delta");
  assert.equal(finalSample.requestClass?.model, "gpt-5.4");
  assert.equal(finalSample.requestClass?.effort, "high");
  assert.equal(finalSample.requestClass?.inputBucket, "<8k");
  assert.ok(snapshots.length >= 2);
  const formatted = codexLatency.formatCodexAttemptLatency(finalSample, "quota-deadline");
  assert.match(formatted, /transport=http/);
  assert.match(formatted, /model=gpt-5\.4/);
  assert.match(formatted, /effort=high/);
  assert.match(formatted, /outcome=completed/);
});

// ── 3. config.retryCodexAccountOnTimeout ──

test("T1.3a: retryCodexAccountOnTimeout retries one alternate Codex account on local timeout and honors schema/pins", async () => {
  assert.equal(comboConfig.resolveComboConfig(null, null).retryCodexAccountOnTimeout, false);
  const parsed = comboSchemas.comboRuntimeConfigSchema.parse({ retryCodexAccountOnTimeout: true });
  assert.equal(parsed.retryCodexAccountOnTimeout, true);

  const attempts: Array<{ excluded: string[] }> = [];
  const runner = timeoutRunner.buildTargetTimeoutRunner({
    comboTargetTimeoutMs: 40,
    retryCodexAccountOnTimeout: true,
    log: { info: () => {}, warn: () => {}, debug: () => {} },
    handleSingleModel: async (_body, _model, target) => {
      const excluded = target?.excludeConnectionIds ?? [];
      attempts.push({ excluded: [...excluded] });
      if (attempts.length === 1) {
        target?.onConnectionSelected?.("codex-conn-a");
        // Hang past the 40ms timeout until aborted.
        return await new Promise<Response>((resolve) => {
          target?.modelAbortSignal?.addEventListener("abort", () => {
            resolve(new Response("aborted", { status: 599 }));
          });
        });
      }
      target?.onConnectionSelected?.("codex-conn-b");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const res = await runner({}, "codex/gpt-5.4");
  assert.equal(res.status, 200);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0].excluded, []);
  assert.deepEqual(attempts[1].excluded, ["codex-conn-a"]);

  // Pinned connectionId must NOT rotate to an alternate account on timeout.
  let pinnedCalls = 0;
  const pinnedRunner = timeoutRunner.buildTargetTimeoutRunner({
    comboTargetTimeoutMs: 30,
    retryCodexAccountOnTimeout: true,
    log: { info: () => {}, warn: () => {}, debug: () => {} },
    handleSingleModel: async (_body, _model, target) => {
      pinnedCalls += 1;
      target?.onConnectionSelected?.("codex-pinned-1");
      return await new Promise<Response>((resolve) => {
        target?.modelAbortSignal?.addEventListener("abort", () =>
          resolve(new Response("aborted", { status: 599 }))
        );
      });
    },
  });
  const pinnedRes = await pinnedRunner({}, "codex/gpt-5.4", {
    modelStr: "codex/gpt-5.4",
    provider: "codex",
    connectionId: "codex-pinned-1",
  } as never);
  assert.equal(pinnedRes.status, 504);
  assert.equal(pinnedCalls, 1);
});

// ── 4. Claude Code session-id prompt-cache keying (ai-router2-734i) ──

test("T1.3a (ai-router2-734i): Claude Code X-Claude-Code-Session-Id, JSON metadata.user_id, and legacy metadata.user_id resolve consistently", () => {
  const sessionUuid = "11111111-2222-4333-8444-555555555555";
  const legacyUserId = `user_deadbeef1234_account_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee_session_${sessionUuid}`;
  const jsonUserId = JSON.stringify({ account_uuid: "acct-1", session_id: sessionUuid });

  // 1. sessionPromptCacheKey
  assert.equal(
    sessionPromptCache.originalCacheSession(
      { "X-Claude-Code-Session-Id": sessionUuid },
      {}
    ),
    sessionUuid
  );
  assert.equal(
    sessionPromptCache.originalCacheSession({}, { metadata: { user_id: jsonUserId } }),
    sessionUuid
  );
  assert.equal(
    sessionPromptCache.originalCacheSession({}, { metadata: { user_id: legacyUserId } }),
    sessionUuid
  );
  assert.equal(
    sessionPromptCache.originalCacheSession({}, { metadata: { user_id: "user_opaque_no_session" } }),
    null
  );

  // Synthesized prompt_cache_key matches identically across header, JSON user_id, and legacy user_id.
  const kHeader = sessionPromptCache.applySessionPromptCacheKey(
    {},
    {
      rawBody: {},
      headers: { "x-claude-code-session-id": sessionUuid },
      principalId: "key-1",
      provider: "codex",
      connectionId: "conn-1",
      model: "gpt-5.4",
    }
  ).prompt_cache_key;
  const kLegacy = sessionPromptCache.applySessionPromptCacheKey(
    {},
    {
      rawBody: { metadata: { user_id: legacyUserId } },
      headers: {},
      principalId: "key-1",
      provider: "codex",
      connectionId: "conn-1",
      model: "gpt-5.4",
    }
  ).prompt_cache_key;
  assert.ok(typeof kHeader === "string" && kHeader.startsWith("omni-session-"));
  assert.equal(kLegacy, kHeader);

  // 2. codex/promptCacheKey
  assert.equal(
    codexPromptCache.extractClaudeMetadataSessionId({ metadata: { user_id: jsonUserId } }),
    sessionUuid
  );
  assert.equal(
    codexPromptCache.extractClaudeMetadataSessionId({ metadata: { user_id: legacyUserId } }),
    sessionUuid
  );
  assert.equal(
    codexPromptCache.extractClaudeMetadataSessionId({ metadata: { user_id: "user_opaque_123" } }),
    null
  );

  // 3. sessionAffinityPin
  assert.equal(
    sessionAffinity.extractSessionAffinityKey({ metadata: { user_id: legacyUserId } }),
    `claude-session:${sessionUuid}`
  );
  assert.equal(
    sessionAffinity.extractSessionAffinityKey({ metadata: { user_id: jsonUserId } }),
    `claude-session:${sessionUuid}`
  );
});

// ── 5. Non-locking handling of /responses/compact 404 (ai-router2-u7kl) ──

test("T1.3a (ai-router2-u7kl): Codex 404 on /v1/responses/compact never cools down connection or locks model", async () => {
  const conn = await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "codex-compact-404",
    email: "compact404@example.com",
    accessToken: "at-compact",
    refreshToken: "rt-compact",
    isActive: true,
    testStatus: "active",
  });

  const decision = await authMod.markAccountUnavailable(
    conn.id,
    404,
    '{"detail":"Not Found"}',
    "codex",
    "gpt-5.4",
    null,
    { endpointPath: "/v1/responses/compact" }
  );

  assert.deepEqual(decision, { shouldFallback: false, cooldownMs: 0 });
  assert.equal(
    accountFallback.isModelLocked("codex", conn.id, "gpt-5.4"),
    false,
    "/responses/compact 404 must not lock the model"
  );
  const after = await providersDb.getProviderConnectionById(conn.id);
  assert.equal(after?.testStatus, "active");
  assert.equal(after?.rateLimitedUntil ?? null, null);
});
