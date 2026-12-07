type JsonRecord = Record<string, unknown>;

const GOOGLE_RPC_ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";
const GOOGLE_RPC_RETRY_INFO_TYPE = "type.googleapis.com/google.rpc.RetryInfo";
const MIN_BURST_BACKOFF_MS = 2_000;

const TOS_VIOLATION_REASONS = new Set([
  "TOS_VIOLATION",
  "TOS_VIOLATION_CONTACT_SUPPORT",
  "WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT",
]);

const DURATION_UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function parseJsonRecord(payload: unknown): JsonRecord | null {
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      return asRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  return asRecord(payload);
}

function collectDetailRecords(container: JsonRecord | null, out: JsonRecord[]): void {
  if (!container || !Array.isArray(container.details)) return;
  for (const item of container.details) {
    const record = asRecord(item);
    if (record) out.push(record);
  }
}

export function collectGoogleRpcDetails(payload: unknown): JsonRecord[] {
  const root = parseJsonRecord(payload);
  if (!root) return [];
  const details: JsonRecord[] = [];
  collectDetailRecords(asRecord(root.error), details);
  const response = asRecord(root.response);
  collectDetailRecords(asRecord(response?.error), details);
  collectDetailRecords(root, details);
  return details;
}

/**
 * Status-aware HTTP 403 TOS_VIOLATION detector (adapted from CLIProxyAPI
 * 5cbb1255c5 and 720de54a1f). Only typed `google.rpc.ErrorInfo` details on
 * HTTP 403 qualify; untyped legacy details and non-403 statuses return false
 * so they cannot quarantine credentials.
 */
export function hasTypedGoogleRpcTosViolation(statusCode: number, payload: unknown): boolean {
  if (statusCode !== 403) return false;
  for (const detail of collectGoogleRpcDetails(payload)) {
    const detailType = typeof detail["@type"] === "string" ? detail["@type"].trim() : "";
    const reason = typeof detail.reason === "string" ? detail.reason.trim().toUpperCase() : "";
    if (detailType === GOOGLE_RPC_ERROR_INFO_TYPE && TOS_VIOLATION_REASONS.has(reason)) {
      return true;
    }
  }
  return false;
}

/**
 * Parse a Go/Protobuf duration string such as "42s", "1.5s", "500ms", "2m30s", or "1h2m3s".
 * Linear scan with strict full-string coverage; rejects negative, empty, or malformed values.
 */
export function parseGoogleDurationMs(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim().toLowerCase();
  if (!text) return null;

  const tokenRe = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let totalMs = 0;
  let consumed = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index !== consumed) return null;
    const amount = Number(match[1]);
    const multiplier = DURATION_UNIT_MS[match[2]];
    if (!Number.isFinite(amount) || amount < 0 || !multiplier) return null;
    totalMs += amount * multiplier;
    consumed = tokenRe.lastIndex;
  }

  if (consumed === 0 || consumed !== text.length || !Number.isFinite(totalMs)) return null;
  return Math.round(totalMs);
}

function parseFirstValidDuration(candidates: unknown[]): number | null {
  for (const candidate of candidates) {
    const parsed = parseGoogleDurationMs(candidate);
    if (parsed !== null) return parsed;
  }
  return null;
}

/**
 * Extract the maximum structured Google RPC retry delay in milliseconds across
 * `RetryInfo` (`retryDelay` / `retry_delay`) and `ErrorInfo` (`metadata.quotaResetDelay` /
 * `metadata.quota_reset_delay`), with camelCase precedence per entry.
 * Adapted from CLIProxyAPI 251c401d95.
 */
export function parseGoogleStructuredRetryDelayMs(payload: unknown): number | null {
  let maxDelayMs: number | null = null;
  for (const detail of collectGoogleRpcDetails(payload)) {
    const detailType = typeof detail["@type"] === "string" ? detail["@type"].trim() : "";
    let delayMs: number | null = null;

    if (detailType === GOOGLE_RPC_RETRY_INFO_TYPE) {
      delayMs = parseFirstValidDuration([detail.retryDelay, detail.retry_delay]);
    } else if (detailType === GOOGLE_RPC_ERROR_INFO_TYPE) {
      const metadata = asRecord(detail.metadata);
      if (metadata) {
        delayMs = parseFirstValidDuration([metadata.quotaResetDelay, metadata.quota_reset_delay]);
      }
    }

    if (delayMs !== null && (maxDelayMs === null || delayMs > maxDelayMs)) {
      maxDelayMs = delayMs;
    }
  }
  return maxDelayMs;
}

export function resolveAntigravityBodyRetryMs(
  errorJson: unknown,
  errorMessage: string,
  proseParser: (message: string) => number | null
): number | null {
  const structuredMs = parseGoogleStructuredRetryDelayMs(errorJson);
  if (structuredMs !== null) {
    return structuredMs === 0 ? MIN_BURST_BACKOFF_MS : structuredMs;
  }
  return proseParser(errorMessage);
}

export async function isForbiddenRetryableWithoutProject(
  response: Response,
  headers: Record<string, string>
): Promise<boolean> {
  if (response.status !== 403 || !headers["x-goog-user-project"]) {
    return false;
  }
  try {
    return !hasTypedGoogleRpcTosViolation(response.status, await response.clone().text());
  } catch {
    return true;
  }
}
