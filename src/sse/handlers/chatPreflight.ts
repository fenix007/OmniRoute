/**
 * Single-model pre-flight helper and single-owner usage recording wrapper for `chat.ts`.
 *
 * Keeps `src/sse/handlers/chat.ts` under its frozen line-count cap while enforcing:
 * - Pre-dispatch context validation for direct single-model, `globalFallbackModel`,
 *   `fusion`/`pipeline` steps, and post-handoff / connection-`defaultModel` mutations.
 * - Single-owner usage recording: ONLY direct (`!isCombo`) rejections write to
 *   `recordRejectedRequestUsage`; combo & global-fallback rejections leave usage
 *   recording to the outer `handleChat` combo failure block (zero duplicate rows).
 */

import {
  createContextPreflightCache,
  evaluateSingleTargetContextPreflight,
  isContextLengthExceededResponse,
  resolveEffectiveContextLimit,
  type ContextPreflightCache,
  type HeaderBag,
  type PreflightLogger,
} from "@omniroute/open-sse/services/contextPreflight.ts";
import { resolveGuaranteedCompressionForTarget } from "@omniroute/open-sse/services/combo/comboPreflight.ts";
import type {
  ComboLike,
  CompressionResolutionDeps,
} from "@omniroute/open-sse/services/combo/types.ts";
import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { isHeapPressureResponse } from "@omniroute/open-sse/utils/heapPressure.ts";
import { recordRejectedRequestUsage } from "./rejectedRequestUsage";

export { createContextPreflightCache, isContextLengthExceededResponse };

export function resolveLocalComboErrorCode(
  response: Response
): "heap_pressure" | "context_length_exceeded" | null {
  if (isHeapPressureResponse(response)) return "heap_pressure";
  if (isContextLengthExceededResponse(response)) return "context_length_exceeded";
  return null;
}

export async function recordDirectContextRejectionUsageIfNeeded(options: {
  isCombo: boolean;
  model: string;
  requestedModel: string;
  provider: string;
  endpoint?: string | null;
  apiKeyId?: string | null;
  apiKeyName?: string | null;
  correlationId?: string | null;
  startTime?: number;
}): Promise<void> {
  // Single-owner invariant: combo & globalFallbackModel rejections are recorded ONCE
  // by outer `handleChat` when the combo response is finalized.
  if (options.isCombo) return;
  try {
    await recordRejectedRequestUsage({
      status: 400,
      model: options.model,
      requestedModel: options.requestedModel,
      provider: options.provider,
      endpoint: options.endpoint,
      error: "[400] Input exceeds context window (context_length_exceeded)",
      comboName: null,
      apiKeyId: options.apiKeyId ?? null,
      apiKeyName: options.apiKeyName ?? null,
      correlationId: options.correlationId ?? null,
      startTime: options.startTime,
    });
  } catch {
    // Best-effort usage logging must never break the response path.
  }
}

async function resolveSingleModelCompression(options: {
  body: unknown;
  modelStr: string;
  provider: string;
  model: string;
  extendedContext?: boolean;
  requestHeaders?: HeaderBag;
  providerSpecificData?: Record<string, unknown> | null;
  comboName?: string | null;
  combo?: ComboLike | null;
  compressionDeps?: CompressionResolutionDeps | null;
}): Promise<boolean> {
  const bodyRecord =
    options.body && typeof options.body === "object" && !Array.isArray(options.body)
      ? (options.body as Record<string, unknown>)
      : null;
  const limitInfo = resolveEffectiveContextLimit({
    modelStr: options.modelStr,
    resolvedProvider: options.provider,
    resolvedModel: options.model,
    extendedContext: options.extendedContext,
    body: bodyRecord,
    requestHeaders: options.requestHeaders,
    providerSpecificData: options.providerSpecificData,
  });
  if (limitInfo.effectiveLimit === null) return false;
  return resolveGuaranteedCompressionForTarget({
    body: options.body,
    provider: limitInfo.effectiveProvider || options.provider,
    model: limitInfo.cleanModel,
    comboName: options.comboName ?? null,
    combo: options.combo ?? null,
    requestHeaders: options.requestHeaders,
    modelContextLimit: limitInfo.effectiveLimit,
    compressionDeps: options.compressionDeps ?? null,
  });
}

export async function runSingleModelContextPreflight(options: {
  body: unknown;
  modelStr: string;
  provider: string;
  model: string;
  sourceFormat: string;
  extendedContext?: boolean;
  endpointPath?: string | null;
  requestHeaders?: HeaderBag;
  providerSpecificData?: Record<string, unknown> | null;
  isCombo: boolean;
  comboName?: string | null;
  combo?: ComboLike | null;
  compressionDeps?: CompressionResolutionDeps | null;
  apiKeyId?: string | null;
  apiKeyName?: string | null;
  correlationId?: string | null;
  startTime?: number;
  signal?: AbortSignal | null;
  preflightCache?: ContextPreflightCache | null;
  log?: PreflightLogger | null;
}): Promise<Response | null> {
  const compressionGuaranteed = await resolveSingleModelCompression(options);
  const evaluated = await evaluateSingleTargetContextPreflight({
    body: options.body,
    modelStr: options.modelStr,
    resolvedProvider: options.provider,
    resolvedModel: options.model,
    extendedContext: options.extendedContext,
    sourceFormat: options.sourceFormat,
    endpointPath: options.endpointPath,
    requestHeaders: options.requestHeaders,
    providerSpecificData: options.providerSpecificData,
    stage: "pre_dispatch",
    compressionGuaranteed,
    signal: options.signal,
    cache: options.preflightCache,
    log: options.log,
  });

  if (evaluated.outcome === "aborted") {
    return errorResponse(499, "Request aborted");
  }
  if (evaluated.outcome !== "reject") {
    return null;
  }

  const bodyObj =
    options.body && typeof options.body === "object"
      ? (options.body as Record<string, unknown>)
      : null;
  const requestedModel =
    typeof bodyObj?.model === "string" && bodyObj.model ? bodyObj.model : options.modelStr;
  await recordDirectContextRejectionUsageIfNeeded({
    isCombo: options.isCombo,
    model: options.model,
    requestedModel,
    provider: options.provider,
    endpoint: options.endpointPath,
    apiKeyId: options.apiKeyId,
    apiKeyName: options.apiKeyName,
    correlationId: options.correlationId,
    startTime: options.startTime,
  });

  return evaluated.response;
}
