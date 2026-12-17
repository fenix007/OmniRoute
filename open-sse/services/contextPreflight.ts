/**
 * Pre-flight context-window validation entrypoint.
 *
 * Non-blocking streaming BPE token measurement (`o200k_base` / `cl100k_base`)
 * with mathematically proven fast-pass admit (`lowerBoundTokens <= utf8Bytes`),
 * hard 256-byte pretoken cap (<8 ms worst-case), 10 ms yield slice, 500 ms budget,
 * AbortSignal cancellation, and segment-identity request-scoped caching.
 */

import { getEncoding, type Tiktoken } from "js-tiktoken";
import {
  extractPromptSegments,
  isPlainRecord,
  utf8ByteLength,
  type FailOpenReason,
} from "./contextPreflightWalker.ts";
import {
  buildContextLengthExceededResponse,
  computeMaxAllowedPromptTokens,
  detectRequestSourceFormat,
  incrementPreflightCounter,
  logFailOpenRateLimited,
  PRE_COMPRESSION_HARD_CAP_MULTIPLIER,
  resolveEffectiveContextLimit,
  resolveSafetyFactor,
  resolveTimeBudgetMs,
  resolveTokenizerPolicy,
  type HeaderBag,
  type PreflightLogger,
  type SupportedBpeEncoding,
  type TokenizerPolicy,
} from "./contextPreflightPolicy.ts";

export * from "./contextPreflightWalker.ts";
export * from "./contextPreflightPolicy.ts";

export const MAX_PRETOKEN_UTF8_BYTES = 256;
export const YIELD_SLICE_MS = 10;
export const YIELD_PRETOKEN_INTERVAL = 2048;

type CacheEntry = {
  encoding: SupportedBpeEncoding;
  includeTools: boolean;
  segments: string[];
  utf8Bytes: number;
  wireUpperBoundEstimate: number;
  tokens: number;
  truncatedAtThreshold: number | null;
};

export interface ContextPreflightCache {
  entries: CacheEntry[];
}

export interface TokenizerLike {
  patStr?: unknown;
  encode: (text: string, allowedSpecial?: string[], disallowedSpecial?: string[]) => number[];
}

export type MeasureTokensResult =
  | {
      status: "ok";
      promptLowerBoundTokens: number;
      utf8Bytes: number;
      wireUpperBoundEstimate: number;
      fastAdmitted: boolean;
      truncatedAtThreshold: number | null;
    }
  | {
      status: "aborted";
    }
  | {
      status: "fail_open";
      reason: FailOpenReason;
    };

export type SingleTargetPreflightResult =
  | {
      outcome: "admit";
      effectiveLimit: number | null;
      promptLowerBoundTokens: number | null;
      wireUpperBoundEstimate: number | null;
      fastAdmitted: boolean;
      admittedViaCompressionAllowance: boolean;
      calibratedExceedsLimit?: boolean;
      policy: TokenizerPolicy;
    }
  | {
      outcome: "reject";
      effectiveLimit: number;
      promptLowerBoundTokens: number;
      wireUpperBoundEstimate: number;
      policy: TokenizerPolicy;
      response: Response;
    }
  | {
      outcome: "aborted";
    }
  | {
      outcome: "fail_open";
      reason: FailOpenReason;
      effectiveLimit: number | null;
      policy: TokenizerPolicy;
    };

const encodingCache = new Map<SupportedBpeEncoding, Tiktoken>();

export function createContextPreflightCache(): ContextPreflightCache {
  return { entries: [] };
}

function getBpeEncoder(encoding: SupportedBpeEncoding): TokenizerLike | null {
  try {
    let enc = encodingCache.get(encoding);
    if (!enc) {
      enc = getEncoding(encoding);
      encodingCache.set(encoding, enc);
    }
    return enc as unknown as TokenizerLike;
  } catch {
    return null;
  }
}

function segmentsMatch(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function lookupCache(
  cache: ContextPreflightCache | null | undefined,
  encoding: SupportedBpeEncoding,
  includeTools: boolean,
  segments: string[],
  neededThreshold: number
): CacheEntry | null {
  if (!cache) return null;
  for (let i = cache.entries.length - 1; i >= 0; i -= 1) {
    const entry = cache.entries[i];
    if (
      entry.encoding === encoding &&
      entry.includeTools === includeTools &&
      segmentsMatch(entry.segments, segments)
    ) {
      if (entry.truncatedAtThreshold === null || entry.truncatedAtThreshold >= neededThreshold) {
        return entry;
      }
    }
  }
  return null;
}

function storeCache(cache: ContextPreflightCache | null | undefined, entry: CacheEntry): void {
  if (!cache) return;
  const idx = cache.entries.findIndex(
    (e) =>
      e.encoding === entry.encoding &&
      e.includeTools === entry.includeTools &&
      segmentsMatch(e.segments, entry.segments)
  );
  if (idx >= 0) {
    cache.entries[idx] = entry;
    return;
  }
  cache.entries.push(entry);
  if (cache.entries.length > 4) cache.entries.shift();
}

interface StreamingCountState {
  tokens: number;
  matches: number;
  sliceStartMs: number;
  truncatedAtThreshold: number | null;
}

type SegmentCountOutcome =
  { status: "continue" } | { status: "aborted" } | { status: "fail_open"; reason: FailOpenReason };

function countPretokenPiece(
  piece: string,
  enc: TokenizerLike,
  memo: Map<string, number>
): number | "oversized" | "encode_error" {
  const cachedLen = memo.get(piece);
  if (cachedLen !== undefined) return cachedLen;
  if (utf8ByteLength(piece) > MAX_PRETOKEN_UTF8_BYTES) return "oversized";
  let pieceLen: number;
  try {
    const encoded = enc.encode(piece, [], []);
    if (!encoded || typeof encoded.length !== "number") return "encode_error";
    pieceLen = encoded.length;
  } catch {
    return "encode_error";
  }
  if (memo.size < 16_384) memo.set(piece, pieceLen);
  return pieceLen;
}

async function yieldEventLoopIfDue(
  state: StreamingCountState,
  nowFn: () => number,
  signal?: AbortSignal | null
): Promise<boolean> {
  const intervalReached = (state.matches & (YIELD_PRETOKEN_INTERVAL - 1)) === 0;
  if (!intervalReached && nowFn() - state.sliceStartMs < YIELD_SLICE_MS) return false;
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (signal?.aborted) {
    incrementPreflightCounter("abortedCount");
    return true;
  }
  state.sliceStartMs = nowFn();
  return false;
}

async function streamCountSegment(args: {
  segment: string;
  enc: TokenizerLike;
  patRegex: RegExp;
  encodingName: SupportedBpeEncoding;
  earlyExitOver: number;
  startMs: number;
  budgetMs: number;
  nowFn: () => number;
  memo: Map<string, number>;
  state: StreamingCountState;
  signal?: AbortSignal | null;
  log?: PreflightLogger | null;
  now?: () => number;
}): Promise<SegmentCountOutcome> {
  const re = args.patRegex;
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(args.segment)) !== null) {
    if (args.signal?.aborted) {
      incrementPreflightCounter("abortedCount");
      return { status: "aborted" };
    }
    if (args.nowFn() - args.startMs > args.budgetMs) {
      logFailOpenRateLimited(
        "time_budget_exceeded",
        `${args.encodingName} exceeded ${args.budgetMs}ms budget`,
        args.log,
        args.now
      );
      return { status: "fail_open", reason: "time_budget_exceeded" };
    }
    const piece = match[0];
    if (!piece) {
      re.lastIndex += 1;
      continue;
    }
    const pieceLen = countPretokenPiece(piece, args.enc, args.memo);
    if (pieceLen === "oversized") {
      logFailOpenRateLimited(
        "oversized_pretoken",
        `${args.encodingName} encountered pretoken > ${MAX_PRETOKEN_UTF8_BYTES} UTF-8 bytes`,
        args.log,
        args.now
      );
      return { status: "fail_open", reason: "oversized_pretoken" };
    }
    if (pieceLen === "encode_error") {
      logFailOpenRateLimited(
        "tokenizer_unavailable",
        `${args.encodingName} encode() threw during streaming preflight`,
        args.log,
        args.now
      );
      return { status: "fail_open", reason: "tokenizer_unavailable" };
    }
    args.state.tokens += pieceLen;
    args.state.matches += 1;
    if (args.state.tokens > args.earlyExitOver) {
      args.state.truncatedAtThreshold = args.earlyExitOver;
      return { status: "continue" };
    }
    if (await yieldEventLoopIfDue(args.state, args.nowFn, args.signal)) {
      return { status: "aborted" };
    }
  }
  return { status: "continue" };
}

function compileEncoderPatRegex(enc: TokenizerLike): RegExp | null {
  try {
    const patStr = enc.patStr;
    if (typeof patStr !== "string" || patStr.length === 0) return null;
    return new RegExp(patStr, "ug");
  } catch {
    return null;
  }
}

function resolveStreamingEncoder(
  encoding: SupportedBpeEncoding,
  encodingOverride: TokenizerLike | null | undefined,
  log?: PreflightLogger | null,
  now?: () => number
): { ok: true; enc: TokenizerLike; patRegex: RegExp } | { ok: false; result: MeasureTokensResult } {
  const enc = encodingOverride !== undefined ? encodingOverride : getBpeEncoder(encoding);
  if (!enc) {
    logFailOpenRateLimited("tokenizer_unavailable", `failed to load ${encoding}`, log, now);
    return { ok: false, result: { status: "fail_open", reason: "tokenizer_unavailable" } };
  }
  const patRegex = compileEncoderPatRegex(enc);
  if (!patRegex) {
    logFailOpenRateLimited(
      "tokenizer_streaming_unsupported",
      `${encoding} missing, throwing, or invalid patStr for non-blocking streaming`,
      log,
      now
    );
    return {
      ok: false,
      result: { status: "fail_open", reason: "tokenizer_streaming_unsupported" },
    };
  }
  return { ok: true, enc, patRegex };
}

async function runStreamingBpeMeasurement(args: {
  extracted: Extract<ReturnType<typeof extractPromptSegments>, { status: "ok" }>;
  enc: TokenizerLike;
  patRegex: RegExp;
  encoding: SupportedBpeEncoding;
  includeTools: boolean;
  earlyExitOver: number;
  timeBudgetMs?: number;
  signal?: AbortSignal | null;
  cache?: ContextPreflightCache | null;
  now?: () => number;
  log?: PreflightLogger | null;
}): Promise<MeasureTokensResult> {
  const nowFn = args.now ?? (() => performance.now());
  const startMs = nowFn();
  const state: StreamingCountState = {
    tokens: 0,
    matches: 0,
    sliceStartMs: startMs,
    truncatedAtThreshold: null,
  };
  const memo = new Map<string, number>();
  const budgetMs = args.timeBudgetMs ?? resolveTimeBudgetMs();

  for (const segment of args.extracted.segments) {
    const step = await streamCountSegment({
      segment,
      enc: args.enc,
      patRegex: args.patRegex,
      encodingName: args.encoding,
      earlyExitOver: args.earlyExitOver,
      startMs,
      budgetMs,
      nowFn,
      memo,
      state,
      signal: args.signal,
      log: args.log,
      now: args.now,
    });
    if (step.status !== "continue") return step;
    if (state.truncatedAtThreshold !== null) break;
  }

  storeCache(args.cache, {
    encoding: args.encoding,
    includeTools: args.includeTools,
    segments: args.extracted.segments,
    utf8Bytes: args.extracted.utf8Bytes,
    wireUpperBoundEstimate: args.extracted.wireUpperBoundEstimate,
    tokens: state.tokens,
    truncatedAtThreshold: state.truncatedAtThreshold,
  });

  return {
    status: "ok",
    promptLowerBoundTokens: state.tokens,
    utf8Bytes: args.extracted.utf8Bytes,
    wireUpperBoundEstimate: args.extracted.wireUpperBoundEstimate,
    fastAdmitted: false,
    truncatedAtThreshold: state.truncatedAtThreshold,
  };
}

export async function measureLowerBoundTokens(options: {
  body: unknown;
  encoding: SupportedBpeEncoding;
  sourceFormat: string;
  includeTools: boolean;
  fastAdmitMaxTokens: number;
  earlyExitOver: number;
  signal?: AbortSignal | null;
  cache?: ContextPreflightCache | null;
  timeBudgetMs?: number;
  now?: () => number;
  log?: PreflightLogger | null;
  encodingOverride?: TokenizerLike | null;
}): Promise<MeasureTokensResult> {
  if (options.signal?.aborted) {
    incrementPreflightCounter("abortedCount");
    return { status: "aborted" };
  }

  const extracted = extractPromptSegments(options.body, {
    sourceFormat: options.sourceFormat,
    includeTools: options.includeTools,
  });
  if (extracted.status === "fail_open") {
    logFailOpenRateLimited(
      extracted.reason,
      `walker aborted (${extracted.reason})`,
      options.log,
      options.now
    );
    return extracted;
  }

  if (extracted.utf8Bytes <= options.fastAdmitMaxTokens) {
    incrementPreflightCounter("fastAdmitCount");
    return {
      status: "ok",
      promptLowerBoundTokens: extracted.utf8Bytes,
      utf8Bytes: extracted.utf8Bytes,
      wireUpperBoundEstimate: extracted.wireUpperBoundEstimate,
      fastAdmitted: true,
      truncatedAtThreshold: null,
    };
  }

  const cached = lookupCache(
    options.cache,
    options.encoding,
    options.includeTools,
    extracted.segments,
    options.earlyExitOver
  );
  if (cached) {
    return {
      status: "ok",
      promptLowerBoundTokens: cached.tokens,
      utf8Bytes: cached.utf8Bytes,
      wireUpperBoundEstimate: cached.wireUpperBoundEstimate,
      fastAdmitted: false,
      truncatedAtThreshold: cached.truncatedAtThreshold,
    };
  }

  const resolved = resolveStreamingEncoder(
    options.encoding,
    options.encodingOverride,
    options.log,
    options.now
  );
  if (!resolved.ok) return resolved.result;

  return runStreamingBpeMeasurement({
    extracted,
    enc: resolved.enc,
    patRegex: resolved.patRegex,
    encoding: options.encoding,
    includeTools: options.includeTools,
    earlyExitOver: options.earlyExitOver,
    timeBudgetMs: options.timeBudgetMs,
    signal: options.signal,
    cache: options.cache,
    now: options.now,
    log: options.log,
  });
}

function finalizeMeasuredPreflightDecision(args: {
  measured: Extract<MeasureTokensResult, { status: "ok" }>;
  policy: Exclude<TokenizerPolicy, { kind: "fail_open" }>;
  effectiveLimit: number;
  strictMax: number;
  activeMax: number;
  allowCompression: boolean;
  stage: "pre_dispatch" | "final_payload";
  sourceFormat: string;
  modelStr: string;
}): SingleTargetPreflightResult {
  const { measured, policy, effectiveLimit, strictMax, activeMax } = args;
  const effectiveEstimate =
    policy.kind === "calibrated_best_effort"
      ? Math.floor(measured.promptLowerBoundTokens * policy.ratio)
      : measured.promptLowerBoundTokens;

  if (policy.kind === "calibrated_best_effort") {
    if (!measured.fastAdmitted) incrementPreflightCounter("exactAdmitCount");
    return {
      outcome: "admit",
      effectiveLimit,
      promptLowerBoundTokens: measured.promptLowerBoundTokens,
      wireUpperBoundEstimate: measured.wireUpperBoundEstimate,
      fastAdmitted: measured.fastAdmitted,
      admittedViaCompressionAllowance: false,
      calibratedExceedsLimit: effectiveEstimate > activeMax,
      policy,
    };
  }

  if (effectiveEstimate > activeMax) {
    incrementPreflightCounter(
      args.stage === "final_payload" ? "finalPayloadRejectCount" : "exactRejectCount"
    );
    return {
      outcome: "reject",
      effectiveLimit,
      promptLowerBoundTokens: measured.promptLowerBoundTokens,
      wireUpperBoundEstimate: measured.wireUpperBoundEstimate,
      policy,
      response: buildContextLengthExceededResponse({
        sourceFormat: args.sourceFormat,
        estimatedTokens: measured.promptLowerBoundTokens,
        effectiveLimit,
        model: args.modelStr,
      }),
    };
  }

  if (!measured.fastAdmitted) incrementPreflightCounter("exactAdmitCount");
  return {
    outcome: "admit",
    effectiveLimit,
    promptLowerBoundTokens: measured.promptLowerBoundTokens,
    wireUpperBoundEstimate: measured.wireUpperBoundEstimate,
    fastAdmitted: measured.fastAdmitted,
    admittedViaCompressionAllowance: args.allowCompression && effectiveEstimate > strictMax,
    policy,
  };
}

function computeTargetEvaluationThresholds(
  effectiveLimit: number,
  policy: Exclude<TokenizerPolicy, { kind: "fail_open" }>,
  safetyFactorInput: number | undefined,
  allowCompression: boolean
): { strictMax: number; activeMax: number; thresholdForEncoding: number } {
  const safetyFactor = resolveSafetyFactor(safetyFactorInput);
  const strictMax = computeMaxAllowedPromptTokens(effectiveLimit, safetyFactor, 1.0);
  const activeMax = allowCompression
    ? computeMaxAllowedPromptTokens(
        effectiveLimit,
        safetyFactor,
        PRE_COMPRESSION_HARD_CAP_MULTIPLIER
      )
    : strictMax;
  const thresholdForEncoding =
    policy.kind === "calibrated_best_effort"
      ? Math.max(0, Math.ceil((activeMax + 1) / policy.ratio) - 1)
      : activeMax;
  return { strictMax, activeMax, thresholdForEncoding };
}

export interface EvaluateSingleTargetPreflightOptions {
  body: unknown;
  modelStr: string;
  resolvedProvider?: string | null;
  resolvedModel?: string | null;
  targetProviderId?: string | null;
  extendedContext?: boolean;
  sourceFormat?: string | null;
  endpointPath?: string | null;
  requestHeaders?: HeaderBag;
  providerSpecificData?: Record<string, unknown> | null;
  stage: "pre_dispatch" | "final_payload";
  wireBodyPrepared?: boolean;
  compressionGuaranteed?: boolean;
  safetyFactor?: number;
  timeBudgetMs?: number;
  signal?: AbortSignal | null;
  cache?: ContextPreflightCache | null;
  now?: () => number;
  log?: PreflightLogger | null;
  encodingOverride?: TokenizerLike | null;
}

function buildLoggedFailOpen(
  reason: FailOpenReason,
  message: string,
  effectiveLimit: number | null,
  policy: TokenizerPolicy,
  log?: PreflightLogger | null,
  now?: () => number
): SingleTargetPreflightResult {
  logFailOpenRateLimited(reason, message, log, now);
  return { outcome: "fail_open", reason, effectiveLimit, policy };
}

export async function evaluateSingleTargetContextPreflight(
  options: EvaluateSingleTargetPreflightOptions
): Promise<SingleTargetPreflightResult> {
  const sourceFormat =
    options.sourceFormat || detectRequestSourceFormat(options.body, options.endpointPath);
  const limitInfo = resolveEffectiveContextLimit({
    modelStr: options.modelStr,
    resolvedProvider: options.resolvedProvider,
    resolvedModel: options.resolvedModel,
    targetProviderId: options.targetProviderId,
    extendedContext: options.extendedContext,
    body: isPlainRecord(options.body) ? options.body : null,
    requestHeaders: options.requestHeaders,
    providerSpecificData: options.providerSpecificData,
  });
  const policy = resolveTokenizerPolicy(limitInfo.effectiveProvider, limitInfo.cleanModel);

  if (limitInfo.effectiveLimit === null) {
    return buildLoggedFailOpen(
      "unknown_limit",
      `unknown context limit for ${limitInfo.effectiveProvider || "unknown"}/${limitInfo.cleanModel}`,
      null,
      policy,
      options.log,
      options.now
    );
  }
  if (policy.kind === "fail_open") {
    return buildLoggedFailOpen(
      "uncalibrated_family",
      `uncalibrated family "${policy.family}" for ${limitInfo.cleanModel}`,
      limitInfo.effectiveLimit,
      policy,
      options.log,
      options.now
    );
  }

  const allowCompression =
    options.stage === "pre_dispatch" && options.compressionGuaranteed === true;
  const { strictMax, activeMax, thresholdForEncoding } = computeTargetEvaluationThresholds(
    limitInfo.effectiveLimit,
    policy,
    options.safetyFactor,
    allowCompression
  );
  const measured = await measureLowerBoundTokens({
    body: options.body,
    encoding: policy.encoding,
    sourceFormat,
    includeTools: options.stage === "final_payload" && options.wireBodyPrepared === true,
    fastAdmitMaxTokens: thresholdForEncoding,
    earlyExitOver: thresholdForEncoding,
    signal: options.signal,
    cache: options.cache,
    timeBudgetMs: options.timeBudgetMs,
    now: options.now,
    log: options.log,
    encodingOverride: options.encodingOverride,
  });
  if (measured.status === "aborted") return { outcome: "aborted" };
  if (measured.status === "fail_open") {
    return {
      outcome: "fail_open",
      reason: measured.reason,
      effectiveLimit: limitInfo.effectiveLimit,
      policy,
    };
  }
  return finalizeMeasuredPreflightDecision({
    measured,
    policy,
    effectiveLimit: limitInfo.effectiveLimit,
    strictMax,
    activeMax,
    allowCompression,
    stage: options.stage,
    sourceFormat,
    modelStr: options.modelStr,
  });
}
