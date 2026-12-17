/**
 * Tokenizer family calibration policy, effective context-limit resolution,
 * format-aware 400 response builders, and rate-limited fail-open metrics
 * for OmniRoute pre-flight context validation.
 */

import {
  getModelContextLimit,
  getResolvedModelContextOverride,
} from "../../src/lib/modelCapabilities";
import { parseModel } from "./model.ts";
import { detectFormatFromEndpoint } from "./provider.ts";
import {
  isClaudeCodeCompatibleProvider,
  modelSupportsContext1mBeta,
} from "./claudeCodeCompatible.ts";
import { getClaudeCodeCompatibleRequestDefaults } from "../../src/lib/providers/requestDefaults";
import { selectBetaFlags } from "../executors/claudeIdentity.ts";
import { sanitizeComboDiagnostics, type ComboDiagnostics } from "../utils/error.ts";
import { isPlainRecord, type FailOpenReason } from "./contextPreflightWalker.ts";

export const LOCAL_CONTEXT_OVERFLOW_ERROR_CODE = "context_length_exceeded" as const;
export const LOCAL_ERROR_HEADER = "X-OmniRoute-Local-Error" as const;
export const CALIBRATION_VERSION = "2026-12-17-v1" as const;
export const BENCHMARK_DOMAINS = [
  "en_prose",
  "ru_transcript",
  "cjk_mixed",
  "ts_code",
  "dense_json",
  "minified_json",
  "numbers_ids",
] as const;

export const DEFAULT_SAFETY_FACTOR = 1.0;
export const MAX_SAFETY_FACTOR = 1.5;
export const DEFAULT_TIME_BUDGET_MS = 500;
export const PRE_COMPRESSION_HARD_CAP_MULTIPLIER = 2.0;
export const FAIL_OPEN_LOG_INTERVAL_MS = 60_000;

export type SupportedBpeEncoding = "o200k_base" | "cl100k_base";

export type TokenizerPolicy =
  | {
      kind: "native_bpe";
      encoding: SupportedBpeEncoding;
      family: string;
      ratio: 1;
    }
  | {
      kind: "calibrated_best_effort";
      encoding: "o200k_base";
      family: string;
      ratio: number;
      calibrationVersion: typeof CALIBRATION_VERSION;
      benchmarkRepo: string;
      benchmarkDomains: readonly string[];
      measuredMinRatio: number;
    }
  | {
      kind: "fail_open";
      family: string;
      reason: "uncalibrated_family";
    };

export type PreflightLogger = {
  debug?: (tag: string, message: string, ...rest: unknown[]) => void;
  info?: (tag: string, message: string, ...rest: unknown[]) => void;
  warn?: (tag: string, message: string, ...rest: unknown[]) => void;
};

export type HeaderBag =
  | Headers
  | Record<string, string | string[] | undefined>
  | { get?: (name: string) => string | null }
  | null
  | undefined;

export interface ContextPreflightMetrics {
  fastAdmitCount: number;
  exactAdmitCount: number;
  exactRejectCount: number;
  finalPayloadRejectCount: number;
  abortedCount: number;
  failOpenMaxDepth: number;
  failOpenMaxNodes: number;
  failOpenOversizedSegment: number;
  failOpenOversizedPretoken: number;
  failOpenTimeBudget: number;
  failOpenStreamingUnsupported: number;
  failOpenTokenizerUnavailable: number;
  failOpenSerializationError: number;
  failOpenUnknownLimit: number;
  failOpenUncalibratedFamily: number;
}

export type EffectiveContextLimitResolution = {
  effectiveProvider: string | null;
  cleanModel: string;
  effectiveLimit: number | null;
  isExtended1m: boolean;
  isOperatorOverride: boolean;
};

const CALIBRATED_FAMILIES: ReadonlyArray<{
  family: string;
  match: (modelLower: string) => boolean;
  ratio: number;
  benchmarkRepo: string;
  measuredMinRatio: number;
}> = [
  {
    family: "minimax",
    match: (m) => m.startsWith("minimax-") || m.startsWith("minimax_"),
    ratio: 0.55,
    benchmarkRepo: "MiniMaxAI/MiniMax-M2.5",
    measuredMinRatio: 0.635,
  },
  {
    family: "deepseek",
    match: (m) => m.startsWith("deepseek-") || m.startsWith("deepseek_"),
    ratio: 0.65,
    benchmarkRepo: "deepseek-ai/DeepSeek-V3",
    measuredMinRatio: 0.746,
  },
  {
    family: "qwen",
    match: (m) => m.startsWith("qwen"),
    ratio: 0.74,
    benchmarkRepo: "Qwen/Qwen3-32B",
    measuredMinRatio: 0.825,
  },
  {
    family: "glm",
    match: (m) => m.startsWith("glm-") || m.startsWith("glm4"),
    ratio: 0.75,
    benchmarkRepo: "THUDM/GLM-4-9B-0414",
    measuredMinRatio: 0.841,
  },
  {
    family: "llama3",
    match: (m) =>
      m.startsWith("llama-3") ||
      m.startsWith("llama-4") ||
      m.startsWith("llama3") ||
      m.startsWith("llama4") ||
      m.startsWith("meta-llama-3") ||
      m.startsWith("meta-llama-4"),
    ratio: 0.85,
    benchmarkRepo: "NousResearch/Meta-Llama-3-8B",
    measuredMinRatio: 0.974,
  },
  {
    family: "mistral",
    match: (m) => m.startsWith("mistral") || m.startsWith("codestral") || m.startsWith("pixtral"),
    ratio: 0.9,
    benchmarkRepo: "mistralai/Mistral-Small-24B-Instruct-2501",
    measuredMinRatio: 1.013,
  },
];

const failOpenLogState = new Map<FailOpenReason, { lastLoggedAt: number; suppressed: number }>();

function createEmptyMetrics(): ContextPreflightMetrics {
  return {
    fastAdmitCount: 0,
    exactAdmitCount: 0,
    exactRejectCount: 0,
    finalPayloadRejectCount: 0,
    abortedCount: 0,
    failOpenMaxDepth: 0,
    failOpenMaxNodes: 0,
    failOpenOversizedSegment: 0,
    failOpenOversizedPretoken: 0,
    failOpenTimeBudget: 0,
    failOpenStreamingUnsupported: 0,
    failOpenTokenizerUnavailable: 0,
    failOpenSerializationError: 0,
    failOpenUnknownLimit: 0,
    failOpenUncalibratedFamily: 0,
  };
}

const metrics: ContextPreflightMetrics = createEmptyMetrics();

export function getContextPreflightMetrics(): ContextPreflightMetrics {
  return { ...metrics };
}

export function resetContextPreflightStateForTests(): void {
  Object.assign(metrics, createEmptyMetrics());
  failOpenLogState.clear();
}

export function incrementPreflightCounter(
  key:
    | "fastAdmitCount"
    | "exactAdmitCount"
    | "exactRejectCount"
    | "finalPayloadRejectCount"
    | "abortedCount"
): void {
  metrics[key] += 1;
}

function recordFailOpenMetric(reason: FailOpenReason): void {
  switch (reason) {
    case "max_depth_exceeded":
      metrics.failOpenMaxDepth += 1;
      break;
    case "max_nodes_exceeded":
      metrics.failOpenMaxNodes += 1;
      break;
    case "oversized_coalesced_segment":
      metrics.failOpenOversizedSegment += 1;
      break;
    case "oversized_pretoken":
      metrics.failOpenOversizedPretoken += 1;
      break;
    case "time_budget_exceeded":
      metrics.failOpenTimeBudget += 1;
      break;
    case "tokenizer_streaming_unsupported":
      metrics.failOpenStreamingUnsupported += 1;
      break;
    case "tokenizer_unavailable":
      metrics.failOpenTokenizerUnavailable += 1;
      break;
    case "serialization_error":
      metrics.failOpenSerializationError += 1;
      break;
    case "unknown_limit":
      metrics.failOpenUnknownLimit += 1;
      break;
    case "uncalibrated_family":
      metrics.failOpenUncalibratedFamily += 1;
      break;
  }
}

export function logFailOpenRateLimited(
  reason: FailOpenReason,
  detail: string,
  log?: PreflightLogger | null,
  now: () => number = Date.now
): void {
  recordFailOpenMetric(reason);
  if (!log?.warn) return;
  const ts = now();
  const state = failOpenLogState.get(reason);
  if (!state) {
    failOpenLogState.set(reason, { lastLoggedAt: ts, suppressed: 0 });
    log.warn("CONTEXT_PREFLIGHT", `fail-open (${reason}): ${detail}`);
    return;
  }
  if (ts - state.lastLoggedAt < FAIL_OPEN_LOG_INTERVAL_MS) {
    state.suppressed += 1;
    return;
  }
  const suppressed = state.suppressed;
  state.lastLoggedAt = ts;
  state.suppressed = 0;
  const suffix = suppressed > 0 ? ` (suppressed ${suppressed} similar events in last 60s)` : "";
  log.warn("CONTEXT_PREFLIGHT", `fail-open (${reason}): ${detail}${suffix}`);
}

export function resolveSafetyFactor(
  override: number | string | null | undefined = process.env
    .OMNIROUTE_CONTEXT_PREFLIGHT_SAFETY_FACTOR
): number {
  if (override === undefined || override === null || override === "") {
    return DEFAULT_SAFETY_FACTOR;
  }
  const parsed = Number(override);
  if (!Number.isFinite(parsed) || parsed < DEFAULT_SAFETY_FACTOR) {
    return DEFAULT_SAFETY_FACTOR;
  }
  return Math.min(parsed, MAX_SAFETY_FACTOR);
}

export function resolveTimeBudgetMs(
  override: number | string | null | undefined = process.env.OMNIROUTE_CONTEXT_PREFLIGHT_BUDGET_MS
): number {
  if (override === undefined || override === null || override === "") {
    return DEFAULT_TIME_BUDGET_MS;
  }
  const parsed = Number(override);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TIME_BUDGET_MS;
  }
  return parsed;
}

function lookupHeaderInRecord(record: Record<string, unknown>, target: string): string | null {
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() !== target) continue;
    if (typeof v === "string") return v;
    if (Array.isArray(v)) {
      return v.filter((item): item is string => typeof item === "string").join(",");
    }
  }
  return null;
}

export function getHeaderValueCaseInsensitive(headers: HeaderBag, name: string): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  if (typeof (headers as { get?: unknown }).get === "function") {
    const getter = headers as { get: (n: string) => string | null };
    const val = getter.get(name) ?? getter.get(target);
    return typeof val === "string" ? val : null;
  }
  if (typeof headers === "object") {
    return lookupHeaderInRecord(headers as Record<string, unknown>, target);
  }
  return null;
}

function hasClientContext1mBetaHeader(clientBeta: string | null): boolean {
  if (!clientBeta) return false;
  return clientBeta
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .some((part) => part.startsWith("context-1m-"));
}

function normalizeModelLeafForFamily(cleanModel: string): string {
  const trimmed = cleanModel.trim().toLowerCase();
  const withoutBracket = trimmed.replace(/\[[^\]]+\]$/, "");
  const slashIdx = withoutBracket.lastIndexOf("/");
  return slashIdx >= 0 ? withoutBracket.slice(slashIdx + 1) : withoutBracket;
}

function isO200kBaseModel(leaf: string): boolean {
  return (
    leaf.startsWith("gpt-4o") ||
    leaf.startsWith("gpt-4.1") ||
    leaf.startsWith("gpt-5") ||
    leaf.startsWith("gpt-6") ||
    leaf.startsWith("chatgpt-4o") ||
    leaf.startsWith("codex") ||
    /^o[134](?:$|-)/.test(leaf)
  );
}

function isCl100kBaseModel(leaf: string): boolean {
  return (
    leaf === "gpt-4" ||
    leaf.startsWith("gpt-4-0314") ||
    leaf.startsWith("gpt-4-0613") ||
    leaf.startsWith("gpt-4-32k") ||
    leaf.startsWith("gpt-4-turbo") ||
    leaf.startsWith("gpt-4-1106") ||
    leaf.startsWith("gpt-4-0125") ||
    leaf.startsWith("gpt-4-vision") ||
    leaf.startsWith("gpt-3.5-turbo")
  );
}

export function resolveTokenizerPolicy(
  _provider: string | null | undefined,
  cleanModel: string | null | undefined
): TokenizerPolicy {
  const leaf = normalizeModelLeafForFamily(String(cleanModel || ""));
  if (!leaf) {
    return { kind: "fail_open", family: "unknown", reason: "uncalibrated_family" };
  }
  if (isO200kBaseModel(leaf)) {
    return { kind: "native_bpe", encoding: "o200k_base", family: "openai-o200k", ratio: 1 };
  }
  if (isCl100kBaseModel(leaf)) {
    return { kind: "native_bpe", encoding: "cl100k_base", family: "openai-cl100k", ratio: 1 };
  }
  for (const entry of CALIBRATED_FAMILIES) {
    if (entry.match(leaf)) {
      return {
        kind: "calibrated_best_effort",
        encoding: "o200k_base",
        family: entry.family,
        ratio: entry.ratio,
        calibrationVersion: CALIBRATION_VERSION,
        benchmarkRepo: entry.benchmarkRepo,
        benchmarkDomains: BENCHMARK_DOMAINS,
        measuredMinRatio: entry.measuredMinRatio,
      };
    }
  }
  return {
    kind: "fail_open",
    family: leaf.split("-")[0] || "unknown",
    reason: "uncalibrated_family",
  };
}

function resolveEffectiveProviderId(
  modelStr: string,
  baseProvider: string | null,
  targetProviderId: string | null
): string | null {
  if (!targetProviderId) return baseProvider;
  if (!baseProvider || targetProviderId === baseProvider) return baseProvider ?? targetProviderId;
  if (modelStr.startsWith(`${targetProviderId}/`)) return baseProvider;
  return targetProviderId;
}

function shouldRaiseLimitTo1m(args: {
  effectiveProvider: string | null;
  cleanModel: string;
  extendedContext: boolean;
  body?: Record<string, unknown> | null;
  requestHeaders?: HeaderBag;
  providerSpecificData?: Record<string, unknown> | null;
}): boolean {
  const isCcCompat = isClaudeCodeCompatibleProvider(args.effectiveProvider);
  if (isCcCompat) {
    const ccDefaults = getClaudeCodeCompatibleRequestDefaults(
      args.providerSpecificData ?? undefined
    );
    return ccDefaults.context1m === true;
  }
  if (args.extendedContext && modelSupportsContext1mBeta(args.cleanModel)) {
    return true;
  }
  const clientBeta = getHeaderValueCaseInsensitive(args.requestHeaders, "anthropic-beta");
  if (args.effectiveProvider === "claude") {
    const selectedFlags = selectBetaFlags(args.body ?? null, args.cleanModel, clientBeta);
    if (hasClientContext1mBetaHeader(selectedFlags)) return true;
  }
  const isAnthropicFamily =
    args.effectiveProvider === "claude" || args.effectiveProvider === "anthropic";
  return (
    isAnthropicFamily &&
    hasClientContext1mBetaHeader(clientBeta) &&
    modelSupportsContext1mBeta(args.cleanModel)
  );
}

function lookupCatalogAndOverrideLimits(
  effectiveProvider: string | null,
  cleanModel: string
): { overrideLimit: number | null; baseLimit: number | null } {
  const query = effectiveProvider ? { provider: effectiveProvider, model: cleanModel } : cleanModel;
  const overrideRaw = getResolvedModelContextOverride(query);
  const overrideLimit = overrideRaw !== null && overrideRaw > 0 ? overrideRaw : null;
  const catalogRaw = getModelContextLimit(query);
  const baseLimit = typeof catalogRaw === "number" && catalogRaw > 0 ? catalogRaw : null;
  return { overrideLimit, baseLimit };
}

export function resolveEffectiveContextLimit(input: {
  modelStr: string;
  resolvedProvider?: string | null;
  resolvedModel?: string | null;
  targetProviderId?: string | null;
  extendedContext?: boolean;
  body?: Record<string, unknown> | null;
  requestHeaders?: HeaderBag;
  providerSpecificData?: Record<string, unknown> | null;
}): EffectiveContextLimitResolution {
  const parsed = parseModel(input.modelStr);
  const cleanModel = (input.resolvedModel || parsed.model || input.modelStr).trim();
  const baseProvider =
    (input.resolvedProvider || parsed.provider || parsed.providerAlias || null)?.trim() || null;
  const effectiveProvider = resolveEffectiveProviderId(
    input.modelStr,
    baseProvider,
    input.targetProviderId?.trim() || null
  );
  const { overrideLimit, baseLimit } = lookupCatalogAndOverrideLimits(
    effectiveProvider,
    cleanModel
  );
  if (overrideLimit !== null) {
    return {
      effectiveProvider,
      cleanModel,
      effectiveLimit: overrideLimit,
      isExtended1m: false,
      isOperatorOverride: true,
    };
  }
  if (baseLimit === null) {
    return {
      effectiveProvider,
      cleanModel,
      effectiveLimit: null,
      isExtended1m: false,
      isOperatorOverride: false,
    };
  }

  const isExtended1m = shouldRaiseLimitTo1m({
    effectiveProvider,
    cleanModel,
    extendedContext: input.extendedContext === true || parsed.extendedContext === true,
    body: input.body,
    requestHeaders: input.requestHeaders,
    providerSpecificData: input.providerSpecificData,
  });

  return {
    effectiveProvider,
    cleanModel,
    effectiveLimit: isExtended1m ? Math.max(baseLimit, 1_000_000) : baseLimit,
    isExtended1m,
    isOperatorOverride: false,
  };
}

export function computeMaxAllowedPromptTokens(
  effectiveLimit: number,
  safetyFactor: number,
  compressionMultiplier = 1.0
): number {
  const safeFactor = Math.max(DEFAULT_SAFETY_FACTOR, safetyFactor);
  const multiplier = Math.max(1.0, compressionMultiplier);
  return Math.floor((effectiveLimit * multiplier) / safeFactor);
}

export function detectRequestSourceFormat(body: unknown, endpointPath?: string | null): string {
  return detectFormatFromEndpoint(
    (isPlainRecord(body) ? body : {}) as Record<string, unknown>,
    endpointPath || ""
  );
}

function formatComboDiagHeaders(safe: ComboDiagnostics): Record<string, string> {
  const excludedHeader = safe.excluded
    .map((e) => `${e.provider}${e.model ? `/${e.model}` : ""}:${e.reason}`)
    .join(",")
    .slice(0, 900);
  return {
    "x-omniroute-combo-pool-size": String(safe.poolSize),
    "x-omniroute-combo-attempted": String(safe.attempted),
    "x-omniroute-combo-excluded": excludedHeader,
    "x-omniroute-combo-terminal-reason": safe.terminalReason.slice(0, 200),
  };
}

export function buildContextLengthExceededResponse(input: {
  sourceFormat: string;
  estimatedTokens: number;
  effectiveLimit: number;
  model?: string | null;
  comboDiagnostics?: ComboDiagnostics | null;
}): Response {
  const safeDiag = input.comboDiagnostics ? sanitizeComboDiagnostics(input.comboDiagnostics) : null;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    [LOCAL_ERROR_HEADER]: LOCAL_CONTEXT_OVERFLOW_ERROR_CODE,
    ...(safeDiag ? formatComboDiagHeaders(safeDiag) : {}),
  };

  const detail = `estimated at least ${input.estimatedTokens} prompt tokens, limit is ${input.effectiveLimit}`;
  if (input.sourceFormat === "claude") {
    return new Response(
      JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: `prompt is too long: input exceeds the context window of this model (${detail}).`,
        },
      }),
      { status: 400, headers }
    );
  }

  const body: Record<string, unknown> = {
    error: {
      message: `Your input exceeds the context window of this model (${detail}).`,
      type: "invalid_request_error",
      code: LOCAL_CONTEXT_OVERFLOW_ERROR_CODE,
    },
  };
  if (safeDiag) body.diagnostics = safeDiag;
  return new Response(JSON.stringify(body), { status: 400, headers });
}

export function isContextLengthExceededResponse(response: Response | null | undefined): boolean {
  if (!response) return false;
  return (
    response.status === 400 &&
    response.headers.get(LOCAL_ERROR_HEADER) === LOCAL_CONTEXT_OVERFLOW_ERROR_CODE
  );
}

export async function attachComboDiagnosticsToContextRejection(
  response: Response,
  diagnostics: ComboDiagnostics,
  sourceFormat: string
): Promise<Response> {
  const safe = sanitizeComboDiagnostics(diagnostics);
  const headers = new Headers(response.headers);
  headers.set("Content-Type", "application/json");
  headers.set(LOCAL_ERROR_HEADER, LOCAL_CONTEXT_OVERFLOW_ERROR_CODE);
  for (const [k, v] of Object.entries(formatComboDiagHeaders(safe))) {
    headers.set(k, v);
  }

  let text = "";
  try {
    text = await response.clone().text();
  } catch {
    text = "";
  }

  if (sourceFormat === "claude") {
    return new Response(
      text ||
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "prompt is too long: input exceeds the context window of this model.",
          },
        }),
      { status: 400, headers }
    );
  }

  try {
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    parsed.diagnostics = safe;
    return new Response(JSON.stringify(parsed), { status: 400, headers });
  } catch {
    return new Response(text, { status: 400, headers });
  }
}
