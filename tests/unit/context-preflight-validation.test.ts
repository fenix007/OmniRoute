import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getEncoding } from "js-tiktoken";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-preflight-val-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const {
  BENCHMARK_DOMAINS,
  buildContextLengthExceededResponse,
  CALIBRATION_VERSION,
  computeMaxAllowedPromptTokens,
  createContextPreflightCache,
  evaluateSingleTargetContextPreflight,
  extractPromptSegments,
  getContextPreflightMetrics,
  isContextLengthExceededResponse,
  isStrictBinaryBase64DataUri,
  LOCAL_CONTEXT_OVERFLOW_ERROR_CODE,
  LOCAL_ERROR_HEADER,
  logFailOpenRateLimited,
  MAX_PRETOKEN_UTF8_BYTES,
  measureLowerBoundTokens,
  resetContextPreflightStateForTests,
  resolveEffectiveContextLimit,
  resolveSafetyFactor,
  resolveTokenizerPolicy,
  utf8ByteLength,
} = await import("../../open-sse/services/contextPreflight.ts");
const { describeRejectedComboFailure } =
  await import("../../src/sse/handlers/rejectedRequestUsage.ts");
const { removeModelContextOverride, setModelContextOverride } =
  await import("../../src/lib/db/modelContextOverrides.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");

test.after(() => {
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

// Build a deterministic string with EXACT token count in the given encoding:
// " a" is 1 single token in both o200k_base and cl100k_base (verified below).
function makeExactTokenString(
  encodingName: "o200k_base" | "cl100k_base",
  tokenCount: number
): string {
  const enc = getEncoding(encodingName);
  const unit = " a";
  assert.equal(enc.encode(unit, [], []).length, 1);
  // Repeating " a" N times yields exactly N tokens (verified via pre-token split on space+letter).
  return unit.repeat(tokenCount);
}

test.beforeEach(() => {
  resetContextPreflightStateForTests();
});

test("utf8ByteLength matches TextEncoder across ASCII, Cyrillic, CJK, emoji pairs, and lone surrogates", () => {
  const te = new TextEncoder();
  const samples = [
    "",
    "hello world",
    "Здравствуйте, мир!",
    "日本語と中文テスト",
    "🚀🔥🎉",
    `a\uD800b\uDC00c\uD83D`,
    "\u0000\u007f\u0080\u07ff\u0800\uffff",
  ];
  for (const s of samples) {
    assert.equal(utf8ByteLength(s), te.encode(s).length, `mismatch on ${JSON.stringify(s)}`);
  }
});

test("exact streaming BPE matches monolithic encode bit-for-bit on o200k_base and cl100k_base including special tokens", async () => {
  const nasty =
    "foo   bar\n\n  don't WE'VE <|endoftext|> <|fim_prefix|> <|endofprompt|> " +
    "привет мир 🚀🔥 a\uD800b\uDC00c 日本語 1234567890 !!!///\n///";

  for (const encoding of ["o200k_base", "cl100k_base"] as const) {
    const enc = getEncoding(encoding);
    const monoCount = enc.encode(nasty, [], []).length;
    const measured = await measureLowerBoundTokens({
      body: { messages: [{ role: "user", content: nasty }] },
      encoding,
      sourceFormat: "openai",
      includeTools: false,
      fastAdmitMaxTokens: 0, // force slow pass
      earlyExitOver: 100_000,
    });
    assert.equal(measured.status, "ok");
    if (measured.status !== "ok") return;
    // role "user" is 1 token + exact nasty tokens
    const roleTokens = enc.encode("user", [], []).length;
    assert.equal(measured.promptLowerBoundTokens, roleTokens + monoCount);
    assert.ok(measured.promptLowerBoundTokens <= measured.utf8Bytes);
  }
});

test("cl100k_base selector handles gpt-4/gpt-3.5-turbo distinctly from o200k_base and caches per encoding", async () => {
  const pO200 = resolveTokenizerPolicy("codex", "gpt-6-luna");
  assert.equal(pO200.kind, "native_bpe");
  if (pO200.kind === "native_bpe") assert.equal(pO200.encoding, "o200k_base");

  for (const model of ["gpt-4", "gpt-4-turbo", "gpt-4-0613", "gpt-3.5-turbo"]) {
    const pCl = resolveTokenizerPolicy("openai", model);
    assert.equal(pCl.kind, "native_bpe", model);
    if (pCl.kind === "native_bpe") assert.equal(pCl.encoding, "cl100k_base", model);
  }

  // Russian text produces ~2x more tokens in cl100k_base than o200k_base.
  const ruText = "Здравствуйте, меня зовут Александр, обсудим детали контракта. ".repeat(30);
  const body = { messages: [{ role: "user", content: ruText }] };
  const sharedCache = createContextPreflightCache();

  const clRes = await measureLowerBoundTokens({
    body,
    encoding: "cl100k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 0,
    earlyExitOver: 100_000,
    cache: sharedCache,
  });
  const o200Res = await measureLowerBoundTokens({
    body,
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 0,
    earlyExitOver: 100_000,
    cache: sharedCache,
  });
  assert.equal(clRes.status, "ok");
  assert.equal(o200Res.status, "ok");
  if (clRes.status === "ok" && o200Res.status === "ok") {
    assert.ok(
      clRes.promptLowerBoundTokens > o200Res.promptLowerBoundTokens * 1.5,
      `expected cl100k (${clRes.promptLowerBoundTokens}) >> o200k (${o200Res.promptLowerBoundTokens})`
    );
  }
  assert.equal(sharedCache.entries.length, 2);
});

test("exact boundary tests around 872_000, 1_050_000, cl100k gpt-4 8192, and protective safetyFactor", async () => {
  // Protective formula: never widens when < 1.0, tightens when > 1.0
  assert.equal(resolveSafetyFactor(undefined), 1.0);
  assert.equal(resolveSafetyFactor("0.5"), 1.0);
  assert.equal(resolveSafetyFactor("-2"), 1.0);
  assert.equal(resolveSafetyFactor("1.05"), 1.05);
  assert.equal(resolveSafetyFactor("9.9"), 1.5);
  assert.equal(computeMaxAllowedPromptTokens(872_000, 1.0), 872_000);
  assert.equal(computeMaxAllowedPromptTokens(872_000, 1.05), 830_476);
  assert.equal(computeMaxAllowedPromptTokens(1_050_000, 1.0), 1_050_000);

  // Verify exact boundary on cl100k_base gpt-4 (8192 window via override; role "user" = 1 token)
  setModelContextOverride("openai", "gpt-4", 8192);
  try {
    const fit8192 = await evaluateSingleTargetContextPreflight({
      body: { messages: [{ role: "user", content: makeExactTokenString("cl100k_base", 8191) }] },
      modelStr: "openai/gpt-4",
      sourceFormat: "openai",
      stage: "pre_dispatch",
      safetyFactor: 1.0,
    });
    assert.equal(fit8192.outcome, "admit");

    const over8193 = await evaluateSingleTargetContextPreflight({
      body: { messages: [{ role: "user", content: makeExactTokenString("cl100k_base", 8192) }] },
      modelStr: "openai/gpt-4",
      sourceFormat: "openai",
      stage: "pre_dispatch",
      safetyFactor: 1.0,
    });
    assert.equal(over8193.outcome, "reject");
    if (over8193.outcome === "reject") {
      assert.equal(over8193.promptLowerBoundTokens, 8193);
      assert.equal(over8193.effectiveLimit, 8192);
    }
  } finally {
    removeModelContextOverride("openai", "gpt-4");
  }

  // Verify exact boundary on o200k_base codex/gpt-6-luna (872_000) via operator override scaled cleanly
  // AND direct 872_000 / 1_050_000 boundary check using fast synthetic 1-token unit
  const limit872 = resolveEffectiveContextLimit({ modelStr: "codex/gpt-6-luna" });
  assert.equal(limit872.effectiveLimit, 872_000);
  const limit1050 = resolveEffectiveContextLimit({
    modelStr: "openai-compatible-chat-44f7f42e/gpt-6-luna",
  });
  assert.equal(limit1050.effectiveLimit, 1_050_000);

  // Exact 872_000 PASS vs 872_001 REJECT on codex/gpt-6-luna (fast with 1-entry memo!)
  const body872Fit = {
    messages: [{ role: "user", content: makeExactTokenString("o200k_base", 871_999) }],
  };
  const body872Over = {
    messages: [{ role: "user", content: makeExactTokenString("o200k_base", 872_000) }],
  };
  const r872Fit = await evaluateSingleTargetContextPreflight({
    body: body872Fit,
    modelStr: "codex/gpt-6-luna",
    sourceFormat: "openai",
    stage: "pre_dispatch",
    safetyFactor: 1.0,
    timeBudgetMs: 5000,
  });
  assert.equal(r872Fit.outcome, "admit");

  const r872Over = await evaluateSingleTargetContextPreflight({
    body: body872Over,
    modelStr: "codex/gpt-6-luna",
    sourceFormat: "openai",
    stage: "pre_dispatch",
    safetyFactor: 1.0,
    timeBudgetMs: 5000,
  });
  assert.equal(r872Over.outcome, "reject");
  if (r872Over.outcome === "reject") {
    assert.equal(r872Over.promptLowerBoundTokens, 872_001);
  }

  // safetyFactor = 1.05 tightens 872_000 -> 830_476
  const rTightPass = await evaluateSingleTargetContextPreflight({
    body: { messages: [{ role: "user", content: makeExactTokenString("o200k_base", 830_475) }] },
    modelStr: "codex/gpt-6-luna",
    sourceFormat: "openai",
    stage: "pre_dispatch",
    safetyFactor: 1.05,
    timeBudgetMs: 5000,
  });
  assert.equal(rTightPass.outcome, "admit");

  const rTightReject = await evaluateSingleTargetContextPreflight({
    body: { messages: [{ role: "user", content: makeExactTokenString("o200k_base", 830_476) }] },
    modelStr: "codex/gpt-6-luna",
    sourceFormat: "openai",
    stage: "pre_dispatch",
    safetyFactor: 1.05,
    timeBudgetMs: 5000,
  });
  assert.equal(rTightReject.outcome, "reject");

  // Exact 1_050_000 PASS vs 1_050_001 REJECT on opencode-go/gpt-6-luna
  const r1050Fit = await evaluateSingleTargetContextPreflight({
    body: { messages: [{ role: "user", content: makeExactTokenString("o200k_base", 1_049_999) }] },
    modelStr: "opencode-go/gpt-6-luna",
    sourceFormat: "openai",
    stage: "pre_dispatch",
    safetyFactor: 1.0,
    timeBudgetMs: 5000,
  });
  assert.equal(r1050Fit.outcome, "admit");

  const r1050Over = await evaluateSingleTargetContextPreflight({
    body: { messages: [{ role: "user", content: makeExactTokenString("o200k_base", 1_050_000) }] },
    modelStr: "opencode-go/gpt-6-luna",
    sourceFormat: "openai",
    stage: "pre_dispatch",
    safetyFactor: 1.0,
    timeBudgetMs: 5000,
  });
  assert.equal(r1050Over.outcome, "reject");
  if (r1050Over.outcome === "reject") {
    assert.equal(r1050Over.promptLowerBoundTokens, 1_050_001);
  }
});

test("coalesces fragmented text blocks (no segment-boundary overcount) and deduplicates message sources", async () => {
  // 1000 fragmented 1-char text blocks inside one message -> coalesced into "a".repeat(1000) (~125 tokens)
  const parts = Array.from({ length: 1000 }, () => ({ type: "text", text: "a" }));
  const extracted = extractPromptSegments(
    { messages: [{ role: "user", content: parts }] },
    { sourceFormat: "openai", includeTools: false }
  );
  assert.equal(extracted.status, "ok");
  if (extracted.status !== "ok") return;
  assert.equal(extracted.segments.includes("a".repeat(1000)), true);

  // Measure with 200-char pretoken? Wait: 1000 'a' is > 256 UTF-8 bytes so test with 200 'a' (<= 256 B)
  // to assert coalesced BPE count is 25 tokens instead of 200!
  const parts200 = Array.from({ length: 200 }, () => ({ type: "text", text: "a" }));
  const measured = await measureLowerBoundTokens({
    body: { messages: [{ role: "user", content: parts200 }] },
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 0,
    earlyExitOver: 10_000,
  });
  assert.equal(measured.status, "ok");
  if (measured.status === "ok") {
    // 200 'a's coalesce to 25 tokens + 1 token ("user") = 26, NOT 201!
    assert.ok(measured.promptLowerBoundTokens < 40, `got ${measured.promptLowerBoundTokens}`);
  }

  // Duplicate message representations (messages AND input on same body) must not double-count
  const dupBody = {
    messages: [{ role: "user", content: "alpha beta gamma" }],
    input: [{ role: "user", content: [{ type: "input_text", text: "alpha beta gamma" }] }],
  };
  const openAiExt = extractPromptSegments(dupBody, { sourceFormat: "openai", includeTools: false });
  const respExt = extractPromptSegments(dupBody, {
    sourceFormat: "openai-responses",
    includeTools: false,
  });
  assert.equal(openAiExt.status, "ok");
  assert.equal(respExt.status, "ok");
  if (openAiExt.status === "ok" && respExt.status === "ok") {
    assert.equal(openAiExt.messageCount, 1);
    assert.equal(respExt.messageCount, 1);
    assert.equal(openAiExt.utf8Bytes, utf8ByteLength("user") + utf8ByteLength("alpha beta gamma"));
  }

  // String & array body.prompt (codex.ts:1208-1223)
  const promptStr = extractPromptSegments(
    { prompt: "legacy completion prompt text" },
    { sourceFormat: "openai", includeTools: false }
  );
  assert.equal(promptStr.status, "ok");
  if (promptStr.status === "ok") {
    assert.deepEqual(promptStr.segments, ["legacy completion prompt text"]);
  }
  const promptArr = extractPromptSegments(
    { prompt: ["first part", "second part"] },
    { sourceFormat: "openai", includeTools: false }
  );
  assert.equal(promptArr.status, "ok");
  if (promptArr.status === "ok") {
    assert.deepEqual(promptArr.segments, ["first part", "second part"]);
  }
});

test("media filter excludes only strict binary base64 payloads and preserves ordinary data:/file text", async () => {
  const bigBase64 = "A".repeat(3_800_000);
  const pngUri = `data:image/png;base64,${bigBase64}`;
  assert.equal(isStrictBinaryBase64DataUri(pngUri), true);
  assert.equal(isStrictBinaryBase64DataUri("See data:image/png;base64," + "A".repeat(100)), false);
  assert.equal(isStrictBinaryBase64DataUri("data:text/plain;base64," + "A".repeat(100)), false);
  assert.equal(isStrictBinaryBase64DataUri('data:application/json,{"a":1}'), false);
  assert.equal(
    isStrictBinaryBase64DataUri("data:image/png;base64,not valid base64 with words!"),
    false
  );

  // 3.8 MB vision request fast-admits in < 20ms
  const t0 = performance.now();
  const visionRes = await evaluateSingleTargetContextPreflight({
    body: {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe this screenshot." },
            { type: "image_url", image_url: { url: pngUri } },
          ],
        },
      ],
    },
    modelStr: "codex/gpt-6-luna",
    sourceFormat: "openai",
    stage: "pre_dispatch",
  });
  const elapsed = performance.now() - t0;
  assert.equal(visionRes.outcome, "admit");
  if (visionRes.outcome === "admit") assert.equal(visionRes.fastAdmitted, true);
  assert.ok(elapsed < 100, `vision fast-admit took ${elapsed}ms`);

  // Ordinary text `file` field, prose `data:`, and Anthropic text source MUST be counted
  const proseText = "data:image/png;base64,inline reference in docs";
  const plainFileText = "const x = 1; // plain source code inside file field";
  const ext = extractPromptSegments(
    {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: proseText },
            { type: "file", file: { content: plainFileText } },
            {
              type: "document",
              source: { type: "text", media_type: "text/plain", data: "plain doc" },
            },
            {
              type: "image",
              source: { type: "base64", media_type: "image/jpeg", data: "B".repeat(500) },
            },
            { type: "input_audio", input_audio: { format: "wav", data: "C".repeat(500) } },
          ],
        },
      ],
    },
    { sourceFormat: "claude", includeTools: false }
  );
  assert.equal(ext.status, "ok");
  if (ext.status === "ok") {
    const joined = ext.segments.join("|");
    assert.ok(joined.includes(proseText));
    assert.ok(joined.includes(plainFileText));
    assert.ok(joined.includes("plain doc"));
    assert.ok(!joined.includes("B".repeat(200)));
    assert.ok(!joined.includes("C".repeat(200)));
  }
});

test("adversarial inputs: cycles, BigInt, throwing toJSON/getter, maxDepth, maxNodes, rate-limited fail-open logs", () => {
  // Cycle
  const cyclic: Record<string, unknown> = { role: "user", content: "hi" };
  cyclic.self = cyclic;
  assert.deepEqual(
    extractPromptSegments({ messages: [cyclic] }, { sourceFormat: "openai", includeTools: false }),
    { status: "fail_open", reason: "serialization_error" }
  );

  // BigInt
  assert.deepEqual(
    extractPromptSegments(
      { messages: [{ role: "user", content: "ok", extra: BigInt(42) }] },
      { sourceFormat: "openai", includeTools: false }
    ),
    { status: "fail_open", reason: "serialization_error" }
  );

  // Throwing toJSON
  const badToJson = {
    role: "user",
    content: "ok",
    toJSON() {
      throw new Error("boom toJSON");
    },
  };
  assert.deepEqual(
    extractPromptSegments(
      { messages: [badToJson] },
      { sourceFormat: "openai", includeTools: false }
    ),
    { status: "fail_open", reason: "serialization_error" }
  );

  // Throwing getter
  const badGetter = { role: "user" };
  Object.defineProperty(badGetter, "content", {
    enumerable: true,
    get() {
      throw new Error("boom getter");
    },
  });
  assert.deepEqual(
    extractPromptSegments(
      { messages: [badGetter] },
      { sourceFormat: "openai", includeTools: false }
    ),
    { status: "fail_open", reason: "serialization_error" }
  );

  // maxDepth > 64
  let deep: Record<string, unknown> = { text: "leaf" };
  for (let i = 0; i < 70; i += 1) deep = { child: deep };
  assert.deepEqual(
    extractPromptSegments({ messages: [deep] }, { sourceFormat: "openai", includeTools: false }),
    { status: "fail_open", reason: "max_depth_exceeded" }
  );

  // maxNodes > 100_000
  const manyNodes = Array.from({ length: 100_005 }, () => ({ a: "x" }));
  assert.deepEqual(
    extractPromptSegments({ messages: manyNodes }, { sourceFormat: "openai", includeTools: false }),
    { status: "fail_open", reason: "max_nodes_exceeded" }
  );

  // Rate-limited fail-open logging
  const warns: string[] = [];
  let fakeNow = 1_000_000;
  const mockLog = { warn: (_tag: string, msg: string) => warns.push(msg) };
  for (let i = 0; i < 5; i += 1) {
    logFailOpenRateLimited("max_depth_exceeded", "test depth", mockLog, () => fakeNow);
    fakeNow += 1000;
  }
  assert.equal(warns.length, 1);
  fakeNow += 60_000;
  logFailOpenRateLimited("max_depth_exceeded", "test depth", mockLog, () => fakeNow);
  assert.equal(warns.length, 2);
  assert.match(warns[1], /suppressed 4 similar events/);
  assert.equal(getContextPreflightMetrics().failOpenMaxDepth, 6);
});

test("BPE pretoken byte cap (256 B), time budget, missing patStr fail-open, AbortSignal, and in-place cache invalidation", async () => {
  // Pretoken right at 256 UTF-8 bytes succeeds quickly
  const atCap = await measureLowerBoundTokens({
    body: { messages: [{ role: "user", content: "a".repeat(MAX_PRETOKEN_UTF8_BYTES) }] },
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 0,
    earlyExitOver: 10_000,
  });
  assert.equal(atCap.status, "ok");

  // Pretoken at 257 UTF-8 bytes fails open immediately
  const overCap = await measureLowerBoundTokens({
    body: { messages: [{ role: "user", content: "a".repeat(MAX_PRETOKEN_UTF8_BYTES + 1) }] },
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 0,
    earlyExitOver: 10_000,
  });
  assert.deepEqual(overCap, { status: "fail_open", reason: "oversized_pretoken" });
  assert.equal(getContextPreflightMetrics().failOpenOversizedPretoken, 1);

  // Time budget exceeded -> fail_open
  let ticks = 0;
  const budgetFail = await measureLowerBoundTokens({
    body: { messages: [{ role: "user", content: "hello world ".repeat(100) }] },
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 0,
    earlyExitOver: 100_000,
    timeBudgetMs: 10,
    now: () => {
      ticks += 1;
      return ticks <= 2 ? 0 : 100;
    },
  });
  assert.deepEqual(budgetFail, { status: "fail_open", reason: "time_budget_exceeded" });
  assert.equal(getContextPreflightMetrics().failOpenTimeBudget, 1);

  // Missing patStr -> fail_open WITHOUT calling blocking encode()
  let encodeCalled = false;
  const noPat = await measureLowerBoundTokens({
    body: { messages: [{ role: "user", content: "some text" }] },
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 0,
    earlyExitOver: 10_000,
    encodingOverride: {
      encode: () => {
        encodeCalled = true;
        return [1];
      },
    },
  });
  assert.deepEqual(noPat, { status: "fail_open", reason: "tokenizer_streaming_unsupported" });
  assert.equal(encodeCalled, false);

  // AbortSignal mid-slow-pass -> status: "aborted" (never 400!)
  const ac = new AbortController();
  let encCount = 0;
  const realEnc = getEncoding("o200k_base");
  const abortRes = await measureLowerBoundTokens({
    body: { messages: [{ role: "user", content: "word1 word2 word3 word4 word5" }] },
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 0,
    earlyExitOver: 10_000,
    signal: ac.signal,
    encodingOverride: {
      patStr: (realEnc as unknown as { patStr: string }).patStr,
      encode: (t, a, d) => {
        encCount += 1;
        if (encCount === 2) ac.abort();
        return realEnc.encode(t, a, d);
      },
    },
  });
  assert.deepEqual(abortRes, { status: "aborted" });

  // In-place mutation invalidates cache automatically while unmutated clone hits cache
  const cache = createContextPreflightCache();
  const mutableBody = { messages: [{ role: "user", content: "hello world hello world" }] };
  const first = await measureLowerBoundTokens({
    body: mutableBody,
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 0,
    earlyExitOver: 10_000,
    cache,
  });
  const cloneHit = await measureLowerBoundTokens({
    body: structuredClone(mutableBody),
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 0,
    earlyExitOver: 10_000,
    cache,
    encodingOverride: {
      patStr: (realEnc as unknown as { patStr: string }).patStr,
      encode: () => {
        throw new Error("should have hit cache on unmutated clone");
      },
    },
  });
  assert.deepEqual(first, cloneHit);

  // Now mutate in-place on the EXACT same body object reference!
  mutableBody.messages[0].content = "hello world ".repeat(50);
  const afterMutate = await measureLowerBoundTokens({
    body: mutableBody,
    encoding: "o200k_base",
    sourceFormat: "openai",
    includeTools: false,
    fastAdmitMaxTokens: 0,
    earlyExitOver: 10_000,
    cache,
  });
  assert.equal(afterMutate.status, "ok");
  assert.equal(first.status, "ok");
  if (afterMutate.status === "ok" && first.status === "ok") {
    assert.ok(afterMutate.promptLowerBoundTokens > first.promptLowerBoundTokens * 5);
  }
});

test("limit resolution: aliases, providerId overrides, persisted overrides, 1M beta single source of truth, and calibrated policies", () => {
  // Alias cx/ -> codex
  const cx = resolveEffectiveContextLimit({ modelStr: "cx/gpt-6-luna" });
  assert.equal(cx.effectiveProvider, "codex");
  assert.equal(cx.effectiveLimit, 872_000);

  // Unknown custom openai-compatible model -> fail-open (null)
  const customUnknown = resolveEffectiveContextLimit({
    modelStr: "openai-compatible-chat-demo/completely-private-model-xyz",
  });
  assert.equal(customUnknown.effectiveLimit, null);

  // Intentional providerId override vs implicit prefix
  const implicitPrefix = resolveEffectiveContextLimit({
    modelStr: "p2/gpt-6-luna",
    resolvedProvider: "openai-compatible-chat-e2e-p2",
    targetProviderId: "p2",
  });
  assert.equal(implicitPrefix.effectiveProvider, "openai-compatible-chat-e2e-p2");

  const intentionalRedirect = resolveEffectiveContextLimit({
    modelStr: "openai/gpt-6-luna",
    resolvedProvider: "openai",
    targetProviderId: "codex",
  });
  assert.equal(intentionalRedirect.effectiveProvider, "codex");
  assert.equal(intentionalRedirect.effectiveLimit, 872_000);

  // Persisted model_context_overrides wins over catalog
  setModelContextOverride("openai-compatible-chat-demo", "completely-private-model-xyz", 123_456);
  try {
    const withOverride = resolveEffectiveContextLimit({
      modelStr: "openai-compatible-chat-demo/completely-private-model-xyz",
    });
    assert.equal(withOverride.effectiveLimit, 123_456);
    assert.equal(withOverride.isOperatorOverride, true);
  } finally {
    removeModelContextOverride("openai-compatible-chat-demo", "completely-private-model-xyz");
  }

  // Extended context 1M single source of truth:
  // 1. [1m] supported model -> 1M; unsupported haiku -> NOT raised
  const opus1m = resolveEffectiveContextLimit({ modelStr: "anthropic/claude-opus-4-6[1m]" });
  assert.equal(opus1m.isExtended1m, true);
  assert.ok((opus1m.effectiveLimit ?? 0) >= 1_000_000);

  const haiku1m = resolveEffectiveContextLimit({ modelStr: "anthropic/claude-haiku-4-5[1m]" });
  assert.equal(haiku1m.isExtended1m, false);

  // 2. Claude OAuth: Opus full-agent gets context-1m; Sonnet full-agent MUST NOT!
  const fullAgentBody = {
    system: "sys",
    tools: [{ name: "t" }],
    messages: [{ role: "user", content: "hi" }],
  };
  const oauthOpus = resolveEffectiveContextLimit({
    modelStr: "claude/claude-opus-4-6",
    body: fullAgentBody,
  });
  assert.equal(oauthOpus.isExtended1m, true);

  const oauthSonnet = resolveEffectiveContextLimit({
    modelStr: "claude/claude-sonnet-4-6",
    body: fullAgentBody,
  });
  assert.equal(oauthSonnet.isExtended1m, false);

  // 3. CC-compatible provider does NOT auto-raise to 1M unless providerSpecificData.requestDefaults.context1m === true
  const ccOff = resolveEffectiveContextLimit({
    modelStr: "anthropic-compatible-cc-demo/claude-opus-4-6",
    providerSpecificData: { requestDefaults: { context1m: false } },
  });
  assert.equal(ccOff.isExtended1m, false);

  const ccOn = resolveEffectiveContextLimit({
    modelStr: "anthropic-compatible-cc-demo/claude-opus-4-6",
    providerSpecificData: { requestDefaults: { context1m: true } },
  });
  assert.equal(ccOn.isExtended1m, true);
  assert.ok((ccOn.effectiveLimit ?? 0) >= 1_000_000);

  // 4. Explicit anthropic-beta header on supported Anthropic model
  const betaHdr = resolveEffectiveContextLimit({
    modelStr: "anthropic/claude-opus-4-6",
    requestHeaders: { "anthropic-beta": "context-1m-2025-08-07" },
  });
  assert.equal(betaHdr.isExtended1m, true);

  // Calibrated policies carry version + benchmark metadata; Claude/Gemini/unknown are fail_open
  const minimaxPolicy = resolveTokenizerPolicy("opencode-go", "minimax-m3");
  assert.equal(minimaxPolicy.kind, "calibrated_best_effort");
  if (minimaxPolicy.kind === "calibrated_best_effort") {
    assert.equal(minimaxPolicy.calibrationVersion, CALIBRATION_VERSION);
    assert.equal(minimaxPolicy.ratio, 0.55);
    assert.deepEqual(minimaxPolicy.benchmarkDomains, BENCHMARK_DOMAINS);
  }
  assert.equal(resolveTokenizerPolicy("claude", "claude-opus-4-6").kind, "fail_open");
  assert.equal(resolveTokenizerPolicy("gemini", "gemini-2.5-pro").kind, "fail_open");
  assert.equal(resolveTokenizerPolicy("custom", "totally-unknown-xyz").kind, "fail_open");
});

test("format-aware 400 error responses (OpenAI Chat, OpenAI Responses, Anthropic Messages) and describeRejectedComboFailure", async () => {
  const openaiResp = buildContextLengthExceededResponse({
    sourceFormat: "openai",
    estimatedTokens: 900_000,
    effectiveLimit: 872_000,
    model: "codex/gpt-6-luna",
  });
  assert.equal(openaiResp.status, 400);
  assert.equal(openaiResp.headers.get("content-type"), "application/json");
  assert.equal(openaiResp.headers.get(LOCAL_ERROR_HEADER), LOCAL_CONTEXT_OVERFLOW_ERROR_CODE);
  assert.equal(isContextLengthExceededResponse(openaiResp), true);
  const openaiJson = (await openaiResp.json()) as {
    error: { type: string; code: string; message: string };
  };
  assert.equal(openaiJson.error.type, "invalid_request_error");
  assert.equal(openaiJson.error.code, "context_length_exceeded");

  const responsesResp = buildContextLengthExceededResponse({
    sourceFormat: "openai-responses",
    estimatedTokens: 900_000,
    effectiveLimit: 872_000,
  });
  assert.equal(responsesResp.status, 400);
  assert.equal(responsesResp.headers.get(LOCAL_ERROR_HEADER), LOCAL_CONTEXT_OVERFLOW_ERROR_CODE);
  const responsesJson = (await responsesResp.json()) as { error: { type: string; code: string } };
  assert.equal(responsesJson.error.type, "invalid_request_error");
  assert.equal(responsesJson.error.code, "context_length_exceeded");

  const claudeResp = buildContextLengthExceededResponse({
    sourceFormat: "claude",
    estimatedTokens: 900_000,
    effectiveLimit: 872_000,
    comboDiagnostics: {
      poolSize: 2,
      attempted: 0,
      excluded: [
        { provider: "codex", model: "codex/gpt-6-luna", reason: "context_length_exceeded" },
      ],
      attemptOrder: [],
      terminalReason: "context_length_exceeded",
    },
  });
  assert.equal(claudeResp.status, 400);
  assert.equal(claudeResp.headers.get("content-type"), "application/json");
  assert.equal(claudeResp.headers.get(LOCAL_ERROR_HEADER), LOCAL_CONTEXT_OVERFLOW_ERROR_CODE);
  assert.equal(
    claudeResp.headers.get("x-omniroute-combo-terminal-reason"),
    "context_length_exceeded"
  );
  const claudeJson = (await claudeResp.json()) as Record<string, unknown>;
  assert.equal(claudeJson.type, "error");
  assert.equal("diagnostics" in claudeJson, false); // keep Anthropic JSON schema clean
  assert.equal((claudeJson.error as { type: string }).type, "invalid_request_error");
  assert.match((claudeJson.error as { message: string }).message, /prompt is too long/i);

  const desc = describeRejectedComboFailure({
    status: 400,
    comboName: "chat-combo",
    localErrorCode: "context_length_exceeded",
  });
  assert.equal(
    desc,
    '[400] Combo "chat-combo" rejected — input exceeds context window (context_length_exceeded)'
  );
});
