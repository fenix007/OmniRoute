// @ts-nocheck
// Extracted from open-sse/services/tokenRefresh.ts — see ../shared.ts for
// provenance notes (ported idea from KooshaPari's PR #7338, redone on tip).
import { createHash } from "node:crypto";
import { PROVIDERS, OAUTH_ENDPOINTS } from "../../../config/constants.ts";
import { runCommittedWithProxyContext } from "../../../utils/proxyFetch.ts";
import { sanitizeErrorMessage } from "../../../utils/errorSanitization.ts";
import { buildFormParams } from "../shared.ts";
import { isPassiveCodex } from "../passiveCodex.ts";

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

export interface RefreshCodexTokenOptions {
  refreshReason?: "proactive_expiry" | "unauthorized_recovery";
  skipDeadTokenCache?: boolean;
}

/**
 * Specialized refresh for Codex (OpenAI) OAuth tokens.
 * OpenAI uses rotating (one-time-use) refresh tokens.
 * Returns { error: 'unrecoverable_refresh_error', code } when the token has already been
 * consumed or is invalid, so callers can stop retrying and request re-authentication.
 */
export async function refreshCodexToken(
  refreshToken,
  log,
  proxyConfig: unknown = null,
  options: RefreshCodexTokenOptions = {}
) {
  if (isPassiveCodex("codex")) return { error: "refresh_disabled" };
  const tokenHash =
    typeof refreshToken === "string" && refreshToken.length > 0
      ? hashCodexRefreshToken(refreshToken)
      : null;
  const now = Date.now();
  for (const [hash, cached] of rejectedCodexRefreshTokens) {
    if (cached.until <= now) rejectedCodexRefreshTokens.delete(hash);
  }
  if (!options?.skipDeadTokenCache && tokenHash) {
    const previouslyRejected = rejectedCodexRefreshTokens.get(tokenHash);
    if (previouslyRejected) {
      log?.warn?.(
        "TOKEN_REFRESH",
        "Codex refresh token was previously rejected by Auth0; skipping replay.",
        { errorCode: previouslyRejected.result.code }
      );
      return previouslyRejected.result;
    }
  }

  const rememberRejected = (code: string) => {
    const result = { error: "unrecoverable_refresh_error", code };
    if (!options?.skipDeadTokenCache && tokenHash) {
      if (rejectedCodexRefreshTokens.size >= CODEX_REJECTED_REFRESH_MAX) {
        const oldestKey = rejectedCodexRefreshTokens.keys().next().value;
        if (oldestKey !== undefined) rejectedCodexRefreshTokens.delete(oldestKey);
      }
      rejectedCodexRefreshTokens.set(tokenHash, {
        until: Date.now() + CODEX_REJECTED_REFRESH_TTL_MS,
        result,
      });
    }
    return result;
  };

  const refreshReason =
    options?.refreshReason === "unauthorized_recovery"
      ? "unauthorized_recovery"
      : options?.refreshReason === "proactive_expiry"
        ? "proactive_expiry"
        : null;

  try {
    // Body intentionally omits `scope`. RFC 6749 §6 makes scope optional on a
    // refresh_token grant (the server reuses the originally-granted scope when
    // absent). Including `scope` causes Auth0 (which OpenAI Codex OAuth is
    // built on) to treat the request as a re-scope, which can invalidate
    // sibling refresh_token families on the same client_id.
    const requestInit = refreshReason
      ? {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: PROVIDERS.codex.clientId,
            refresh_reason: refreshReason,
          }),
          signal: AbortSignal.timeout(CODEX_REFRESH_TIMEOUT_MS),
        }
      : {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: buildFormParams({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: PROVIDERS.codex.clientId,
          }),
          signal: AbortSignal.timeout(CODEX_REFRESH_TIMEOUT_MS),
        };

    const response = await runCommittedWithProxyContext(proxyConfig, () =>
      fetch(OAUTH_ENDPOINTS.openai.token, requestInit)
    );

    if (!response.ok) {
      const errorText = await response.text();

      // Detect unrecoverable "refresh_token_reused" or "invalid_grant" error from OpenAI
      // This means the token was already consumed or has expired.
      // Retrying with the same token will never succeed.
      let errorCode = null;
      try {
        const parsed = JSON.parse(errorText);
        errorCode =
          parsed?.error?.code || (typeof parsed?.error === "string" ? parsed.error : null);
      } catch {
        // not JSON, ignore
      }

      if (typeof errorCode === "string" && CODEX_UNRECOVERABLE_ERROR_CODES.has(errorCode)) {
        log?.error?.(
          "TOKEN_REFRESH",
          "Codex refresh token already used or invalid. Re-authentication required.",
          {
            status: response.status,
            errorCode,
          }
        );
        return rememberRejected(errorCode);
      }

      // Defense-in-depth (port from decolua/9router#1821): any 401 from OpenAI's
      // OAuth token endpoint means the refresh credential itself was rejected
      // (e.g. rotated away, or a payload variant whose code we do not yet
      // recognize — OpenAI has shipped both `token_expired` and the bare
      // "Could not validate your token" message). Retrying with the same dead
      // refresh token will never succeed; surface re-auth instead of looping.
      // 429 / 5xx remain transient and fall through to the retryable branch.
      if (response.status === 401) {
        const code = errorCode || "unauthorized";
        log?.error?.(
          "TOKEN_REFRESH",
          "Codex OAuth token endpoint returned 401. Re-authentication required.",
          {
            status: response.status,
            errorCode: code,
          }
        );
        return rememberRejected(code);
      }

      log?.error?.("TOKEN_REFRESH", "Failed to refresh Codex token", {
        status: response.status,
        // The OAuth server can echo the refresh token or client secret back in its error body.
        error: sanitizeErrorMessage(errorText),
      });
      return null;
    }

    const tokens = await response.json();
    const jwtExpiresAt = extractJwtExpiresAtIso(tokens.access_token);

    log?.info?.("TOKEN_REFRESH", "Successfully refreshed Codex token", {
      hasNewAccessToken: !!tokens.access_token,
      hasNewRefreshToken: !!tokens.refresh_token,
      expiresIn: tokens.expires_in,
      ...(refreshReason ? { refreshReason } : {}),
    });

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || refreshToken,
      expiresIn: tokens.expires_in,
      ...(jwtExpiresAt ? { expiresAt: jwtExpiresAt } : {}),
    };
  } catch (error) {
    log?.error?.("TOKEN_REFRESH", `Network error refreshing Codex token: ${error.message}`);
    return null;
  }
}
