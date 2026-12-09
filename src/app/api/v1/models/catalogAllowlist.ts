import { createHash } from "node:crypto";

export interface CatalogKeyMetaLike {
  allowedQuotas?: string[] | null;
  allowedModels?: string[] | null;
  blockedModels?: string[] | null;
  disableNonPublicModels?: boolean | null;
}

const CANONICAL_ALLOWLIST_ALIASES: Record<string, string[]> = {
  codex: ["cx"],
  cx: ["codex"],
  kiro: ["kr"],
  kr: ["kiro"],
  opencode: ["oc"],
  oc: ["opencode"],
  openrouter: ["or"],
  or: ["openrouter"],
};

/**
 * Parses `OMNIROUTE_MODELS_CATALOG_ALLOWLIST` (comma-separated provider IDs /
 * aliases, plus `"combo"` for user-configured combos and `"auto"` for built-in
 * `auto/*` virtual combos). Returns `null` when unset/empty so default catalog
 * behavior is unchanged.
 */
export function parseModelsCatalogAllowlist(
  env: NodeJS.ProcessEnv = process.env
): Set<string> | null {
  const raw = env.OMNIROUTE_MODELS_CATALOG_ALLOWLIST;
  if (typeof raw !== "string" || raw.trim().length === 0) return null;

  const allowed = new Set<string>();
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    allowed.add(token);
    for (const extra of CANONICAL_ALLOWLIST_ALIASES[token] || []) {
      allowed.add(extra);
    }
  }
  return allowed.size > 0 ? allowed : null;
}

export function getCatalogAllowlistCacheSignature(env: NodeJS.ProcessEnv = process.env): string {
  const rawList = (env.OMNIROUTE_MODELS_CATALOG_ALLOWLIST || "").trim().toLowerCase();
  const disableAuto = env.OMNIROUTE_MODELS_CATALOG_DISABLE_AUTO === "true" ? "1" : "0";
  return `${rawList}|${disableAuto}`;
}

export function isAutoCombosCatalogDisabled(
  allowlist: Set<string> | null,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.OMNIROUTE_MODELS_CATALOG_DISABLE_AUTO === "true") return true;
  if (allowlist !== null && !allowlist.has("auto")) return true;
  return false;
}

export function isProviderAllowedInCatalog(
  allowlist: Set<string> | null,
  ...keys: Array<string | null | undefined>
): boolean {
  if (allowlist === null) return true;
  for (const key of keys) {
    if (typeof key !== "string") continue;
    const normalized = key.trim().toLowerCase();
    if (normalized.length > 0 && allowlist.has(normalized)) {
      return true;
    }
  }
  return false;
}

export function isUnrestrictedCatalogKeyMeta(keyMeta: CatalogKeyMetaLike | null | undefined): boolean {
  if (!keyMeta) return true;
  if (Array.isArray(keyMeta.allowedQuotas) && keyMeta.allowedQuotas.length > 0) return false;
  if (Array.isArray(keyMeta.allowedModels) && keyMeta.allowedModels.length > 0) return false;
  if (Array.isArray(keyMeta.blockedModels) && keyMeta.blockedModels.length > 0) return false;
  if (keyMeta.disableNonPublicModels === true) return false;
  return true;
}

/**
 * Coalesces all unrestricted API keys (no per-key model/quota ACL) onto one
 * shared cache entry so N distinct users do not each trigger a full catalog build.
 */
export function buildCatalogKeyScope(
  apiKey: string | null | undefined,
  keyMeta: CatalogKeyMetaLike | null | undefined
): string {
  if (!apiKey || isUnrestrictedCatalogKeyMeta(keyMeta)) {
    return "unrestricted";
  }
  const normalized = JSON.stringify({
    q: keyMeta?.allowedQuotas || [],
    a: keyMeta?.allowedModels || [],
    b: keyMeta?.blockedModels || [],
    d: Boolean(keyMeta?.disableNonPublicModels),
  });
  return `scoped:${createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`;
}
