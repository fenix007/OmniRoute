/**
 * Wire-payload pre-flight gate for `handleChatCore` (Stage 2: `final_payload`).
 *
 * Runs right after `prepareUpstreamBody` (tool truncation + payload rules) and
 * immediately before semaphore acquisition, rate-limit slot acquisition, and
 * `executor.execute()`.
 *
 * - Fast path: if `bodyToSend` (including surviving tools) already fits under
 *   the proven UTF-8 upper bound, admits in <0.5 ms without calling
 *   `executor.prepareWireBodyForPreflight()` (documented fail-open for small
 *   executor-added default instructions; upstream 400 remains authoritative).
 * - Slow path (large candidate payload):
 *   - On executors with `supportsWireBodyPreflight === true` (`BaseExecutor`,
 *     `DefaultExecutor`, `CodexExecutor`, `GitHubExecutor`, `OpenCodeExecutor`):
 *     calls `executor.prepareWireBodyForPreflight(...)` so executor-dropped tools
 *     (e.g. `CodexExecutor.transformRequest` → `normalizeCodexTools`) are removed
 *     before measuring `promptLowerBoundTokens`.
 *   - On custom web-session executors (`supportsWireBodyPreflight !== true`):
 *     applies Option 3 fallback (`wireBodyPrepared: false`, excluding
 *     `OPTION3_DROPPABLE_TOOL_FIELDS`) so executor-dropped tools can never cause
 *     a false local 400.
 */

import {
  computeMaxAllowedPromptTokens,
  evaluateSingleTargetContextPreflight,
  extractPromptSegments,
  isPlainRecord,
  LOCAL_CONTEXT_OVERFLOW_ERROR_CODE,
  logFailOpenRateLimited,
  resolveEffectiveContextLimit,
  resolveSafetyFactor,
  resolveTokenizerPolicy,
  type ContextPreflightCache,
  type HeaderBag,
  type PreflightLogger,
} from "../../services/contextPreflight.ts";
import { createErrorResult } from "../../utils/error.ts";

export interface WireBodyPreflightExecutorLike {
  supportsWireBodyPreflight?: boolean;
  prepareWireBodyForPreflight?: (input: {
    model: string;
    body: unknown;
    stream: boolean;
    credentials: Record<string, unknown>;
    clientHeaders?: Record<string, string> | null;
    log?: PreflightLogger | null;
  }) => Promise<unknown>;
}

export type WirePayloadPreflightErrorResult = {
  success: false;
  status: number;
  error: string;
  errorCode: string;
  errorType: string;
  response: Response;
};

export type WirePayloadPreflightOutcome =
  | { status: "admit" }
  | { status: "rejected"; result: WirePayloadPreflightErrorResult }
  | { status: "aborted"; result: WirePayloadPreflightErrorResult };

export class WirePayloadPreflightError extends Error {
  readonly result: WirePayloadPreflightErrorResult;

  constructor(result: WirePayloadPreflightErrorResult) {
    super(result.error);
    this.name = "WirePayloadPreflightError";
    this.result = result;
  }
}

export function isWirePayloadPreflightError(error: unknown): error is WirePayloadPreflightError {
  return error instanceof WirePayloadPreflightError;
}

function buildAbortedWireOutcome(): WirePayloadPreflightOutcome {
  const aborted = createErrorResult(499, "Client disconnected", null, "client_disconnected");
  return {
    status: "aborted",
    result: {
      success: false,
      status: 499,
      error: aborted.error,
      errorCode: "client_disconnected",
      errorType: "client_disconnected",
      response: aborted.response,
    },
  };
}

async function resolveWirePayloadForPreflight(options: {
  executor: unknown;
  bodyToSend: unknown;
  provider: string;
  modelToCall: string;
  stream: boolean;
  credentials?: Record<string, unknown> | null;
  clientHeaders?: HeaderBag;
  log?: PreflightLogger | null;
}): Promise<{ ok: true; payload: unknown; wireBodyPrepared: boolean } | { ok: false }> {
  const execLike = options.executor as WireBodyPreflightExecutorLike | null | undefined;
  const wireCapable =
    execLike?.supportsWireBodyPreflight === true &&
    typeof execLike.prepareWireBodyForPreflight === "function";
  if (!wireCapable) {
    return { ok: true, payload: options.bodyToSend, wireBodyPrepared: false };
  }
  try {
    const normalizedHeaders = isPlainRecord(options.clientHeaders)
      ? (options.clientHeaders as Record<string, string>)
      : undefined;
    const payload = await execLike.prepareWireBodyForPreflight!({
      model: options.modelToCall,
      body: options.bodyToSend,
      stream: options.stream,
      credentials: options.credentials ?? {},
      clientHeaders: normalizedHeaders,
      log: options.log,
    });
    return { ok: true, payload, wireBodyPrepared: true };
  } catch {
    logFailOpenRateLimited(
      "serialization_error",
      `prepareWireBodyForPreflight threw for ${options.provider}/${options.modelToCall}`,
      options.log
    );
    return { ok: false };
  }
}

function fastCheckWireBody(
  bodyToSend: unknown,
  sourceFormat: string,
  strictMax: number,
  log?: PreflightLogger | null
): "admit" | "inspect" {
  const preCheck = extractPromptSegments(bodyToSend, { sourceFormat, includeTools: true });
  if (preCheck.status === "fail_open") {
    logFailOpenRateLimited(
      preCheck.reason,
      `final_payload pre-check fail-open (${preCheck.reason})`,
      log
    );
    return "admit";
  }
  return preCheck.utf8Bytes <= strictMax ? "admit" : "inspect";
}

export async function enforceWirePayloadContextPreflight(options: {
  executor: unknown;
  bodyToSend: unknown;
  provider: string;
  modelToCall: string;
  stream: boolean;
  credentials?: Record<string, unknown> | null;
  clientHeaders?: HeaderBag;
  sourceFormat: string;
  extendedContext?: boolean;
  signal?: AbortSignal | null;
  preflightCache?: ContextPreflightCache | null;
  safetyFactor?: number;
  timeBudgetMs?: number;
  log?: PreflightLogger | null;
}): Promise<WirePayloadPreflightOutcome> {
  if (options.signal?.aborted) return buildAbortedWireOutcome();

  const providerSpecificData = isPlainRecord(options.credentials?.providerSpecificData)
    ? options.credentials.providerSpecificData
    : null;
  const limitInfo = resolveEffectiveContextLimit({
    modelStr: `${options.provider}/${options.modelToCall}`,
    resolvedProvider: options.provider,
    resolvedModel: options.modelToCall,
    extendedContext: options.extendedContext,
    body: isPlainRecord(options.bodyToSend) ? options.bodyToSend : null,
    requestHeaders: options.clientHeaders,
    providerSpecificData,
  });

  const policy = resolveTokenizerPolicy(limitInfo.effectiveProvider, limitInfo.cleanModel);
  if (limitInfo.effectiveLimit === null || policy.kind !== "native_bpe") {
    return { status: "admit" };
  }

  const safetyFactor = resolveSafetyFactor(options.safetyFactor);
  const strictMax = computeMaxAllowedPromptTokens(limitInfo.effectiveLimit, safetyFactor, 1.0);
  if (
    fastCheckWireBody(options.bodyToSend, options.sourceFormat, strictMax, options.log) === "admit"
  ) {
    return { status: "admit" };
  }

  const prepared = await resolveWirePayloadForPreflight(options);
  if (!prepared.ok) return { status: "admit" };

  const evaluated = await evaluateSingleTargetContextPreflight({
    body: prepared.payload,
    modelStr: `${options.provider}/${options.modelToCall}`,
    resolvedProvider: options.provider,
    resolvedModel: options.modelToCall,
    extendedContext: options.extendedContext,
    sourceFormat: options.sourceFormat,
    requestHeaders: options.clientHeaders,
    providerSpecificData,
    stage: "final_payload",
    wireBodyPrepared: prepared.wireBodyPrepared,
    compressionGuaranteed: false,
    safetyFactor,
    timeBudgetMs: options.timeBudgetMs,
    signal: options.signal,
    cache: options.preflightCache,
    log: options.log,
  });

  if (evaluated.outcome === "aborted") return buildAbortedWireOutcome();
  if (evaluated.outcome === "reject") {
    return {
      status: "rejected",
      result: {
        success: false,
        status: 400,
        error: `Your input exceeds the context window of this model (estimated at least ${evaluated.promptLowerBoundTokens} prompt tokens, limit is ${evaluated.effectiveLimit}).`,
        errorCode: LOCAL_CONTEXT_OVERFLOW_ERROR_CODE,
        errorType: "invalid_request_error",
        response: evaluated.response,
      },
    };
  }
  return { status: "admit" };
}
