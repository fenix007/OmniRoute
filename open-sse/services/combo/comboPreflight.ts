/**
 * Shared combo pre-flight context validation & rejection bookkeeping.
 *
 * Extracted out of combo.ts so `handleComboChat`, `handleRoundRobinCombo`,
 * `executeRuntimeUnitCombo`, and session-pinned model checks all share a
 * single preparation & terminal-error path while keeping combo.ts under its
 * frozen file-size baseline.
 */

import {
  attachComboDiagnosticsToContextRejection,
  buildContextLengthExceededResponse,
  computeMaxAllowedPromptTokens,
  createContextPreflightCache,
  detectRequestSourceFormat,
  evaluateSingleTargetContextPreflight,
  isContextLengthExceededResponse,
  measureLowerBoundTokens,
  PRE_COMPRESSION_HARD_CAP_MULTIPLIER,
  resolveEffectiveContextLimit,
  resolveSafetyFactor,
  resolveTokenizerPolicy,
  type ContextPreflightCache,
  type HeaderBag,
  type SupportedBpeEncoding,
  type TokenizerLike,
} from "../contextPreflight.ts";
import {
  createErrorResult,
  errorResponse,
  type ComboDiagnostics,
  type ComboExclusion,
} from "../../utils/error.ts";
import { filterTargetsByRequestCompatibility } from "./comboStructure.ts";
import { applyContextRequirements, type ContextRequirements } from "./contextRequirements.ts";
import {
  hasCompressibleMessages,
  resolveGuaranteedCompressionForTarget,
} from "./comboCompressionPreflight.ts";
import type {
  ComboLike,
  ComboLogger,
  CompressionResolutionDeps,
  ResolvedComboTarget,
} from "./types.ts";

export type { CompressionResolutionDeps };
export { hasCompressibleMessages, resolveGuaranteedCompressionForTarget };

export type ComboContextPreflightFilterResult<T extends ResolvedComboTarget = ResolvedComboTarget> =
  | {
      kind: "ok";
      targets: T[];
      excluded: ComboExclusion[];
    }
  | {
      kind: "rejected";
      targets: [];
      excluded: ComboExclusion[];
      response: Response;
    }
  | {
      kind: "aborted";
      targets: [];
      excluded: ComboExclusion[];
      response: Response;
    };

interface EvaluatedComboTargetMeta<T extends ResolvedComboTarget> {
  target: T;
  limitInfo: ReturnType<typeof resolveEffectiveContextLimit>;
  policy: ReturnType<typeof resolveTokenizerPolicy>;
  compressionGuaranteed: boolean;
}

async function resolveComboTargetsMeta<T extends ResolvedComboTarget>(
  targets: T[],
  body: Record<string, unknown>,
  options: {
    combo?: ComboLike | null;
    requestHeaders?: HeaderBag;
    compressionDeps?: CompressionResolutionDeps | null;
  }
): Promise<Array<EvaluatedComboTargetMeta<T>>> {
  return Promise.all(
    targets.map(async (target) => {
      const limitInfo = resolveEffectiveContextLimit({
        modelStr: target.modelStr,
        resolvedProvider: target.provider,
        targetProviderId: target.providerId,
        body,
        requestHeaders: options.requestHeaders,
      });
      const policy = resolveTokenizerPolicy(limitInfo.effectiveProvider, limitInfo.cleanModel);
      const compressionGuaranteed =
        limitInfo.effectiveLimit !== null && policy.kind !== "fail_open"
          ? await resolveGuaranteedCompressionForTarget({
              body,
              provider: limitInfo.effectiveProvider || target.provider || "unknown",
              model: limitInfo.cleanModel,
              comboName: options.combo?.name ?? null,
              combo: options.combo ?? null,
              requestHeaders: options.requestHeaders,
              modelContextLimit: limitInfo.effectiveLimit,
              compressionDeps: options.compressionDeps,
            })
          : false;
      return { target, limitInfo, policy, compressionGuaranteed };
    })
  );
}

function collectEncodingThresholds<T extends ResolvedComboTarget>(
  targetMeta: Array<EvaluatedComboTargetMeta<T>>,
  safetyFactor: number
): Map<SupportedBpeEncoding, { min: number; max: number }> {
  const ranges = new Map<SupportedBpeEncoding, { min: number; max: number }>();
  for (const meta of targetMeta) {
    if (meta.limitInfo.effectiveLimit === null || meta.policy.kind === "fail_open") continue;
    const activeMax = computeMaxAllowedPromptTokens(
      meta.limitInfo.effectiveLimit,
      safetyFactor,
      meta.compressionGuaranteed ? PRE_COMPRESSION_HARD_CAP_MULTIPLIER : 1.0
    );
    const encThreshold =
      meta.policy.kind === "calibrated_best_effort"
        ? Math.max(0, Math.ceil((activeMax + 1) / meta.policy.ratio) - 1)
        : activeMax;
    const prev = ranges.get(meta.policy.encoding);
    if (!prev) {
      ranges.set(meta.policy.encoding, { min: encThreshold, max: encThreshold });
    } else {
      prev.min = Math.min(prev.min, encThreshold);
      prev.max = Math.max(prev.max, encThreshold);
    }
  }
  return ranges;
}

async function warmEncodingPreflightCaches(args: {
  ranges: Map<SupportedBpeEncoding, { min: number; max: number }>;
  body: Record<string, unknown>;
  sourceFormat: string;
  cache: ContextPreflightCache;
  signal?: AbortSignal | null;
  timeBudgetMs?: number;
  now?: () => number;
  log?: ComboLogger | null;
  encodingOverride?: TokenizerLike | null;
}): Promise<boolean> {
  for (const [encoding, range] of args.ranges.entries()) {
    const warm = await measureLowerBoundTokens({
      body: args.body,
      encoding,
      sourceFormat: args.sourceFormat,
      includeTools: false,
      fastAdmitMaxTokens: range.min,
      earlyExitOver: range.max,
      signal: args.signal,
      cache: args.cache,
      timeBudgetMs: args.timeBudgetMs,
      now: args.now,
      log: args.log,
      encodingOverride: args.encodingOverride,
    });
    if (warm.status === "aborted") return false;
  }
  return true;
}

function buildComboPreflightOutcome<T extends ResolvedComboTarget>(args: {
  totalTargets: number;
  keptPrimary: T[];
  deprioritizedCalibrated: T[];
  excluded: ComboExclusion[];
  rejectedEstimate: number;
  maxRejectedLimit: number;
  sourceFormat: string;
  comboName: string | null;
  log?: ComboLogger | null;
}): ComboContextPreflightFilterResult<T> {
  const surviving = [...args.keptPrimary, ...args.deprioritizedCalibrated];
  if (args.excluded.length > 0 && surviving.length > 0) {
    args.log?.info?.(
      "COMBO",
      `Context preflight skipped ${args.excluded.length}/${args.totalTargets} undersized target(s): ${args.excluded
        .map((e) => e.model || e.provider)
        .join(", ")}`
    );
  }
  if (args.totalTargets > 0 && surviving.length === 0) {
    const diagnostics: ComboDiagnostics = {
      poolSize: args.totalTargets,
      attempted: 0,
      excluded: args.excluded,
      attemptOrder: [],
      terminalReason: "context_length_exceeded",
    };
    return {
      kind: "rejected",
      targets: [],
      excluded: args.excluded,
      response: buildContextLengthExceededResponse({
        sourceFormat: args.sourceFormat,
        estimatedTokens: args.rejectedEstimate,
        effectiveLimit: args.maxRejectedLimit,
        model: args.comboName,
        comboDiagnostics: diagnostics,
      }),
    };
  }
  return { kind: "ok", targets: surviving, excluded: args.excluded };
}

/**
 * Filter combo targets pre-clone at `stage: "pre_dispatch"` (`includeTools: false`):
 * - Drops `native_bpe` targets proven over their limit (or 2.0x hard cap when compression guaranteed).
 * - Deprioritizes `calibrated_best_effort` targets exceeding their calibrated limit to the tail
 *   (NEVER drops them, NEVER triggers terminal local 400).
 * - Preserves `fail_open` targets in original order.
 * - Pre-warms the shared request cache up to the max threshold per BPE encoding so multi-target
 *   combos tokenize the body at most once per encoding.
 */
async function evaluateAndPartitionComboTargets<T extends ResolvedComboTarget>(args: {
  targetMeta: Array<EvaluatedComboTargetMeta<T>>;
  body: Record<string, unknown>;
  sourceFormat: string;
  safetyFactor: number;
  cache: ContextPreflightCache;
  endpointPath?: string | null;
  requestHeaders?: HeaderBag;
  timeBudgetMs?: number;
  signal?: AbortSignal | null;
  now?: () => number;
  log?: ComboLogger | null;
  encodingOverride?: TokenizerLike | null;
}): Promise<
  | { aborted: true; excluded: ComboExclusion[] }
  | {
      aborted: false;
      keptPrimary: T[];
      deprioritizedCalibrated: T[];
      excluded: ComboExclusion[];
      maxRejectedLimit: number;
      rejectedEstimate: number;
    }
> {
  const keptPrimary: T[] = [];
  const deprioritizedCalibrated: T[] = [];
  const excluded: ComboExclusion[] = [];
  let maxRejectedLimit = 0;
  let rejectedEstimate = 0;

  for (const meta of args.targetMeta) {
    const res = await evaluateSingleTargetContextPreflight({
      body: args.body,
      modelStr: meta.target.modelStr,
      resolvedProvider: meta.target.provider,
      targetProviderId: meta.target.providerId,
      sourceFormat: args.sourceFormat,
      endpointPath: args.endpointPath,
      requestHeaders: args.requestHeaders,
      stage: "pre_dispatch",
      compressionGuaranteed: meta.compressionGuaranteed,
      safetyFactor: args.safetyFactor,
      timeBudgetMs: args.timeBudgetMs,
      signal: args.signal,
      cache: args.cache,
      now: args.now,
      log: args.log,
      encodingOverride: args.encodingOverride,
    });
    if (res.outcome === "aborted") return { aborted: true, excluded };
    if (res.outcome === "reject") {
      excluded.push({
        provider: meta.limitInfo.effectiveProvider || meta.target.provider || "unknown",
        model: meta.target.modelStr,
        reason: "context_length_exceeded",
      });
      maxRejectedLimit = Math.max(maxRejectedLimit, res.effectiveLimit);
      rejectedEstimate = Math.max(rejectedEstimate, res.promptLowerBoundTokens);
      continue;
    }
    if (res.outcome === "admit" && res.calibratedExceedsLimit) {
      deprioritizedCalibrated.push(meta.target);
    } else {
      keptPrimary.push(meta.target);
    }
  }
  return {
    aborted: false,
    keptPrimary,
    deprioritizedCalibrated,
    excluded,
    maxRejectedLimit,
    rejectedEstimate,
  };
}

export async function filterComboTargetsByContextPreflight<T extends ResolvedComboTarget>(options: {
  targets: T[];
  body: Record<string, unknown>;
  combo?: ComboLike | null;
  log?: ComboLogger | null;
  requestHeaders?: HeaderBag;
  endpointPath?: string | null;
  signal?: AbortSignal | null;
  preflightCache?: ContextPreflightCache | null;
  safetyFactor?: number;
  timeBudgetMs?: number;
  now?: () => number;
  compressionDeps?: CompressionResolutionDeps | null;
  encodingOverride?: TokenizerLike | null;
}): Promise<ComboContextPreflightFilterResult<T>> {
  const { targets, body } = options;
  if (targets.length === 0) return { kind: "ok", targets: [], excluded: [] };

  const sourceFormat = detectRequestSourceFormat(body, options.endpointPath);
  const cache = options.preflightCache ?? createContextPreflightCache();
  const safetyFactor = resolveSafetyFactor(options.safetyFactor);

  const targetMeta = await resolveComboTargetsMeta(targets, body, options);
  const ranges = collectEncodingThresholds(targetMeta, safetyFactor);
  const warmed = await warmEncodingPreflightCaches({
    ranges,
    body,
    sourceFormat,
    cache,
    signal: options.signal,
    timeBudgetMs: options.timeBudgetMs,
    now: options.now,
    log: options.log,
    encodingOverride: options.encodingOverride,
  });
  if (!warmed) {
    return {
      kind: "aborted",
      targets: [],
      excluded: [],
      response: errorResponse(499, "Client disconnected"),
    };
  }

  const partitioned = await evaluateAndPartitionComboTargets({
    targetMeta,
    body,
    sourceFormat,
    safetyFactor,
    cache,
    endpointPath: options.endpointPath,
    requestHeaders: options.requestHeaders,
    timeBudgetMs: options.timeBudgetMs,
    signal: options.signal,
    now: options.now,
    log: options.log,
    encodingOverride: options.encodingOverride,
  });
  if (partitioned.aborted) {
    return {
      kind: "aborted",
      targets: [],
      excluded: partitioned.excluded,
      response: errorResponse(499, "Client disconnected"),
    };
  }

  return buildComboPreflightOutcome({
    totalTargets: targets.length,
    ...partitioned,
    sourceFormat,
    comboName: options.combo?.name ?? null,
    log: options.log,
  });
}

/**
 * Shared target-preparation step replacing duplicated compatibility + context
 * requirements + pre-flight blocks in `handleComboChat` and `handleRoundRobinCombo`.
 */
export async function prepareComboTargetsForRequest<T extends ResolvedComboTarget>(options: {
  targets: T[];
  body: Record<string, unknown>;
  combo: ComboLike;
  log: ComboLogger;
  label?: string;
  contextRequirements?: ContextRequirements;
  requestHeaders?: HeaderBag;
  endpointPath?: string | null;
  signal?: AbortSignal | null;
  preflightCache?: ContextPreflightCache | null;
  compressionDeps?: CompressionResolutionDeps | null;
}): Promise<{ targets: T[]; earlyResponse: Response | null; preflightExcluded: ComboExclusion[] }> {
  const hadTargets = options.targets.length > 0;
  let targets = filterTargetsByRequestCompatibility(
    options.targets,
    options.body,
    options.log,
    options.label
  ) as T[];
  if (hadTargets && targets.length === 0) {
    return {
      targets: [],
      earlyResponse: createErrorResult(
        400,
        "No combo target supports the request's output or capabilities",
        null,
        "no_compatible_target"
      ).response,
      preflightExcluded: [],
    };
  }
  if (options.contextRequirements) {
    targets = applyContextRequirements(targets, options.contextRequirements, options.log) as T[];
  }
  const preflight = await filterComboTargetsByContextPreflight({
    targets,
    body: options.body,
    combo: options.combo,
    log: options.log,
    requestHeaders: options.requestHeaders,
    endpointPath: options.endpointPath,
    signal: options.signal,
    preflightCache: options.preflightCache,
    compressionDeps: options.compressionDeps,
  });
  if (preflight.kind === "rejected" || preflight.kind === "aborted") {
    return {
      targets: [],
      earlyResponse: preflight.response,
      preflightExcluded: preflight.excluded,
    };
  }
  return {
    targets: preflight.targets,
    earlyResponse: null,
    preflightExcluded: preflight.excluded,
  };
}

export async function isPinnedModelContextCompatible(options: {
  modelStr: string;
  body: Record<string, unknown>;
  combo?: ComboLike | null;
  requestHeaders?: HeaderBag;
  endpointPath?: string | null;
  signal?: AbortSignal | null;
  preflightCache?: ContextPreflightCache | null;
  compressionDeps?: CompressionResolutionDeps | null;
  log?: ComboLogger | null;
}): Promise<{ compatible: boolean; abortResponse?: Response }> {
  const limitInfo = resolveEffectiveContextLimit({
    modelStr: options.modelStr,
    body: options.body,
    requestHeaders: options.requestHeaders,
  });
  const compressionGuaranteed =
    limitInfo.effectiveLimit !== null
      ? await resolveGuaranteedCompressionForTarget({
          body: options.body,
          provider: limitInfo.effectiveProvider || "unknown",
          model: limitInfo.cleanModel,
          comboName: options.combo?.name ?? null,
          combo: options.combo ?? null,
          requestHeaders: options.requestHeaders,
          modelContextLimit: limitInfo.effectiveLimit,
          compressionDeps: options.compressionDeps ?? null,
        })
      : false;
  const res = await evaluateSingleTargetContextPreflight({
    body: options.body,
    modelStr: options.modelStr,
    endpointPath: options.endpointPath,
    requestHeaders: options.requestHeaders,
    stage: "pre_dispatch",
    compressionGuaranteed,
    signal: options.signal,
    cache: options.preflightCache,
    log: options.log,
  });
  if (res.outcome === "aborted") {
    return { compatible: false, abortResponse: errorResponse(499, "Client disconnected") };
  }
  return { compatible: res.outcome !== "reject" };
}

/**
 * Tracks local context-length rejections across combo targets separately from
 * real upstream/infrastructure failures so:
 * - Pure local context exhaustion preserves the exact format-aware 400 + `X-OmniRoute-Local-Error`
 * - Mixed failures (e.g. local 400 + upstream 503) never mask the infrastructure 503 with 400.
 */
export interface ComboContextRejectionTracker {
  recordContextRejection: (
    response: Response,
    provider: string,
    modelStr: string,
    targetKey?: string | number
  ) => void;
  recordNonContextFailure: () => void;
  hasOnlyContextRejections: (
    expectedTargetCount?: number,
    hasExternalErrorOrSkip?: boolean
  ) => boolean;
  getExcluded: () => ComboExclusion[];
  resolveExhaustedResponse: (args: {
    sourceFormat: string;
    buildDiagnostics: (terminalReason: string) => ComboDiagnostics;
    expectedTargetCount?: number;
    hasExternalErrorOrSkip?: boolean;
  }) => Promise<Response | null>;
}

export function createComboContextRejectionTracker(): ComboContextRejectionTracker {
  let contextRejectionCount = 0;
  let nonContextFailureCount = 0;
  let lastContextResponse: Response | null = null;
  const rejectedKeys = new Set<string>();
  const excluded: ComboExclusion[] = [];

  const isPureContextExhaustion = (
    expectedTargetCount?: number,
    hasExternalErrorOrSkip?: boolean
  ): boolean => {
    if (contextRejectionCount === 0 || nonContextFailureCount > 0 || lastContextResponse === null) {
      return false;
    }
    if (hasExternalErrorOrSkip) return false;
    if (typeof expectedTargetCount === "number" && expectedTargetCount > 0) {
      return rejectedKeys.size >= expectedTargetCount;
    }
    return true;
  };

  return {
    recordContextRejection(response: Response, provider: string, modelStr: string, targetKey?) {
      contextRejectionCount += 1;
      lastContextResponse = response;
      const key =
        targetKey !== undefined
          ? String(targetKey)
          : `${provider || "unknown"}:${modelStr}:${contextRejectionCount}`;
      if (!rejectedKeys.has(key)) {
        rejectedKeys.add(key);
        excluded.push({
          provider: provider || "unknown",
          model: modelStr,
          reason: "context_length_exceeded",
        });
      }
    },
    recordNonContextFailure() {
      nonContextFailureCount += 1;
    },
    hasOnlyContextRejections(expectedTargetCount?: number, hasExternalErrorOrSkip?: boolean) {
      return isPureContextExhaustion(expectedTargetCount, hasExternalErrorOrSkip);
    },
    getExcluded() {
      return excluded;
    },
    async resolveExhaustedResponse(args) {
      if (isPureContextExhaustion(args.expectedTargetCount, args.hasExternalErrorOrSkip)) {
        return attachComboDiagnosticsToContextRejection(
          lastContextResponse!,
          args.buildDiagnostics("context_length_exceeded"),
          args.sourceFormat
        );
      }
      return null;
    },
  };
}

export function handleComboLocalContextRejection(
  tracker: ComboContextRejectionTracker,
  result: Response,
  provider: string | null | undefined,
  modelStr: string,
  log: ComboLogger,
  tag: "COMBO" | "COMBO-RR",
  targetKey?: string | number
): boolean {
  if (isContextLengthExceededResponse(result)) {
    log.info(
      tag,
      `Local context preflight rejected ${modelStr} — trying next target without provider penalty`
    );
    tracker.recordContextRejection(result, provider ?? "unknown", modelStr, targetKey);
    return true;
  }
  tracker.recordNonContextFailure();
  return false;
}

export { createContextPreflightCache, detectRequestSourceFormat, isContextLengthExceededResponse };
