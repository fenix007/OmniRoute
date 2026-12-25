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

function extractModelPrefix(modelId: unknown): string | null {
  if (typeof modelId !== "string") return null;
  const slash = modelId.indexOf("/");
  if (slash <= 0) return null;
  return modelId.slice(0, slash).trim().toLowerCase() || null;
}

/**
 * Filters `/v1/models` catalog entries against `OMNIROUTE_MODELS_CATALOG_ALLOWLIST`
 * and `OMNIROUTE_MODELS_CATALOG_DISABLE_AUTO`. Never affects request-time routing
 * or combo fallback targets.
 */
export function filterModelsByCatalogAllowlist<T extends Record<string, unknown>>(
  models: T[],
  allowlist: Set<string> | null,
  aliasToProviderId: Record<string, string> = {},
  env: NodeJS.ProcessEnv = process.env
): T[] {
  const disableAuto = isAutoCombosCatalogDisabled(allowlist, env);
  if (allowlist === null && !disableAuto) return models;

  return models.filter((model) => {
    const id = typeof model.id === "string" ? model.id : "";
    const isAutoEntry = id === "auto" || id.startsWith("auto/");
    if (isAutoEntry) {
      return !disableAuto && (allowlist === null || allowlist.has("auto"));
    }

    if (allowlist === null) return true;

    const ownedBy = typeof model.owned_by === "string" ? model.owned_by.trim().toLowerCase() : "";
    if (ownedBy === "combo") {
      return allowlist.has("combo");
    }

    const idPrefix = extractModelPrefix(id);
    const rootPrefix = extractModelPrefix(model.root);
    const canonicalFromId = idPrefix ? aliasToProviderId[idPrefix] : undefined;
    const canonicalFromRoot = rootPrefix ? aliasToProviderId[rootPrefix] : undefined;
    const canonicalFromOwnedBy = ownedBy ? aliasToProviderId[ownedBy] : undefined;

    return isProviderAllowedInCatalog(
      allowlist,
      ownedBy,
      idPrefix,
      rootPrefix,
      canonicalFromId,
      canonicalFromRoot,
      canonicalFromOwnedBy
    );
  });
}

export function isUnrestrictedCatalogKeyMeta(keyMeta: CatalogKeyMetaLike | null | undefined): boolean {
  if (!keyMeta) return true;
  if (Array.isArray(keyMeta.allowedQuotas) && keyMeta.allowedQuotas.length > 0) return false;
  if (Array.isArray(keyMeta.allowedModels) && keyMeta.allowedModels.length > 0) return false;
  if (Array.isArray(keyMeta.blockedModels) && keyMeta.blockedModels.length > 0) return false;
  if (keyMeta.disableNonPublicModels === true) return false;
  return true;
}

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
