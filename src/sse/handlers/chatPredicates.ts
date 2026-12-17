import { isLocalStreamLifecycleError } from "../../shared/utils/circuitBreaker";
import {
  COMBO_HEDGE_CANCELLED_REASON,
  COMBO_PER_MODEL_TIMEOUT_REASON,
} from "../../../open-sse/services/combo/comboAbortReasons";
import {
  isProviderCircuitOpenResult,
  LOCAL_PRE_UPSTREAM_ERROR_TYPES,
  LOCAL_QUEUE_CAPACITY_ERROR_CODES,
  TOKEN_LIMIT_ERROR_CODE,
} from "../../../open-sse/services/combo/comboPredicates";
import { isCodexAccountOverloadFailure } from "../../../open-sse/services/codexConnectionHealth";

export const PROVIDER_BREAKER_FAILURE_STATUSES = new Set([408, 500, 502, 503, 504]);

const LOCAL_PRE_UPSTREAM_ERROR_CODES = new Set([
  "PROXY_UNREACHABLE",
  "PROVIDER_CIRCUIT_OPEN",
  "CLIENT_DISCONNECTED",
  TOKEN_LIMIT_ERROR_CODE,
  ...LOCAL_QUEUE_CAPACITY_ERROR_CODES,
]);

const LOCAL_PRE_UPSTREAM_TEXT_MARKERS = [
  "proxy_unreachable",
  "rate_limit_queue_timeout",
  "rate_limit_queue_full",
  "rate_limit_queue_wedged",
  "account_semaphore_capacity",
  "provider_circuit_open",
];

export function isLocalPreUpstreamFailure(result: {
  status?: number | null;
  errorCode?: string | null;
  errorType?: string | null;
  error?: unknown;
  response?: { headers?: Headers | null } | null;
}): boolean {
  if (Number(result.status) === 499) return true;
  if (result.response && isProviderCircuitOpenResult(result.response, "")) return true;
  const code = typeof result.errorCode === "string" ? result.errorCode.trim().toUpperCase() : "";
  if (code && LOCAL_PRE_UPSTREAM_ERROR_CODES.has(code)) return true;
  const type = typeof result.errorType === "string" ? result.errorType.trim().toLowerCase() : "";
  if (type === "client_disconnected" || LOCAL_PRE_UPSTREAM_ERROR_TYPES.has(type)) return true;
  if (typeof result.error === "string") {
    const lower = result.error.toLowerCase();
    if (LOCAL_PRE_UPSTREAM_TEXT_MARKERS.some((marker) => lower.includes(marker))) return true;
  }
  return false;
}

export function classifyLocalAbortFailure(
  error: unknown,
  requestSignalAborted = false,
  abortReason?: unknown
): { status: 499; message: string } | null {
  const message =
    typeof error === "string"
      ? error
      : error &&
          typeof error === "object" &&
          typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : "";
  // Fetch may throw a generic AbortError; the local signal retains the actual
  // orchestration reason. Keep the 499 control flow while preserving diagnostics.
  const localReason = abortReason ?? error;
  const reasonMessage =
    typeof localReason === "string"
      ? localReason
      : localReason && typeof localReason === "object" && "message" in localReason
        ? String(localReason.message)
        : "";
  if (requestSignalAborted && reasonMessage === COMBO_PER_MODEL_TIMEOUT_REASON) {
    return { status: 499, message: "Model timeout: combo-per-model-timeout" };
  }
  if (requestSignalAborted && reasonMessage === COMBO_HEDGE_CANCELLED_REASON) {
    return { status: 499, message: "Request cancelled: hedge-cancelled" };
  }
  const isSignalAbortReason =
    requestSignalAborted &&
    (error === abortReason ||
      /request_signal_aborted|client disconnected|operation was aborted/i.test(message) ||
      message === COMBO_PER_MODEL_TIMEOUT_REASON ||
      message === COMBO_HEDGE_CANCELLED_REASON);
  return isLocalStreamLifecycleError(error) || isSignalAbortReason
    ? { status: 499, message: "Request aborted" }
    : null;
}

/**
 * Decide whether a terminal single-model result should affect the provider-wide
 * circuit breaker. Client aborts, local queue/semaphore capacity, network-path
 * errors, and Codex per-account overload are not provider-wide outages.
 */
export function shouldTripProviderBreakerForResult(
  result: {
    status: number;
    errorCode?: string | null;
    errorType?: string | null;
    error?: unknown;
  },
  isCombo: boolean,
  forceLiveComboTest: boolean,
  provider?: string | null
): boolean {
  const status = Number(result.status);
  return (
    !forceLiveComboTest &&
    !isCombo &&
    !isLocalPreUpstreamFailure(result) &&
    !isCodexAccountOverloadFailure(
      provider,
      status,
      result.error,
      result.errorCode,
      result.errorType
    ) &&
    PROVIDER_BREAKER_FAILURE_STATUSES.has(status)
  );
}

/**
 * Decide whether an `allRateLimited` exit in `handleChat` should record a
 * whole-provider circuit breaker failure. Zero-attempt local pool exhaustion,
 * combo calls (owned by combo.ts), local pre-upstream rejections, and Codex
 * per-account overloads must never trip the whole-provider breaker.
 */
export function shouldTripProviderBreakerOnAllRateLimited(args: {
  forceLiveComboTest: boolean;
  isCombo: boolean;
  allRateLimited: boolean;
  upstreamAttempted: boolean;
  lastStatus: number | null;
  lastError: unknown;
  lastErrorCode?: string | null;
  lastErrorType?: string | null;
  provider?: string | null;
}): boolean {
  if (
    args.forceLiveComboTest ||
    args.isCombo ||
    !args.allRateLimited ||
    !args.upstreamAttempted ||
    args.lastStatus == null
  ) {
    return false;
  }
  const status = Number(args.lastStatus);
  if (
    isLocalPreUpstreamFailure({
      status,
      errorCode: args.lastErrorCode,
      errorType: args.lastErrorType,
      error: args.lastError,
    })
  ) {
    return false;
  }
  if (
    isCodexAccountOverloadFailure(
      args.provider,
      status,
      args.lastError,
      args.lastErrorCode,
      args.lastErrorType
    )
  ) {
    return false;
  }
  return PROVIDER_BREAKER_FAILURE_STATUSES.has(status);
}
