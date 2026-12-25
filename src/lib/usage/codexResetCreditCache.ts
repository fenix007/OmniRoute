// Routing reads this shared cache without importing the HTTP/credential refresh layer.
export interface CachedCodexResetCreditList {
  availableCount: number;
  credits: Array<{ expiresAt?: string | null; selectionToken?: string }>;
}

const RESET_CREDIT_CACHE_TTL_MS = 15 * 60_000;
const MAX_FAILURE_BACKOFF_ENTRIES = 1_000;
const resetCreditCache = new Map<
  string,
  { value: CachedCodexResetCreditList; fetchedAt: number }
>();

export interface CodexResetCreditFailureBackoffEntry {
  upstreamStatus: number | null;
  tokenFingerprint: string;
  expiresAt: number;
}

const resetCreditFailureBackoff = new Map<string, CodexResetCreditFailureBackoffEntry>();

export function getCachedCodexResetCredits(
  connectionId: string
): CachedCodexResetCreditList | null {
  const cached = resetCreditCache.get(connectionId);
  if (!cached || Date.now() - cached.fetchedAt >= RESET_CREDIT_CACHE_TTL_MS) return null;
  return cached.value;
}

/** Store a fetched snapshot or clear a connection without loading the HTTP service. */
export function setCachedCodexResetCredits(
  connectionId: string,
  value: CachedCodexResetCreditList | null
) {
  if (value === null) {
    resetCreditCache.delete(connectionId);
    return;
  }
  resetCreditCache.set(connectionId, { value, fetchedAt: Date.now() });
}

function pruneFailureBackoff(nowMs: number): void {
  for (const [key, entry] of resetCreditFailureBackoff) {
    if (entry.expiresAt <= nowMs) {
      resetCreditFailureBackoff.delete(key);
    }
  }
  while (resetCreditFailureBackoff.size >= MAX_FAILURE_BACKOFF_ENTRIES) {
    const oldestKey = resetCreditFailureBackoff.keys().next().value;
    if (typeof oldestKey !== "string") break;
    resetCreditFailureBackoff.delete(oldestKey);
  }
}

export function getCodexResetCreditFailureBackoff(
  connectionId: string,
  nowMs = Date.now()
): CodexResetCreditFailureBackoffEntry | null {
  const entry = resetCreditFailureBackoff.get(connectionId);
  if (!entry) return null;
  if (entry.expiresAt <= nowMs) {
    resetCreditFailureBackoff.delete(connectionId);
    return null;
  }
  return entry;
}

export function setCodexResetCreditFailureBackoff(
  connectionId: string,
  params: {
    upstreamStatus: number | null;
    tokenFingerprint: string;
    backoffMs: number;
    nowMs?: number;
  }
): void {
  const nowMs = params.nowMs ?? Date.now();
  if (!Number.isFinite(params.backoffMs) || params.backoffMs <= 0) {
    resetCreditFailureBackoff.delete(connectionId);
    return;
  }
  resetCreditFailureBackoff.delete(connectionId);
  pruneFailureBackoff(nowMs);
  resetCreditFailureBackoff.set(connectionId, {
    upstreamStatus: params.upstreamStatus,
    tokenFingerprint: params.tokenFingerprint,
    expiresAt: nowMs + params.backoffMs,
  });
}

export function clearCodexResetCreditFailureBackoff(connectionId: string): void {
  resetCreditFailureBackoff.delete(connectionId);
}

export function resetCodexResetCreditFailureBackoffs(): void {
  resetCreditFailureBackoff.clear();
}
