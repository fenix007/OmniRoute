/**
 * Combo target dispatch + response quality validation with bounded alternate-account
 * retry for Codex pre-output streaming upstream errors.
 *
 * When Codex returns HTTP 200 text/event-stream and emits `response.failed`
 * (e.g. "Our servers are currently overloaded") before any useful content,
 * `handleChatCore` has already returned `{ success: true }`, so `chat.ts`'s
 * synchronous account-failover loop never ran. Previously, combo quality
 * validation fell straight through to the next combo provider (e.g. Codex Sale)
 * without trying another healthy Codex account.
 *
 * This helper validates the stream once, cancels the rejected stream (which
 * synchronously evicts `session_account_affinity` and cools the failed account
 * via `onStreamFailure`), and retries up to `maxAccountRetries` alternate
 * eligible Codex accounts before letting the combo fall back to another provider.
 */

import {
  createQualityRejectionCancelReason,
  releaseQualityClone,
  validateResponseQuality,
} from "./validateQuality.ts";
import type { ResponseValidationConfig } from "./responseValidation.ts";
import type { ComboLogger, HandleSingleModel, SingleModelTarget } from "./types.ts";

export const DEFAULT_CODEX_STREAM_ACCOUNT_RETRIES = 4;

export type QualityValidationResult = Awaited<ReturnType<typeof validateResponseQuality>>;

export type DispatchTargetWithQualityArgs = {
  handleSingleModel: HandleSingleModel;
  attemptBody: Record<string, unknown>;
  modelStr: string;
  target?: SingleModelTarget;
  provider?: string | null;
  clientRequestedStream: boolean;
  responseValidation?: ResponseValidationConfig | null;
  signal?: AbortSignal | null;
  log: ComboLogger;
  retriedTargets: Set<string>;
  maxAccountRetries?: number;
};

export type DispatchTargetWithQualityResult = {
  response: Response;
  quality: QualityValidationResult | null;
  selectedConnectionId: string;
  retriedAccountCount: number;
};

type ValidatedAttempt = {
  response: Response;
  clone: Response;
  quality: QualityValidationResult;
  attemptSelected: Set<string>;
  selectedConnectionId: string;
};

export function isCodexStreamRetryProvider(
  provider: string | null | undefined,
  modelStr: string
): boolean {
  const normalized = (provider || modelStr.split("/")[0] || "").trim().toLowerCase();
  return normalized === "codex" || normalized === "cx";
}

function getPinnedConnectionId(target?: SingleModelTarget): string | null {
  if (!target || !("connectionId" in target)) return null;
  return typeof target.connectionId === "string" && target.connectionId.trim()
    ? target.connectionId
    : null;
}

function getRetryKey(target: SingleModelTarget | undefined, modelStr: string): string {
  if (target && "executionKey" in target && target.executionKey) {
    return target.executionKey;
  }
  return modelStr;
}

function resolveSelectedConnectionId(
  response: Response,
  selectedConnections: Set<string>,
  fallbackConnectionId: string | null
): string {
  if (selectedConnections.size > 0) {
    return Array.from(selectedConnections)[selectedConnections.size - 1];
  }
  const fromHeader =
    response.headers?.get("X-OmniRoute-Selected-Connection-Id") ||
    response.headers?.get("x-omniroute-selected-connection-id") ||
    "";
  return fromHeader || fallbackConnectionId || "";
}

function isAbortSignalTriggered(
  signal: AbortSignal | null | undefined,
  target: SingleModelTarget | undefined
): boolean {
  return Boolean(signal?.aborted || target?.modelAbortSignal?.aborted);
}

async function validateSingleResponse(
  response: Response,
  clientRequestedStream: boolean,
  log: ComboLogger,
  responseValidation?: ResponseValidationConfig | null
): Promise<{ clone: Response; quality: QualityValidationResult }> {
  let clone: Response;
  try {
    clone = response.clone();
  } catch {
    clone = response;
  }
  const quality = await validateResponseQuality(
    clone,
    clientRequestedStream,
    log,
    responseValidation
  );
  return { clone, quality };
}

async function cancelRejectedQualityStream(
  clone: Response,
  original: Response,
  quality: QualityValidationResult
): Promise<void> {
  const isClientAbort = quality.status === 499 || quality.terminalResponse?.status === 499;
  const cancelReason = isClientAbort
    ? "request_signal_aborted"
    : createQualityRejectionCancelReason({
        status: quality.status ?? quality.terminalResponse?.status ?? 502,
        reason: quality.reason || "quality_failed",
        message: quality.errorMessage,
        code: quality.errorCode,
      });
  const tasks: Array<Promise<unknown>> = [];
  if (original.body) {
    tasks.push(original.body.cancel(cancelReason));
  }
  if (clone !== original && quality.clonedResponse?.body) {
    tasks.push(quality.clonedResponse.body.cancel());
  }
  await Promise.allSettled(tasks);
}

function isRetryableCodexStreamQuality(
  args: DispatchTargetWithQualityArgs,
  attempt: Pick<ValidatedAttempt, "quality" | "attemptSelected">,
  pinnedConnectionId: string | null
): boolean {
  return (
    args.clientRequestedStream &&
    attempt.quality.valid === false &&
    attempt.quality.reason === "streaming upstream error" &&
    attempt.quality.status !== 400 &&
    !attempt.quality.terminalResponse &&
    isCodexStreamRetryProvider(args.provider, args.modelStr) &&
    !pinnedConnectionId &&
    !isAbortSignalTriggered(args.signal, args.target) &&
    attempt.attemptSelected.size > 0
  );
}

function observeTargetConnections(
  target: SingleModelTarget | undefined,
  attemptSelected: Set<string>,
  excludeConnectionIds?: string[]
): SingleModelTarget {
  return {
    ...target,
    ...(excludeConnectionIds ? { excludeConnectionIds } : {}),
    onConnectionSelected: (id: string) => {
      if (id) attemptSelected.add(id);
      target?.onConnectionSelected?.(id);
    },
  } as SingleModelTarget;
}

async function runObservedAttempt(params: {
  handleSingleModel: HandleSingleModel;
  body: Record<string, unknown>;
  modelStr: string;
  target?: SingleModelTarget;
  pinnedConnectionId: string | null;
  excludeConnectionIds?: string[];
}): Promise<{
  response: Response;
  attemptSelected: Set<string>;
  selectedConnectionId: string;
}> {
  const attemptSelected = new Set<string>();
  const response = await params.handleSingleModel(
    params.body,
    params.modelStr,
    observeTargetConnections(params.target, attemptSelected, params.excludeConnectionIds)
  );
  const selectedConnectionId = resolveSelectedConnectionId(
    response,
    attemptSelected,
    params.pinnedConnectionId
  );
  if (attemptSelected.size === 0 && selectedConnectionId && !params.pinnedConnectionId) {
    attemptSelected.add(selectedConnectionId);
  }
  return { response, attemptSelected, selectedConnectionId };
}

async function retryAlternateCodexAccounts(params: {
  args: DispatchTargetWithQualityArgs;
  initial: ValidatedAttempt;
  pristineRetryBody: Record<string, unknown>;
  pinnedConnectionId: string | null;
  maxAccountRetries: number;
}): Promise<DispatchTargetWithQualityResult> {
  const { args, pristineRetryBody, pinnedConnectionId, maxAccountRetries } = params;
  const excludedIds = new Set<string>(args.target?.excludeConnectionIds ?? []);
  let current = params.initial;
  let retriedAccountCount = 0;

  while (retriedAccountCount < maxAccountRetries) {
    for (const id of current.attemptSelected) excludedIds.add(id);
    await cancelRejectedQualityStream(current.clone, current.response, current.quality);
    if (isAbortSignalTriggered(args.signal, args.target)) {
      return {
        response: current.response,
        quality: current.quality,
        selectedConnectionId: current.selectedConnectionId,
        retriedAccountCount,
      };
    }

    retriedAccountCount += 1;
    args.log.info(
      "COMBO",
      `Retrying ${args.modelStr} on another Codex account (${retriedAccountCount}/${maxAccountRetries}) after pre-output streaming upstream error`
    );

    const next = await runObservedAttempt({
      handleSingleModel: args.handleSingleModel,
      body: structuredClone(pristineRetryBody),
      modelStr: args.modelStr,
      target: args.target,
      pinnedConnectionId,
      excludeConnectionIds: Array.from(excludedIds),
    });

    if (!next.response.ok) {
      if (next.attemptSelected.size === 0) {
        void next.response.body?.cancel().catch(() => {});
        return {
          response: current.response,
          quality: current.quality,
          selectedConnectionId: current.selectedConnectionId,
          retriedAccountCount,
        };
      }
      return {
        response: next.response,
        quality: null,
        selectedConnectionId: next.selectedConnectionId,
        retriedAccountCount,
      };
    }

    const validated = await validateSingleResponse(
      next.response,
      args.clientRequestedStream,
      args.log,
      args.responseValidation
    );
    if (validated.quality.valid) {
      releaseQualityClone(validated.clone, next.response, validated.quality);
      return {
        response: next.response,
        quality: validated.quality,
        selectedConnectionId: next.selectedConnectionId,
        retriedAccountCount,
      };
    }

    current = {
      response: next.response,
      clone: validated.clone,
      quality: validated.quality,
      attemptSelected: next.attemptSelected,
      selectedConnectionId: next.selectedConnectionId || current.selectedConnectionId,
    };

    if (!isRetryableCodexStreamQuality(args, current, pinnedConnectionId)) {
      break;
    }
  }

  await cancelRejectedQualityStream(current.clone, current.response, current.quality);
  return {
    response: current.response,
    quality: current.quality,
    selectedConnectionId: current.selectedConnectionId,
    retriedAccountCount,
  };
}

export async function dispatchTargetWithQuality(
  args: DispatchTargetWithQualityArgs
): Promise<DispatchTargetWithQualityResult> {
  const maxAccountRetries = args.maxAccountRetries ?? DEFAULT_CODEX_STREAM_ACCOUNT_RETRIES;
  const pinnedConnectionId = getPinnedConnectionId(args.target);
  const retryKey = getRetryKey(args.target, args.modelStr);
  const mayRetryCodex =
    args.clientRequestedStream &&
    maxAccountRetries > 0 &&
    !pinnedConnectionId &&
    isCodexStreamRetryProvider(args.provider, args.modelStr) &&
    !args.retriedTargets.has(retryKey);
  const pristineRetryBody = mayRetryCodex ? structuredClone(args.attemptBody) : null;

  const first = await runObservedAttempt({
    handleSingleModel: args.handleSingleModel,
    body: args.attemptBody,
    modelStr: args.modelStr,
    target: args.target,
    pinnedConnectionId,
  });

  if (!first.response.ok) {
    return {
      response: first.response,
      quality: null,
      selectedConnectionId: first.selectedConnectionId,
      retriedAccountCount: 0,
    };
  }

  const validated = await validateSingleResponse(
    first.response,
    args.clientRequestedStream,
    args.log,
    args.responseValidation
  );
  if (validated.quality.valid) {
    releaseQualityClone(validated.clone, first.response, validated.quality);
    return {
      response: first.response,
      quality: validated.quality,
      selectedConnectionId: first.selectedConnectionId,
      retriedAccountCount: 0,
    };
  }

  const initial: ValidatedAttempt = {
    response: first.response,
    clone: validated.clone,
    quality: validated.quality,
    attemptSelected: first.attemptSelected,
    selectedConnectionId: first.selectedConnectionId,
  };

  if (!mayRetryCodex || !isRetryableCodexStreamQuality(args, initial, pinnedConnectionId)) {
    await cancelRejectedQualityStream(initial.clone, initial.response, initial.quality);
    return {
      response: initial.response,
      quality: initial.quality,
      selectedConnectionId: initial.selectedConnectionId,
      retriedAccountCount: 0,
    };
  }

  args.retriedTargets.add(retryKey);
  return retryAlternateCodexAccounts({
    args,
    initial,
    pristineRetryBody: pristineRetryBody!,
    pinnedConnectionId,
    maxAccountRetries,
  });
}
