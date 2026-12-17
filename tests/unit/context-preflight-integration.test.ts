import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getEncoding } from "js-tiktoken";
import type { CompressionConfig } from "../../open-sse/services/compression/types.ts";
import type {
  ResolvedComboTarget,
  ResolvedComboUnit,
} from "../../open-sse/services/combo/types.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-preflight-int-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const {
  buildContextLengthExceededResponse,
  getContextPreflightMetrics,
  isContextLengthExceededResponse,
  LOCAL_CONTEXT_OVERFLOW_ERROR_CODE,
  LOCAL_ERROR_HEADER,
  measureLowerBoundTokens,
  resetContextPreflightStateForTests,
} = await import("../../open-sse/services/contextPreflight.ts");
const { filterComboTargetsByContextPreflight, resolveGuaranteedCompressionForTarget } =
  await import("../../open-sse/services/combo/comboPreflight.ts");
const { executeRuntimeUnitCombo } = await import("../../open-sse/services/combo/runtimeUnits.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");
const { isProviderInCooldown, clearCooldownState, recordProviderCooldown } =
  await import("../../open-sse/services/providerCooldownTracker.ts");
const { getCircuitBreaker, resetAllCircuitBreakers } =
  await import("../../src/shared/utils/circuitBreaker.ts");
const { removeModelContextOverride, setModelContextOverride } =
  await import("../../src/lib/db/modelContextOverrides.ts");
const { recordSessionModelUsage } = await import("../../src/lib/db/contextHandoffs.ts");

test.after(() => {
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const noopLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function makeExactTokenString(
  encodingName: "o200k_base" | "cl100k_base",
  tokenCount: number
): string {
  const unit = " a";
  assert.equal(getEncoding(encodingName).encode(unit, [], []).length, 1);
  return unit.repeat(tokenCount);
}

function makeTarget(modelStr: string, provider: string, stepId: string): ResolvedComboTarget {
  return {
    kind: "model",
    stepId,
    executionKey: `${stepId}:${modelStr}`,
    modelStr,
    provider,
    providerId: null,
    connectionId: null,
    weight: 1,
    label: null,
  };
}

function makeEnabledCompressionConfig(
  overrides: Partial<CompressionConfig> = {}
): CompressionConfig {
  return {
    enabled: true,
    defaultMode: "lite",
    autoTriggerTokens: 0,
    cacheMinutes: 5,
    preserveSystemPrompt: true,
    comboOverrides: {},
    ...overrides,
  };
}

test.beforeEach(() => {
  resetContextPreflightStateForTests();
  clearCooldownState();
  resetAllCircuitBreakers();
});

test("handleComboChat (priority) skips undersized target pre-clone, rejects zero-target in OpenAI & Claude formats, and preserves calibrated fallback", async () => {
  // Use small operator overrides so tests execute in milliseconds with real o200k_base tokens!
  setModelContextOverride("codex", "gpt-6-luna", 1000);
  setModelContextOverride("opencode-go", "gpt-6-luna", 2000);
  setModelContextOverride("opencode-go", "minimax-m3", 1000);

  try {
    // 1. Prompt = 1500 tokens: skips codex/gpt-6-luna (1000) pre-clone, routes straight to opencode-go/gpt-6-luna (2000)
    const body1500 = {
      messages: [{ role: "user", content: makeExactTokenString("o200k_base", 1499) }],
    };
    const calledModels: string[] = [];
    const res1 = await handleComboChat({
      body: body1500,
      combo: {
        name: "test-priority",
        strategy: "priority",
        models: ["codex/gpt-6-luna", "opencode-go/gpt-6-luna"],
      },
      handleSingleModel: async (_b, modelStr) => {
        calledModels.push(modelStr);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      log: noopLog,
      endpointPath: "/v1/chat/completions",
    });
    assert.equal(res1.status, 200);
    assert.deepEqual(calledModels, ["opencode-go/gpt-6-luna"]);

    // 2. Prompt = 2500 tokens: ALL native_bpe targets exceed limit -> 0 handleSingleModel calls, format-aware 400!
    const body2500 = {
      messages: [{ role: "user", content: makeExactTokenString("o200k_base", 2499) }],
    };
    let dispatchedZero = 0;
    const resOpenAi = await handleComboChat({
      body: body2500,
      combo: {
        name: "test-zero-openai",
        strategy: "priority",
        models: ["codex/gpt-6-luna", "opencode-go/gpt-6-luna"],
      },
      handleSingleModel: async () => {
        dispatchedZero += 1;
        return new Response("unexpected", { status: 200 });
      },
      log: noopLog,
      endpointPath: "/v1/chat/completions",
    });
    assert.equal(dispatchedZero, 0);
    assert.equal(resOpenAi.status, 400);
    assert.equal(isContextLengthExceededResponse(resOpenAi), true);
    const jsonOpenAi = (await resOpenAi.json()) as {
      error: { code: string };
      diagnostics: { attempted: number };
    };
    assert.equal(jsonOpenAi.error.code, "context_length_exceeded");
    assert.equal(jsonOpenAi.diagnostics.attempted, 0);

    // Same zero-target on /v1/messages returns clean Anthropic error format!
    const resClaude = await handleComboChat({
      body: body2500,
      combo: {
        name: "test-zero-claude",
        strategy: "priority",
        models: ["codex/gpt-6-luna"],
      },
      handleSingleModel: async () => {
        dispatchedZero += 1;
        return new Response("unexpected", { status: 200 });
      },
      log: noopLog,
      endpointPath: "/v1/messages",
    });
    assert.equal(dispatchedZero, 0);
    assert.equal(resClaude.status, 400);
    assert.equal(resClaude.headers.get(LOCAL_ERROR_HEADER), LOCAL_CONTEXT_OVERFLOW_ERROR_CODE);
    const jsonClaude = (await resClaude.json()) as {
      type: string;
      error: { type: string; message: string };
    };
    assert.equal(jsonClaude.type, "error");
    assert.equal(jsonClaude.error.type, "invalid_request_error");
    assert.match(jsonClaude.error.message, /prompt is too long/i);

    // 3. Mixed native_bpe + calibrated_best_effort (prod chat-combo shape):
    //    native_bpe targets dropped, calibrated minimax-m3 kept at tail as fail-open (never terminal local 400!)
    const mixedCalls: string[] = [];
    const resMixed = await handleComboChat({
      body: body2500,
      combo: {
        name: "test-chat-combo",
        strategy: "priority",
        models: ["codex/gpt-6-luna", "opencode-go/minimax-m3", "opencode-go/gpt-6-luna"],
      },
      handleSingleModel: async (_b, modelStr) => {
        mixedCalls.push(modelStr);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      log: noopLog,
      endpointPath: "/v1/chat/completions",
    });
    assert.equal(resMixed.status, 200);
    assert.deepEqual(mixedCalls, ["opencode-go/minimax-m3"]);

    // 4. Calibrated target deprioritized behind fitting native_bpe target, still available on fallback!
    setModelContextOverride("openai", "gpt-6-luna", 2000);
    const deprioCalls: string[] = [];
    const resDeprio = await handleComboChat({
      body: { messages: [{ role: "user", content: makeExactTokenString("o200k_base", 1900) }] },
      combo: {
        name: "test-deprio",
        strategy: "priority",
        models: ["opencode-go/minimax-m3", "openai/gpt-6-luna"],
        config: { maxRetries: 0 },
      },
      handleSingleModel: async (_b, modelStr) => {
        deprioCalls.push(modelStr);
        if (modelStr === "openai/gpt-6-luna") {
          return new Response(JSON.stringify({ error: { message: "upstream 503" } }), {
            status: 503,
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      log: noopLog,
      endpointPath: "/v1/chat/completions",
    });
    removeModelContextOverride("openai", "gpt-6-luna");
    assert.equal(resDeprio.status, 200);
    assert.deepEqual(deprioCalls, ["openai/gpt-6-luna", "opencode-go/minimax-m3"]);
  } finally {
    removeModelContextOverride("codex", "gpt-6-luna");
    removeModelContextOverride("opencode-go", "gpt-6-luna");
    removeModelContextOverride("opencode-go", "minimax-m3");
  }
});

test("handleComboChat drops oversized pinned context-cache model and falls through to larger sibling", async () => {
  setModelContextOverride("codex", "gpt-6-luna", 1000);
  setModelContextOverride("opencode-go", "gpt-6-luna", 2000);
  const sessionId = `pin-drop-${Date.now()}`;
  try {
    recordSessionModelUsage(sessionId, "pin-combo", "codex/gpt-6-luna", "codex");
    const calls: string[] = [];
    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: makeExactTokenString("o200k_base", 1500) }] },
      combo: {
        name: "pin-combo",
        strategy: "priority",
        context_cache_protection: true,
        models: ["codex/gpt-6-luna", "opencode-go/gpt-6-luna"],
      },
      relayOptions: { sessionId },
      handleSingleModel: async (_b, modelStr) => {
        calls.push(modelStr);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      log: noopLog,
      endpointPath: "/v1/chat/completions",
    });
    assert.equal(res.status, 200);
    assert.deepEqual(calls, ["opencode-go/gpt-6-luna"]);
  } finally {
    removeModelContextOverride("codex", "gpt-6-luna");
    removeModelContextOverride("opencode-go", "gpt-6-luna");
  }
});

test("handleRoundRobinCombo & executeRuntimeUnitCombo enforce pre-clone preflight and abort -> 499", async () => {
  setModelContextOverride("codex", "gpt-6-luna", 1000);
  setModelContextOverride("opencode-go", "gpt-6-luna", 2000);

  try {
    // Round-robin zero-target rejection (0 handleSingleModel calls!)
    let rrCalls = 0;
    const rrZero = await handleComboChat({
      body: { messages: [{ role: "user", content: makeExactTokenString("o200k_base", 2500) }] },
      combo: {
        name: "rr-zero-test",
        strategy: "round-robin",
        models: ["codex/gpt-6-luna", "opencode-go/gpt-6-luna"],
      },
      handleSingleModel: async () => {
        rrCalls += 1;
        return new Response("nope", { status: 200 });
      },
      log: noopLog,
      endpointPath: "/v1/responses",
    });
    assert.equal(rrCalls, 0);
    assert.equal(rrZero.status, 400);
    assert.equal(isContextLengthExceededResponse(rrZero), true);

    // AbortSignal already aborted -> 499 (never 400!)
    const ac = new AbortController();
    ac.abort();
    const rrAborted = await handleComboChat({
      body: { messages: [{ role: "user", content: makeExactTokenString("o200k_base", 2500) }] },
      combo: {
        name: "rr-abort-test",
        strategy: "round-robin",
        models: ["codex/gpt-6-luna"],
      },
      handleSingleModel: async () => new Response("nope", { status: 200 }),
      signal: ac.signal,
      log: noopLog,
      endpointPath: "/v1/chat/completions",
    });
    assert.equal(rrAborted.status, 499);
    assert.equal(isContextLengthExceededResponse(rrAborted), false);

    // executeRuntimeUnitCombo (nested combo execute mode): pre-filters model units & preserves 400
    const units: ResolvedComboUnit[] = [makeTarget("codex/gpt-6-luna", "codex", "s1")];
    let nestedCalls = 0;
    const nestedRes = await executeRuntimeUnitCombo({
      body: { messages: [{ role: "user", content: makeExactTokenString("o200k_base", 1500) }] },
      combo: { name: "nested-root", strategy: "priority", models: ["codex/gpt-6-luna"] },
      strategy: "priority",
      units,
      handleSingleModel: async () => {
        nestedCalls += 1;
        return new Response("nope", { status: 200 });
      },
      log: noopLog,
      config: { maxRetries: 0 },
      allCombos: [],
      nesting: {
        depth: 0,
        maxDepth: 3,
        visitedComboNames: ["nested-root"],
        rootComboName: "nested-root",
        attemptBudget: { count: 0, limit: 10 },
      },
      baseOptions: {
        body: {},
        combo: { name: "nested-root", models: [] },
        handleSingleModel: async () => new Response("nope", { status: 200 }),
        log: noopLog,
        endpointPath: "/v1/messages",
      },
      runCombo: handleComboChat,
    });
    assert.equal(nestedCalls, 0);
    assert.equal(nestedRes.response.status, 400);
    assert.equal(isContextLengthExceededResponse(nestedRes.response), true);
  } finally {
    removeModelContextOverride("codex", "gpt-6-luna");
    removeModelContextOverride("opencode-go", "gpt-6-luna");
  }
});

test("compression matrix (130%/180%/200%/201%), header/combo override off, and target-0 removal index shift", async () => {
  setModelContextOverride("codex", "gpt-6-luna", 1000);
  setModelContextOverride("opencode-go", "gpt-6-luna", 1000);

  try {
    const enabledDeps = { getCompressionSettings: () => makeEnabledCompressionConfig() };
    const disabledDeps = {
      getCompressionSettings: () => makeEnabledCompressionConfig({ enabled: false }),
    };

    const target = makeTarget("codex/gpt-6-luna", "codex", "s1");

    // Helper for ratio of 1000-token limit (minus 1 for role "user")
    const makeRatioBody = (pct: number) => ({
      messages: [
        { role: "user", content: makeExactTokenString("o200k_base", Math.round(1000 * pct) - 1) },
      ],
    });

    // 1. Compression OFF -> 130%, 180%, 200% rejected pre-clone
    for (const pct of [1.3, 1.8, 2.0]) {
      const r = await filterComboTargetsByContextPreflight({
        targets: [target],
        body: makeRatioBody(pct),
        compressionDeps: disabledDeps,
      });
      assert.equal(r.kind, "rejected", `expected reject at ${pct * 100}% with compression OFF`);
    }

    // 2. x-omniroute-compression: off header -> 130% rejected even when global enabled=true
    const hdrOff = await filterComboTargetsByContextPreflight({
      targets: [target],
      body: makeRatioBody(1.3),
      requestHeaders: { "x-omniroute-compression": "off" },
      compressionDeps: enabledDeps,
    });
    assert.equal(hdrOff.kind, "rejected");

    // 3. combo compressionMode: "off" -> 130% rejected even when global enabled=true
    const comboOff = await filterComboTargetsByContextPreflight({
      targets: [target],
      body: makeRatioBody(1.3),
      combo: { name: "c-off", models: [], config: { compressionMode: "off" } },
      compressionDeps: enabledDeps,
    });
    assert.equal(comboOff.kind, "rejected");

    // 4. Compression ON -> 130%, 180%, 200% admitted pre-clone; 201% rejected pre-clone!
    for (const pct of [1.3, 1.8, 2.0]) {
      const r = await filterComboTargetsByContextPreflight({
        targets: [target],
        body: makeRatioBody(pct),
        compressionDeps: enabledDeps,
      });
      assert.equal(r.kind, "ok", `expected ok at ${pct * 100}% with compression ON`);
    }
    const over200 = await filterComboTargetsByContextPreflight({
      targets: [target],
      body: makeRatioBody(2.01),
      compressionDeps: enabledDeps,
    });
    assert.equal(over200.kind, "rejected");

    // 5. Index shift regression (P1 #3): target 0 filtered out -> target 1 becomes i===0;
    //    fallbackCompressionMode-only does NOT grant 2.0x relaxation!
    setModelContextOverride("codex", "gpt-6-luna", 500); // target 0 dropped at 1300
    const shiftRes = await filterComboTargetsByContextPreflight({
      targets: [
        makeTarget("codex/gpt-6-luna", "codex", "s0"),
        makeTarget("opencode-go/gpt-6-luna", "opencode-go", "s1"),
      ],
      body: makeRatioBody(1.3), // 1300 tokens > 1000
      combo: {
        name: "fallback-only-combo",
        models: [],
        config: { zeroLatencyOptimizationsEnabled: true, fallbackCompressionMode: "lite" },
      },
      compressionDeps: disabledDeps,
    });
    assert.equal(shiftRes.kind, "rejected");

    // 6. Legacy proactive compressContext() (P1 #1): enabled=true + defaultMode="off" + autoTriggerTokens=0
    //    MUST treat messages[] as compression-guaranteed (admit 130%-200%, reject 201%), while
    //    pure Responses input[] (unsupported by legacy compressContext) and explicit comboOverrides="off" reject!
    setModelContextOverride("codex", "gpt-6-luna", 1000);
    const legacyEnabledOffDeps = {
      getCompressionSettings: () =>
        makeEnabledCompressionConfig({ enabled: true, defaultMode: "off", autoTriggerTokens: 0 }),
    };
    for (const pct of [1.3, 1.8, 2.0]) {
      const legacyRes = await filterComboTargetsByContextPreflight({
        targets: [target],
        body: makeRatioBody(pct),
        compressionDeps: legacyEnabledOffDeps,
      });
      assert.equal(
        legacyRes.kind,
        "ok",
        `enabled=true + defaultMode=off must admit ${pct * 100}% messages[] for legacy compressContext`
      );
    }
    const legacyOver200 = await filterComboTargetsByContextPreflight({
      targets: [target],
      body: makeRatioBody(2.01),
      compressionDeps: legacyEnabledOffDeps,
    });
    assert.equal(legacyOver200.kind, "rejected");

    // Pure Responses input[] (no messages[]) is NOT compressed by legacy compressContext -> reject 130%
    const legacyResponsesOnly = await filterComboTargetsByContextPreflight({
      targets: [target],
      body: {
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: makeExactTokenString("o200k_base", 1300) }],
          },
        ],
      },
      endpointPath: "/v1/responses",
      compressionDeps: legacyEnabledOffDeps,
    });
    assert.equal(legacyResponsesOnly.kind, "rejected");

    // Explicit comboOverrides["c-legacy-off"] === "off" disables legacy allowance cleanly
    const legacyExplicitComboOff = await resolveGuaranteedCompressionForTarget({
      body: makeRatioBody(1.3),
      provider: "codex",
      model: "gpt-6-luna",
      comboName: "c-legacy-off",
      compressionDeps: {
        getCompressionSettings: () =>
          makeEnabledCompressionConfig({
            enabled: true,
            defaultMode: "off",
            autoTriggerTokens: 0,
            comboOverrides: { "c-legacy-off": "off" },
          }),
      },
    });
    assert.equal(legacyExplicitComboOff, false);

    // Confirm resolveGuaranteedCompressionForTarget directly returns false for fallbackCompressionMode-only
    const guaranteed = await resolveGuaranteedCompressionForTarget({
      body: makeRatioBody(1.3),
      provider: "opencode-go",
      model: "gpt-6-luna",
      combo: {
        name: "fallback-only-combo",
        models: [],
        config: { zeroLatencyOptimizationsEnabled: true, fallbackCompressionMode: "lite" },
      },
      compressionDeps: disabledDeps,
    });
    assert.equal(guaranteed, false);
  } finally {
    removeModelContextOverride("codex", "gpt-6-luna");
    removeModelContextOverride("opencode-go", "gpt-6-luna");
  }
});

test("tokenizer runtime errors (throwing encode() and invalid patStr regex) fail open with metrics and rate-limited warning", async () => {
  resetContextPreflightStateForTests();
  const warnings: string[] = [];
  const warnLog = {
    info: () => {},
    warn: (_tag: string, msg: string) => warnings.push(msg),
    error: () => {},
    debug: () => {},
  };
  const body = { messages: [{ role: "user", content: "hello world from preflight safety test" }] };

  // 1. Throwing encoder.encode() -> fail_open("tokenizer_unavailable"), never throws
  const throwRes = await measureLowerBoundTokens({
    body,
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 1,
    earlyExitOver: 100,
    log: warnLog,
    encodingOverride: {
      patStr: "\\S+",
      encode: () => {
        throw new Error("simulated wasm/bpe crash");
      },
    },
  });
  assert.equal(throwRes.status, "fail_open");
  if (throwRes.status === "fail_open") {
    assert.equal(throwRes.reason, "tokenizer_unavailable");
  }

  // 2. Invalid patStr regex -> fail_open("tokenizer_streaming_unsupported"), never throws
  const badRegexRes = await measureLowerBoundTokens({
    body,
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 1,
    earlyExitOver: 100,
    log: warnLog,
    encodingOverride: {
      patStr: "[unclosed-char-class",
      encode: () => [1],
    },
  });
  assert.equal(badRegexRes.status, "fail_open");
  if (badRegexRes.status === "fail_open") {
    assert.equal(badRegexRes.reason, "tokenizer_streaming_unsupported");
  }

  // 3. Throwing patStr getter -> fail_open("tokenizer_streaming_unsupported"), never throws
  const throwingGetterEnc = {
    get patStr(): string {
      throw new Error("simulated throwing patStr getter");
    },
    encode: () => [1],
  };
  const getterRes = await measureLowerBoundTokens({
    body,
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 1,
    earlyExitOver: 100,
    log: warnLog,
    encodingOverride: throwingGetterEnc,
  });
  assert.equal(getterRes.status, "fail_open");
  if (getterRes.status === "fail_open") {
    assert.equal(getterRes.reason, "tokenizer_streaming_unsupported");
  }

  const metrics = getContextPreflightMetrics();
  assert.equal(metrics.failOpenTokenizerUnavailable, 1);
  assert.equal(metrics.failOpenStreamingUnsupported, 2);
  assert.equal(warnings.length, 2, "each distinct fail-open reason must emit a warning");
});

test("local post-compression 400 never triggers provider cooldown or circuit breaker, preserves pure 400 and never masks mixed 503 (priority & round-robin)", async () => {
  const resilienceSettings = {
    providerCooldown: { enabled: true, cooldownMs: 60_000, consecutiveFailures: 1 },
  };
  const smallBody = { messages: [{ role: "user", content: "small prompt" }] };

  for (const strategy of ["priority", "round-robin"] as const) {
    clearCooldownState();
    resetAllCircuitBreakers();

    // A) Target 1 returns local post-compression 400 -> Target 2 succeeds
    //    -> provider 1 MUST NOT be in cooldown, breaker failureCount === 0, next request can use Target 1!
    const attempts: string[] = [];
    const okRes = await handleComboChat({
      body: smallBody,
      combo: {
        name: `cd-immunity-${strategy}`,
        strategy,
        models: ["codex/gpt-6-luna", "opencode-go/gpt-6-luna"],
        config: { maxRetries: 0 },
      },
      settings: { resilience: resilienceSettings },
      handleSingleModel: async (_b, modelStr) => {
        attempts.push(modelStr);
        if (modelStr === "codex/gpt-6-luna") {
          return buildContextLengthExceededResponse({
            sourceFormat: "openai",
            estimatedTokens: 900_000,
            effectiveLimit: 872_000,
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      log: noopLog,
      endpointPath: "/v1/chat/completions",
    });
    assert.equal(okRes.status, 200, strategy);
    assert.equal(
      isProviderInCooldown("codex", undefined, {
        providerCooldown: { enabled: true, cooldownMs: 60_000, consecutiveFailures: 1 },
      } as Parameters<typeof isProviderInCooldown>[2]),
      false,
      `${strategy}: codex must NOT enter cooldown after local context 400`
    );
    assert.equal(getCircuitBreaker("codex").getStatus().failureCount, 0, strategy);

    // Follow-up small request can immediately use codex/gpt-6-luna again
    const followupCalls: string[] = [];
    const followupRes = await handleComboChat({
      body: smallBody,
      combo: {
        name: `cd-followup-${strategy}`,
        strategy: "priority",
        models: ["codex/gpt-6-luna"],
      },
      settings: { resilience: resilienceSettings },
      handleSingleModel: async (_b, modelStr) => {
        followupCalls.push(modelStr);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      log: noopLog,
    });
    assert.equal(followupRes.status, 200);
    assert.deepEqual(followupCalls, ["codex/gpt-6-luna"]);

    // B) Pure local post-compression exhaustion across ALL targets preserves format-aware 400 + header!
    const pureExhausted = await handleComboChat({
      body: smallBody,
      combo: {
        name: `pure-400-${strategy}`,
        strategy,
        models: ["codex/gpt-6-luna", "opencode-go/gpt-6-luna"],
        config: { maxRetries: 0 },
      },
      handleSingleModel: async () =>
        buildContextLengthExceededResponse({
          sourceFormat: "claude",
          estimatedTokens: 950_000,
          effectiveLimit: 872_000,
        }),
      log: noopLog,
      endpointPath: "/v1/messages",
    });
    assert.equal(pureExhausted.status, 400, strategy);
    assert.equal(isContextLengthExceededResponse(pureExhausted), true, strategy);
    const pureJson = (await pureExhausted.json()) as { type: string; error: { type: string } };
    assert.equal(pureJson.type, "error", strategy);
    assert.equal(pureJson.error.type, "invalid_request_error", strategy);

    // C) Mixed failure (Target 1 local 400 + Target 2 real upstream 503) MUST NOT mask 503 with 400!
    const mixedExhausted = await handleComboChat({
      body: smallBody,
      combo: {
        name: `mixed-503-${strategy}`,
        strategy,
        models: ["codex/gpt-6-luna", "opencode-go/gpt-6-luna"],
        config: { maxRetries: 0 },
      },
      handleSingleModel: async (_b, modelStr) => {
        if (modelStr === "codex/gpt-6-luna") {
          return buildContextLengthExceededResponse({
            sourceFormat: "openai",
            estimatedTokens: 950_000,
            effectiveLimit: 872_000,
          });
        }
        return new Response(JSON.stringify({ error: { message: "upstream down" } }), {
          status: 503,
        });
      },
      log: noopLog,
      endpointPath: "/v1/chat/completions",
    });
    assert.equal(mixedExhausted.status, 503, `${strategy}: must preserve 503 on mixed failure`);
    assert.equal(isContextLengthExceededResponse(mixedExhausted), false, strategy);

    // 4. Local 400 on target 1 + skipped target 2 (provider in cooldown) must NOT mask unavailable sibling with 400
    clearCooldownState();
    recordProviderCooldown("codex", 503, "temporary outage");
    const skippedSiblingRes = await handleComboChat({
      body: smallBody,
      combo: {
        id: `combo-skip-${strategy}`,
        name: `combo-skip-${strategy}`,
        strategy,
        models: ["openai/gpt-4o", "codex/gpt-6-luna"],
        config: { maxRetries: 0, maxSetRetries: 1, retryDelayMs: 0 },
      },
      handleSingleModel: async (modelStr) => {
        if (modelStr === "openai/gpt-4o") {
          return buildContextLengthExceededResponse({
            sourceFormat: "openai",
            modelStr,
            promptLowerBoundTokens: 200_000,
            effectiveLimit: 128_000,
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      log: noopLog,
      endpointPath: "/v1/chat/completions",
    });
    clearCooldownState();
    assert.notEqual(
      skippedSiblingRes.status,
      400,
      `${strategy}: skipped cooled-down sibling must not be masked as 400`
    );
    assert.equal(isContextLengthExceededResponse(skippedSiblingRes), false, strategy);
  }
});
