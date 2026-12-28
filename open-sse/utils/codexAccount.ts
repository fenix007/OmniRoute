const CODEX_AUTH_CLAIM = "https://api.openai.com/auth";
const CODEX_RESIDENCY_HEADER = "x-openai-internal-codex-residency";
const CODEX_UNCONSTRAINED_RESIDENCY = "no_constraint";
const CODEX_RESIDENCY_VALUE = /^[A-Za-z0-9_.-]{1,32}$/;

function decodeCodexAuthClaim(accessToken: unknown): Record<string, unknown> | null {
  if (typeof accessToken !== "string") return null;
  const parts = accessToken.split(".");
  if (parts.length !== 3 || parts[1].length > 16384) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const auth = payload?.[CODEX_AUTH_CLAIM];
    return auth && typeof auth === "object" && !Array.isArray(auth)
      ? (auth as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function resolveCodexAccountId(
  accessToken: unknown,
  providerSpecificData?: Record<string, unknown> | null
): string | null {
  const validAccountId = (value: unknown): string | null =>
    typeof value === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(value) ? value : null;
  const auth = decodeCodexAuthClaim(accessToken);
  const accountId = validAccountId(auth?.chatgpt_account_id);
  if (accountId) return accountId;
  return (
    validAccountId(providerSpecificData?.workspaceId) ||
    validAccountId(providerSpecificData?.chatgptAccountId) ||
    validAccountId(providerSpecificData?.accountId)
  );
}

/**
 * Resolve the workspace residency declared by a Codex OAuth access token.
 * The first present claim of `chatgpt_data_residency`, then `chatgpt_compute_residency`
 * is authoritative; `no_constraint`, unsafe values, or non-JWT tokens yield null.
 */
export function codexResidencyFromToken(accessToken: unknown): string | null {
  const auth = decodeCodexAuthClaim(accessToken);
  if (!auth) return null;
  for (const claim of [auth.chatgpt_data_residency, auth.chatgpt_compute_residency]) {
    if (typeof claim !== "string") continue;
    const value = claim.trim();
    if (!value) continue;
    if (value.toLowerCase() === CODEX_UNCONSTRAINED_RESIDENCY) return null;
    return CODEX_RESIDENCY_VALUE.test(value) ? value : null;
  }
  return null;
}

/**
 * Residency-enforced ChatGPT workspaces return 401 `Workspace is not authorized in this region`
 * unless requests declare the residency from their OAuth access token. Preserves any existing
 * residency header (case-insensitively) and sends nothing when the token declares no constraint.
 */
export function applyCodexResidencyHeader(
  headers: Record<string, string>,
  accessToken: unknown
): void {
  if (Object.keys(headers).some((name) => name.toLowerCase() === CODEX_RESIDENCY_HEADER)) return;
  const residency = codexResidencyFromToken(accessToken);
  if (residency) headers[CODEX_RESIDENCY_HEADER] = residency;
}

/**
 * Native Codex OAuth accounts always require `store: false` on `/codex/responses`;
 * `providerSpecificData.openaiStoreEnabled` is only allowed for API-key Codex credentials.
 */
export function canUseCodexStoreOptIn(
  credentials?: {
    apiKey?: unknown;
    accessToken?: unknown;
    providerSpecificData?: unknown;
  } | null
): boolean {
  const psd = credentials?.providerSpecificData;
  const explicitStore =
    psd && typeof psd === "object" && !Array.isArray(psd)
      ? (psd as Record<string, unknown>).openaiStoreEnabled === true
      : false;
  if (!explicitStore) return false;
  return Boolean(credentials?.apiKey) && !credentials?.accessToken;
}
