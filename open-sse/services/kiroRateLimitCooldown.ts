/**
 * Escalating sliding-window cooldown for Kiro 429 RPM throttling.
 *
 * Kiro (AWS CodeWhisperer) enforces RPM limits account-wide without per-model
 * separation, and its usage endpoint only reports monthly credit balance.
 * The generic OAuth base cooldown (5s) plus single-success backoffLevel resets
 * caused the last live Kiro account to hot-loop 429s every 5–13 seconds.
 *
 * This tracker escalates 15s -> 30s -> 60s -> 120s over a 10-minute sliding
 * window that decays naturally by time rather than resetting on one lucky 200.
 * Concurrent in-flight 429s within a short 2s burst window deduplicate so a
 * single wave does not jump straight to 120s, while later repeat 429s advance
 * the escalation tier. Quota-exhausted 429s are deliberately excluded.
 */

export const KIRO_429_WINDOW_MS = 10 * 60_000;
export const KIRO_429_BURST_DEDUP_MS = 2_000;
export const KIRO_429_COOLDOWN_TIERS_MS = [15_000, 30_000, 60_000, 120_000] as const;

const MAX_TRACKED_CONNECTIONS = 1_000;
const MAX_EVENTS_PER_CONNECTION = 32;
const MAX_KIRO_RETRY_AFTER_MS = 30 * 24 * 60 * 60 * 1_000;

const QUOTA_EXHAUSTED_TEXT_PATTERN =
  /\b(?:insufficient\s+credits?|out\s+of\s+credits?|credit\s+exhausted|monthly\s+usage\s+limit|daily\s+quota|quota\s+exhausted)\b/i;

const rateLimitEvents = new Map<string, number[]>();

export interface KiroRateLimitRecordOptions {
  reason?: string | null;
  failureKind?: string | null;
  nowMs?: number;
}

export function isKiroProvider(provider: string | null | undefined): boolean {
  if (typeof provider !== "string") return false;
  const normalized = provider.trim().toLowerCase();
  return normalized === "kiro" || normalized === "kr";
}

function isQuotaExhaustedEvent(
  errorText: unknown,
  options?: Pick<KiroRateLimitRecordOptions, "reason" | "failureKind">
): boolean {
  const reason = typeof options?.reason === "string" ? options.reason.trim().toLowerCase() : "";
  const failureKind =
    typeof options?.failureKind === "string" ? options.failureKind.trim().toLowerCase() : "";
  if (reason === "quota_exhausted" || failureKind === "quota_exhausted") {
    return true;
  }
  return typeof errorText === "string" && QUOTA_EXHAUSTED_TEXT_PATTERN.test(errorText);
}

function pruneMap(nowMs: number): void {
  const cutoff = nowMs - KIRO_429_WINDOW_MS;
  for (const [id, timestamps] of rateLimitEvents) {
    const fresh = timestamps.filter((at) => at > cutoff);
    if (fresh.length === 0) {
      rateLimitEvents.delete(id);
    } else if (fresh.length !== timestamps.length) {
      rateLimitEvents.set(id, fresh);
    }
  }
  while (rateLimitEvents.size > MAX_TRACKED_CONNECTIONS) {
    const oldestKey = rateLimitEvents.keys().next().value;
    if (typeof oldestKey !== "string") break;
    rateLimitEvents.delete(oldestKey);
  }
}

export interface KiroRateLimitRecordResult {
  cooldownMs: number;
  recordedNewEvent: boolean;
}

function recordKiroRateLimitEvent(
  provider: string | null | undefined,
  connectionId: string,
  status: number,
  errorText: unknown,
  options: KiroRateLimitRecordOptions = {}
): KiroRateLimitRecordResult {
  if (
    !isKiroProvider(provider) ||
    !connectionId ||
    status !== 429 ||
    isQuotaExhaustedEvent(errorText, options)
  ) {
    return { cooldownMs: 0, recordedNewEvent: false };
  }

  const nowMs = options.nowMs ?? Date.now();
  const cutoff = nowMs - KIRO_429_WINDOW_MS;
  const existing = (rateLimitEvents.get(connectionId) ?? []).filter((at) => at > cutoff);
  const lastAt = existing[existing.length - 1];
  const recordedNewEvent = lastAt === undefined || nowMs - lastAt >= KIRO_429_BURST_DEDUP_MS;

  if (recordedNewEvent) {
    existing.push(nowMs);
  }

  const bounded = existing.slice(-MAX_EVENTS_PER_CONNECTION);
  rateLimitEvents.delete(connectionId);
  rateLimitEvents.set(connectionId, bounded);
  if (rateLimitEvents.size > MAX_TRACKED_CONNECTIONS) {
    pruneMap(nowMs);
  }

  const tierIndex = Math.min(bounded.length, KIRO_429_COOLDOWN_TIERS_MS.length) - 1;
  return {
    cooldownMs: KIRO_429_COOLDOWN_TIERS_MS[Math.max(0, tierIndex)],
    recordedNewEvent,
  };
}

export function recordKiroRateLimitCooldownMs(
  provider: string | null | undefined,
  connectionId: string,
  status: number,
  errorText: unknown,
  options: KiroRateLimitRecordOptions = {}
): number {
  return recordKiroRateLimitEvent(provider, connectionId, status, errorText, options).cooldownMs;
}

/**
 * When a Kiro connection is already inside an active cooldown and receives
 * another 429 outside the short anti-thundering-herd burst dedup window (or
 * carrying a longer explicit Retry-After), advance the sliding-window tier and
 * return the extended cooldown duration in ms (0 if no extension is warranted).
 */
export function resolveKiroActiveCooldownExtensionMs(
  provider: string | null | undefined,
  connectionId: string,
  status: number,
  errorText: unknown,
  existingRemainingMs: number,
  options: KiroRateLimitRecordOptions & { retryAfterMs?: number | null } = {}
): number {
  if (!isKiroProvider(provider) || !connectionId || status !== 429) {
    return 0;
  }
  const retryAfterFloorMs = resolveKiroRetryAfterFloorMs(provider, status, options.retryAfterMs);
  const recorded = recordKiroRateLimitEvent(provider, connectionId, status, errorText, options);
  const candidateMs = recorded.recordedNewEvent
    ? Math.max(recorded.cooldownMs, retryAfterFloorMs)
    : retryAfterFloorMs;
  return candidateMs > existingRemainingMs ? candidateMs : 0;
}

export function resolveKiroRetryAfterFloorMs(
  provider: string | null | undefined,
  status: number,
  retryAfterMs: number | null | undefined
): number {
  if (
    !isKiroProvider(provider) ||
    status !== 429 ||
    typeof retryAfterMs !== "number" ||
    !Number.isFinite(retryAfterMs) ||
    retryAfterMs <= 0
  ) {
    return 0;
  }
  return Math.min(Math.trunc(retryAfterMs), MAX_KIRO_RETRY_AFTER_MS);
}

/** Test hook. */
export function resetKiroRateLimitCooldowns(): void {
  rateLimitEvents.clear();
}
