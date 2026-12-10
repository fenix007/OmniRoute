import { createHash } from "node:crypto";
import { deriveCodexWorkspaceInfo } from "@/lib/oauth/providers/codex";
import { PROVIDERS, OAUTH_ENDPOINTS } from "../config/constants.ts";
import { runWithProxyContext } from "../utils/proxyFetch.ts";
import { extractOAuthErrorCode } from "./tokenRefreshUtils.ts";

interface CodexRefreshLogger {
  warn?: (tag: string, message: string, details?: unknown) => void;
  error?: (tag: string, message: string, details?: unknown) => void;
  info?: (tag: string, message: string, details?: unknown) => void;
}

const CODEX_REFRESH_TIMEOUT_MS = 45_000;
const CODEX_REJECTED_REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
const CODEX_REJECTED_REFRESH_MAX = 500;
const rejectedCodexRefreshTokens = new Map<
  string,
  { until: number; result: { error: string; code: string } }
>();

const CODEX_UNRECOVERABLE_ERROR_CODES = new Set([
  "refresh_token_reused",
  "refresh_token_invalidated",
  "refresh_token_expired",
  "invalid_grant",
  "token_expired",
  "invalid_token",
  "revoked",
]);

export function _clearRejectedCodexRefreshTokens(): void {
  rejectedCodexRefreshTokens.clear();
}

function hashCodexRefreshToken(refreshToken: string): string {
  return createHash("sha256").update(refreshToken).digest("hex");
}

function extractJwtExpiresAtIso(token: unknown): string | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const exp = payload?.exp;
    if (typeof exp === "number" && Number.isFinite(exp) && exp > 0) {
      return new Date(exp * 1000).toISOString();
    }
  } catch {
    // Non-JWT or malformed payload — fall back to expires_in.
  }
  return null;
}

function getCodexRefreshTokenHash(refreshToken: string): string | null {
  return typeof refreshToken === "string" && refreshToken.length > 0
    ? hashCodexRefreshToken(refreshToken)
    : null;
}

function getRejectedRefreshToken(
  tokenHash: string | null,
  log: CodexRefreshLogger | null | undefined
) {
  const now = Date.now();
  for (const [hash, cached] of rejectedCodexRefreshTokens) {
    if (cached.until <= now) rejectedCodexRefreshTokens.delete(hash);
  }
  const previouslyRejected = tokenHash ? rejectedCodexRefreshTokens.get(tokenHash) : null;
  if (!previouslyRejected) return null;
  log?.warn?.(
    "TOKEN_REFRESH",
    "Codex refresh token was previously rejected by Auth0; skipping replay.",
    {
      errorCode: previouslyRejected.result.code,
    }
  );
  return previouslyRejected.result;
}

function rememberRejected(tokenHash: string | null, code: string) {
  const result = { error: "unrecoverable_refresh_error", code };
  if (!tokenHash) return result;
  if (rejectedCodexRefreshTokens.size >= CODEX_REJECTED_REFRESH_MAX) {
    const oldestKey = rejectedCodexRefreshTokens.keys().next().value;
    if (oldestKey !== undefined) rejectedCodexRefreshTokens.delete(oldestKey);
  }
  rejectedCodexRefreshTokens.set(tokenHash, {
    until: Date.now() + CODEX_REJECTED_REFRESH_TTL_MS,
    result,
  });
  return result;
}

function readRefreshErrorCode(errorText: string): string | null {
  try {
    const parsed = JSON.parse(errorText);
    const code = parsed?.error?.code || (typeof parsed?.error === "string" ? parsed.error : null);
    if (code) return code;
  } catch {
    // Non-JSON response. Fall back to the shared extractor.
  }
  return extractOAuthErrorCode(errorText);
}

async function handleRejectedRefresh(
  response: Response,
  tokenHash: string | null,
  log: CodexRefreshLogger | null | undefined
) {
  const errorText = await response.text();
  const status = response.status;
  const errorCode = readRefreshErrorCode(errorText);
  if (
    (status === 400 || status === 401) &&
    errorCode &&
    CODEX_UNRECOVERABLE_ERROR_CODES.has(errorCode)
  ) {
    log?.error?.(
      "TOKEN_REFRESH",
      "Codex refresh token already used or invalid. Re-authentication required.",
      {
        status,
        errorCode,
      }
    );
    return rememberRejected(tokenHash, errorCode);
  }
  // An unrecognized 401 still means the refresh credential itself was rejected.
  // Retrying the same credential cannot recover it. 429 and 5xx remain transient.
  if (status === 401) {
    const code = errorCode || "unauthorized";
    log?.error?.(
      "TOKEN_REFRESH",
      "Codex OAuth token endpoint returned 401. Re-authentication required.",
      {
        status,
        errorCode: code,
      }
    );
    return rememberRejected(tokenHash, code);
  }
  log?.error?.("TOKEN_REFRESH", "Failed to refresh Codex token", { status, error: errorText });
  return null;
}

interface CodexRefreshResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  id_token?: string;
}

function readRefreshedCredentials(
  tokens: CodexRefreshResponse,
  previousRefreshToken: string,
  refreshReason: "proactive_expiry" | "unauthorized_recovery",
  log: CodexRefreshLogger | null | undefined
) {
  log?.info?.("TOKEN_REFRESH", "Successfully refreshed Codex token", {
    hasNewAccessToken: !!tokens.access_token,
    hasNewRefreshToken: !!tokens.refresh_token,
    expiresIn: tokens.expires_in,
    refreshReason,
  });

  // Refresh subscription metadata from the new id_token without changing the
  // account's existing workspace binding.
  const workspaceInfo = deriveCodexWorkspaceInfo(tokens.id_token);
  const refreshedPlanType = workspaceInfo?.workspacePlanType;
  const refreshedSubscriptionMetadata = workspaceInfo
    ? {
        subscriptionActiveStart: workspaceInfo.subscriptionActiveStart,
        subscriptionActiveUntil: workspaceInfo.subscriptionActiveUntil,
        subscriptionLastCheckedAt: workspaceInfo.subscriptionLastCheckedAt,
      }
    : null;
  const jwtExpiresAt = extractJwtExpiresAtIso(tokens.access_token);

  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || previousRefreshToken,
    expiresIn: tokens.expires_in,
    ...(jwtExpiresAt ? { expiresAt: jwtExpiresAt } : {}),
    ...(refreshedPlanType
      ? {
          providerSpecificDataPatch: {
            workspacePlanType: refreshedPlanType,
            ...refreshedSubscriptionMetadata,
          },
        }
      : {}),
  };
}

/**
 * Specialized refresh for Codex (OpenAI) OAuth tokens.
 * OpenAI uses rotating (one-time-use) refresh tokens.
 * Returns { error: 'unrecoverable_refresh_error', code } when the token has already been
 * consumed or is invalid, so callers can stop retrying and request re-authentication.
 */
export async function refreshCodexToken(
  refreshToken: string,
  log: CodexRefreshLogger | null | undefined,
  proxyConfig: unknown = null,
  options: { refreshReason?: "proactive_expiry" | "unauthorized_recovery" } = {}
) {
  const tokenHash = getCodexRefreshTokenHash(refreshToken);
  const previouslyRejected = getRejectedRefreshToken(tokenHash, log);
  if (previouslyRejected) return previouslyRejected;

  const refreshReason =
    options?.refreshReason === "unauthorized_recovery"
      ? "unauthorized_recovery"
      : "proactive_expiry";

  try {
    const response = await runWithProxyContext(proxyConfig, () =>
      fetch(OAUTH_ENDPOINTS.openai.token, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        // Body intentionally omits `scope`. RFC 6749 §6 makes scope optional on a
        // refresh_token grant (the server reuses the originally-granted scope when
        // absent). Including `scope` causes Auth0 (which OpenAI Codex OAuth is
        // built on) to treat the request as a re-scope, which can invalidate
        // sibling refresh_token families on the same client_id. Matches the
        // official Codex AuthAPI / bb-plugin-airouter-pool contract.
        body: JSON.stringify({
          client_id: PROVIDERS.codex.clientId,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          refresh_reason: refreshReason,
        }),
        signal: AbortSignal.timeout(CODEX_REFRESH_TIMEOUT_MS),
      })
    );

    if (!response.ok) {
      return await handleRejectedRefresh(response, tokenHash, log);
    }
    const tokens = await response.json();
    return readRefreshedCredentials(tokens, refreshToken, refreshReason, log);
  } catch (error) {
    log?.error?.("TOKEN_REFRESH", `Network error refreshing Codex token: ${error.message}`);
    return null;
  }
}
