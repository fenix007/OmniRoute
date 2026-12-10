import { getModelCatalogCacheVersion } from "@/lib/db/readCache";

// #6408 — Concurrent GET /v1/models requests serialized (~1.2s each × N). The
// per-request builder walks 8 registries + hits SQLite for connections, combos,
// custom models, and aliases; under Next.js single-threaded App Router request
// handling, N concurrent calls execute back-to-back and the Nth completes
// N × single-request latency (linear staircase reproduced in the issue).
//
// Fix: coalesce identical concurrent requests onto a single in-flight promise,
// then memoize the serialized body for a short window so a burst (SDK startup,
// multi-tab dashboard poll) returns from cache. Auth-rejection paths are NOT
// cached (they depend on live session state — dashboard cookies, API key).
type CachedCatalog = {
  body: string;
  headers: Record<string, string>;
  status: number;
  expiresAt: number;
};
// The catalog is expensive to serialize and Codex cancels discovery after about
// five seconds. Catalog-affecting writes bump `modelCatalogCacheVersion`, so a
// longer TTL keeps routine refreshes fast without delaying model updates.
export const CATALOG_CACHE_TTL_MS = 60_000;
export const catalogCache = new Map<string, CachedCatalog>();
export const catalogInFlight = new Map<string, Promise<CachedCatalog>>();

// Test hook — increments each time the full catalog builder runs. Used by
// tests/unit/v1-models-concurrent-6408.test.ts to prove concurrent requests
// share one execution. Not part of the public API; do not read from app code.
let _catalogBuilderRuns = 0;
export function noteCatalogBuilderRun(): void {
  _catalogBuilderRuns++;
}
export function __resetCatalogBuilderRunsForTest(): void {
  _catalogBuilderRuns = 0;
  catalogCache.clear();
  catalogInFlight.clear();
  lastSeenCatalogCacheVersion = getModelCatalogCacheVersion();
}
export function __getCatalogBuilderRunsForTest(): number {
  return _catalogBuilderRuns;
}

// Tracks the model-catalog cache version (src/lib/db/readCache.ts) as of the last
// cache access. invalidateDbCache() bumps that version on every settings/connections/
// combos/pricing write; when it moves on, every memoized entry here was built from
// state that no longer holds, so drop them all rather than keying by version (which
// would leak one Map entry per version forever instead of ever pruning old ones).
let lastSeenCatalogCacheVersion = getModelCatalogCacheVersion();
export function dropCatalogCacheIfStateChanged(): void {
  const currentVersion = getModelCatalogCacheVersion();
  if (currentVersion === lastSeenCatalogCacheVersion) return;
  lastSeenCatalogCacheVersion = currentVersion;
  catalogCache.clear();
  // Deliberately NOT clearing catalogInFlight: an in-flight build already reads live
  // DB/settings state as of when it started, so letting it finish and populate the
  // (now-current) cache entry is correct — clearing it would just force a redundant
  // second builder run for requests that arrive mid-flight.
}
