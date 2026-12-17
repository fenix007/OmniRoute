/**
 * Pure, zero-dependency context-overflow and stream rate-limit matchers.
 *
 * Shared leaf imported by `accountFallback.ts`, `openai-responses/pureHelpers.ts`,
 * `validateQuality.ts`, `streamErrorStatus.ts`, `stream.ts`,
 * `earlyStreamKeepalive.ts`, and `chatStreamFailure.ts` without introducing
 * circular dependencies.
 */

// Broad context-overflow patterns for HTTP 400 combo fallback (re-exported by
// accountFallback.ts for backward compatibility — see issue #6637).
export const CONTEXT_OVERFLOW_PATTERNS = [
  /\binput is too long\b/i,
  /\binput too long\b/i,
  /\bcontext.*(too long|exceeded|overflow|limit)/i,
  /\btoo many tokens\b/i,
  /\bprompt is too long\b/i,
  /\bcontext window/i,
  /\bmaximum context/i,
  /\bmax.*token/i,
  /\btoken limit/i,
  /\brequest too large\b/i,
];

// Rate-limit / quota / billing patterns checked BEFORE stream context-overflow
// patterns so underscore-joined codes (`rate_limit_exceeded`, `rate_limit_error`,
// `usage_limit_reached`) and TPM/RPM messages never become 400 context overflow.
const STREAM_RATE_LIMIT_PATTERNS = [
  /(?:^|[^a-z0-9])rate[_ -]?limit/i,
  /(?:^|[^a-z0-9])too[_ -]?many[_ -]?requests/i,
  /(?:^|[^a-z0-9])usage[_ -]?limit/i,
  /(?:^|[^a-z0-9])billing[_ -]?(?:hard[_ -]?)?limit/i,
  /(?:^|[^a-z0-9])quota[_ -]?(?:exceeded|exhausted|limit|reached)/i,
  /\bexceeded\b.{0,30}\bquota\b/i,
  /\blimit\s+(?:has\s+been\s+)?reached\b/i,
  /\btokens?\s+per\s+minute\b/i,
  /\brequests?\s+per\s+minute\b/i,
  /\b(?:tpm|rpm)\b.{0,40}\b(?:limit|exceeded|reached|quota)\b/i,
  /\b(?:limit|exceeded|reached|quota)\b.{0,40}\b(?:tpm|rpm)\b/i,
  /(?:^|[^a-z0-9])(?:no[_ -]?credits?[_ -]?remaining|out[_ -]?of[_ -]?credits?|insufficient[_ -]?(?:quota|credits?|balance|account[_ -]?balance)|credit[_ -]?balance[_ -]?(?:is[_ -]?)?too[_ -]?low)/i,
];

// Strict context-window overflow phrases for SSE / Responses error payloads
// where upstream omitted or generalized error.code (e.g. "server_error" or "").
const STREAM_CONTEXT_OVERFLOW_PATTERNS = [
  /\bexceeds?\s+(?:the\s+)?(?:model(?:'s)?\s+)?context\s+window\b/i,
  /\bcontext\s+(?:window|length)\s+(?:exceeded|overflow|limit|is\s+too\s+long)\b/i,
  /\bmaximum\s+context\s+length\b/i,
  /\b(?:input|prompt)\s+(?:is\s+)?too\s+long\b/i,
  /\bcontext_length_exceeded\b/i,
];

// `string_above_max_length` can also apply to ordinary metadata/field length limits;
// only treat it as context overflow when the message explicitly references context/input/tokens.
const STRING_ABOVE_MAX_LENGTH_CONTEXT_MARKER = /\b(?:context|prompt|input|token|window)\b/i;

// Terminal 400 client-rejection error codes/types preserved across SSE normalization and quality validation.
const TERMINAL_CLIENT_ERROR_PATTERN =
  /invalid_request|invalid_prompt|content_policy|content_filter/i;

// Explicit overload codes/types aligned with codexConnectionHealth.ts (never matching synthesized
// HTTP-503 "service_unavailable").
const EXPLICIT_OVERLOAD_ERROR_CODE_PATTERN =
  /overloaded|at[_ -]?capacity|server_is_overloaded|capacity_exhausted/i;

const SAFE_ERROR_CODE_TOKEN = /^[a-z0-9_.-]{1,64}$/;

function toSafeNormalizedToken(value: unknown): string {
  if (typeof value !== "string") return "";
  const normalized = value.trim().toLowerCase();
  return SAFE_ERROR_CODE_TOKEN.test(normalized) ? normalized : "";
}

/**
 * Resolve a canonical terminal-400 client rejection code from SSE/Responses error metadata.
 * Callers must check rate-limit (429) and auth/permission (401/403) precedence before applying.
 */
export function resolveTerminalClientStreamErrorCode(
  code?: string | null,
  type?: string | null,
  message?: string | null
): string | null {
  const rawCode = typeof code === "string" ? code.trim().toLowerCase() : "";
  const rawType = typeof type === "string" ? type.trim().toLowerCase() : "";
  const rawMessage = typeof message === "string" ? message.trim().toLowerCase() : "";

  if (isStreamRateLimitMessage(rawCode, rawType, rawMessage)) {
    return null;
  }

  if (rawCode && TERMINAL_CLIENT_ERROR_PATTERN.test(rawCode)) {
    return toSafeNormalizedToken(rawCode) || "invalid_request_error";
  }
  if (rawType && TERMINAL_CLIENT_ERROR_PATTERN.test(rawType)) {
    return toSafeNormalizedToken(rawType) || "invalid_request_error";
  }
  if (rawMessage.includes("prompt was flagged") && rawMessage.includes("usage policy")) {
    return "invalid_prompt";
  }
  return null;
}

/**
 * Resolve an explicit upstream overload code from structured `error.code` or `error.type`.
 * Deliberately excludes synthesized HTTP-503 `service_unavailable`.
 */
export function resolveExplicitOverloadStreamErrorCode(
  code?: string | null,
  type?: string | null
): string | null {
  for (const candidate of [code, type]) {
    const token = toSafeNormalizedToken(candidate);
    if (
      token &&
      token !== "service_unavailable" &&
      EXPLICIT_OVERLOAD_ERROR_CODE_PATTERN.test(token)
    ) {
      return token;
    }
  }
  return null;
}

function parseHttpErrorStatus(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599) {
    return value;
  }
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return parsed >= 400 && parsed <= 599 ? parsed : null;
  }
  return null;
}

export function extractStructuredHttpStatus(
  error?: Record<string, unknown> | null,
  response?: Record<string, unknown> | null,
  record?: Record<string, unknown> | null
): number | null {
  for (const candidate of [
    error?.status_code,
    error?.status,
    response?.status_code,
    response?.status,
    record?.status_code,
    record?.status,
  ]) {
    const parsed = parseHttpErrorStatus(candidate);
    if (parsed !== null) return parsed;
  }
  return null;
}

export function isNonOverflowExplicitStatus(status: number | null | undefined): boolean {
  return status === 429 || status === 401 || status === 403;
}

export function isStreamRateLimitMessage(
  code?: string | null,
  type?: string | null,
  message?: string | null
): boolean {
  const haystack = `${code || ""} ${type || ""} ${message || ""}`.trim();
  if (!haystack) return false;
  return STREAM_RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(haystack));
}

export function isStreamContextOverflowMessage(
  message?: string | null,
  code?: string | null,
  type?: string | null
): boolean {
  const normalizedCode = typeof code === "string" ? code.trim().toLowerCase() : "";
  const normalizedType = typeof type === "string" ? type.trim().toLowerCase() : "";
  const text = typeof message === "string" ? message.trim() : "";

  if (isStreamRateLimitMessage(normalizedCode, normalizedType, text)) {
    return false;
  }

  if (normalizedCode === "context_length_exceeded" || normalizedCode.includes("context_length")) {
    return true;
  }

  if (normalizedCode === "string_above_max_length") {
    return STRING_ABOVE_MAX_LENGTH_CONTEXT_MARKER.test(text);
  }

  if (!text) return false;
  return STREAM_CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(text));
}

const HTTP_400_AUTH_CREDENTIAL_PATTERN =
  /\b(?:invalid|incorrect|expired|revoked)\s+(?:api[_ -]?key|token|credentials?|auth)\b|invalid_api_key|authentication\s+failed|unauthorized/i;

/**
 * Detect HTTP 400 context-window overflow responses that cannot be cured by
 * rotating to another account of the same provider/model (every account shares
 * the same model context window). Excludes rate-limit/quota and auth-credential
 * 400s so account-level failover still runs for those.
 */
export function isHttp400ContextOverflow(
  status: number,
  errorText: unknown,
  errorCode?: string | null,
  errorType?: string | null
): boolean {
  if (status !== 400) return false;
  const text = typeof errorText === "string" ? errorText.trim() : "";
  if (!text && !errorCode && !errorType) return false;
  if (isStreamRateLimitMessage(errorCode, errorType, text)) return false;
  if (text && HTTP_400_AUTH_CREDENTIAL_PATTERN.test(text)) return false;
  if (isStreamContextOverflowMessage(text, errorCode, errorType)) return true;
  return text.length > 0 && CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(text));
}
