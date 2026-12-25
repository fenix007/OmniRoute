/**
 * Short-term health and overload quarantine for Codex connections, used to
 * steer *new* sessions away from accounts the backend is currently throttling
 * and to keep repeatedly overloaded accounts out of rotation via escalating
 * cooldowns.
 *
 * Production shows two clusters of equally-planned accounts: some answer with
 * "servers are currently overloaded" 502s and high slow-start/TTFT latency,
 * while others stay fast. Quota-deadline routing alone keeps feeding throttled
 * accounts because their unspent quota grows their idle deficit. Pinned
 * sessions never consult the health multiplier (eviction on failure handles
 * those), so it only shapes selection for sessions without a pin.
 *
 * State is in-memory and decays on its own: overload events older than
 * OVERLOAD_WINDOW_MS and latency events older than LATENCY_WINDOW_MS are
 * dropped, so a demoted account returns to rotation without new traffic.
 */

const OVERLOAD_WINDOW_MS = 90 * 60_000;
/** Overload events lose half their weight every OVERLOAD_HALF_LIFE_MS. */
const OVERLOAD_HALF_LIFE_MS = 15 * 60_000;
/** Latency window for TTFT and slow-start observations. */
const LATENCY_WINDOW_MS = 15 * 60_000;
/** Escalating cooldowns (1st, 2nd, 3rd+ overload in OVERLOAD_WINDOW_MS). */
const OVERLOAD_COOLDOWN_TIERS_MS = [2 * 60_000, 10 * 60_000, 30 * 60_000] as const;
/** TTFT samples needed on a connection before its latency is trusted. */
const MIN_TTFT_SAMPLES = 5;
/** A connection only counts as slow once its median TTFT exceeds the pool's by this much. */
const SLOW_RATIO = 1.3;
/** Slow-start count required before excess slow starts demote a connection. */
const MIN_SLOW_STARTS = 3;
const SLOW_START_EXCESS_WEIGHT = 0.5;
const MIN_FACTOR = 0.02;
const MAX_SAMPLES = 200;

const OVERLOAD_PATTERN =
  /overloaded|at capacity|server_is_overloaded|service_unavailable|temporarily unavailable/i;
// Structured codes/types must match explicit overload signals and NEVER match
// the generic HTTP-503 default code "service_unavailable" synthesized by buildErrorBody().
const OVERLOAD_CODE_PATTERN =
  /overloaded|at[_ -]?capacity|server_is_overloaded|capacity_exhausted/i;

interface ConnectionEvents {
  overloads: number[];
  ttft: Array<{ at: number; ms: number }>;
  /** Attempts with no useful output yet at the slow-start threshold (censored TTFT). */
  slowStarts: number[];
}

const events = new Map<string, ConnectionEvents>();

function entry(connectionId: string): ConnectionEvents {
  let current = events.get(connectionId);
  if (!current) {
    current = { overloads: [], ttft: [], slowStarts: [] };
    events.set(connectionId, current);
  }
  return current;
}

function prune(current: ConnectionEvents, nowMs: number): void {
  const overloadCutoff = nowMs - OVERLOAD_WINDOW_MS;
  const latencyCutoff = nowMs - LATENCY_WINDOW_MS;
  current.overloads = current.overloads.filter((at) => at > overloadCutoff).slice(-MAX_SAMPLES);
  current.ttft = current.ttft.filter((sample) => sample.at > latencyCutoff).slice(-MAX_SAMPLES);
  current.slowStarts = current.slowStarts.filter((at) => at > latencyCutoff).slice(-MAX_SAMPLES);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function isCodexProvider(provider: string | null | undefined): boolean {
  if (typeof provider !== "string") return false;
  const normalized = provider.trim().toLowerCase();
  return normalized === "codex" || normalized === "cx";
}

export function isCodexOverloadFailure(
  status: number,
  errorText: unknown,
  errorCode?: unknown,
  errorType?: unknown
): boolean {
  if (status !== 502 && status !== 503 && status !== 529) {
    return false;
  }
  if (typeof errorText === "string" && OVERLOAD_PATTERN.test(errorText)) {
    return true;
  }
  return [errorCode, errorType].some(
    (value) => typeof value === "string" && OVERLOAD_CODE_PATTERN.test(value)
  );
}

export function isCodexAccountOverloadFailure(
  provider: string | null | undefined,
  status: number,
  errorText: unknown,
  errorCode?: unknown,
  errorType?: unknown
): boolean {
  return (
    isCodexProvider(provider) && isCodexOverloadFailure(status, errorText, errorCode, errorType)
  );
}

export function recordCodexOverload(connectionId: string, nowMs = Date.now()): void {
  if (!connectionId) return;
  const current = entry(connectionId);
  current.overloads.push(nowMs);
  prune(current, nowMs);
}

/**
 * Escalating cooldown for Codex overload failures (2m -> 10m -> 30m) based on
 * recent overload count within OVERLOAD_WINDOW_MS.
 */
export function getCodexOverloadCooldownMs(connectionId: string, nowMs = Date.now()): number {
  const current = events.get(connectionId);
  if (!current) return 0;
  prune(current, nowMs);
  const count = current.overloads.length;
  if (count <= 0) return 0;
  return OVERLOAD_COOLDOWN_TIERS_MS[Math.min(count, OVERLOAD_COOLDOWN_TIERS_MS.length) - 1];
}

/**
 * Records a Codex overload failure when applicable and returns its escalated
 * quarantine cooldown in ms (0 for non-Codex or non-overload failures).
 */
export function recordCodexOverloadCooldownMs(
  provider: string | null | undefined,
  connectionId: string,
  status: number,
  errorText: unknown,
  nowMs = Date.now(),
  errorCode?: unknown,
  errorType?: unknown
): number {
  if (
    !isCodexProvider(provider) ||
    !connectionId ||
    !isCodexOverloadFailure(status, errorText, errorCode, errorType)
  ) {
    return 0;
  }
  recordCodexOverload(connectionId, nowMs);
  return getCodexOverloadCooldownMs(connectionId, nowMs);
}

export function recordCodexTtft(connectionId: string, ttftMs: number, nowMs = Date.now()): void {
  if (!connectionId || !Number.isFinite(ttftMs) || ttftMs <= 0) return;
  const current = entry(connectionId);
  current.ttft.push({ at: nowMs, ms: ttftMs });
  prune(current, nowMs);
}

function peerTtftMedian(
  connectionId: string,
  poolIds: readonly string[],
  nowMs: number
): number | null {
  const peers: number[] = [];
  for (const id of poolIds) {
    if (id === connectionId) continue;
    const peer = events.get(id);
    if (!peer) continue;
    prune(peer, nowMs);
    if (peer.ttft.length < MIN_TTFT_SAMPLES) continue;
    const peerMedian = median(peer.ttft.map((sample) => sample.ms));
    if (peerMedian !== null) peers.push(peerMedian);
  }
  return median(peers);
}

function ttftPenaltyFactor(
  current: ConnectionEvents,
  connectionId: string,
  poolIds: readonly string[],
  nowMs: number
): number {
  if (current.ttft.length < MIN_TTFT_SAMPLES) return 1;
  const own = median(current.ttft.map((sample) => sample.ms));
  const poolMedian = peerTtftMedian(connectionId, poolIds, nowMs);
  if (own !== null && poolMedian !== null && own > poolMedian * SLOW_RATIO) {
    return poolMedian / own;
  }
  return 1;
}

function slowStartPenaltyFactor(
  current: ConnectionEvents,
  connectionId: string,
  poolIds: readonly string[],
  nowMs: number
): number {
  const ownCount = current.slowStarts.length;
  if (ownCount < MIN_SLOW_STARTS) return 1;

  const peerCounts: number[] = [];
  for (const id of poolIds) {
    if (id === connectionId) continue;
    const peer = events.get(id);
    if (peer) prune(peer, nowMs);
    peerCounts.push(peer ? peer.slowStarts.length : 0);
  }
  const peerMedian = median(peerCounts);
  const baseline =
    peerMedian === null ? MIN_SLOW_STARTS - 1 : Math.max(MIN_SLOW_STARTS - 1, peerMedian + 1);
  const excess = ownCount - baseline;
  if (excess <= 0) return 1;
  return 1 / (1 + excess * SLOW_START_EXCESS_WEIGHT);
}

/**
 * Multiplier in [MIN_FACTOR, 1] for a connection's routing weight.
 * `poolIds` are the candidates being compared; slowness and slow-start
 * pressure are judged relative to them so a globally slow backend does not
 * demote everyone.
 */
export function codexConnectionHealthFactor(
  connectionId: string,
  poolIds: readonly string[],
  nowMs = Date.now()
): number {
  const current = events.get(connectionId);
  if (!current) return 1;
  prune(current, nowMs);

  const overloadPressure = current.overloads.reduce(
    (total, at) => total + 0.5 ** ((nowMs - at) / OVERLOAD_HALF_LIFE_MS),
    0
  );
  const factor =
    (1 / (1 + overloadPressure)) *
    ttftPenaltyFactor(current, connectionId, poolIds, nowMs) *
    slowStartPenaltyFactor(current, connectionId, poolIds, nowMs);

  return Math.max(MIN_FACTOR, Math.min(1, factor));
}

/**
 * An attempt crossed the slow-start threshold without useful output. Kept
 * apart from TTFT samples; only repeated excess slow starts relative to peers
 * (>= MIN_SLOW_STARTS) reduce the connection's health factor.
 */
export function recordCodexSlowStart(connectionId: string, nowMs = Date.now()): void {
  if (!connectionId) return;
  const current = entry(connectionId);
  current.slowStarts.push(nowMs);
  prune(current, nowMs);
}

/** Slow starts of a connection within the latency window. */
export function codexSlowStartCount(connectionId: string, nowMs = Date.now()): number {
  const current = events.get(connectionId);
  if (!current) return 0;
  prune(current, nowMs);
  return current.slowStarts.length;
}

/** Test hook. */
export function resetCodexConnectionHealth(): void {
  events.clear();
}
