const TERMINAL_CODEX_OAUTH_MARKERS = [
  "invalidated oauth token",
  "authentication token has been invalidated",
] as const;

function normalizeErrorText(value: unknown): string {
  if (typeof value === "string") return value.toLowerCase();
  if (value == null) return "";

  try {
    return JSON.stringify(value).toLowerCase();
  } catch {
    return "";
  }
}

/**
 * OpenAI emits these messages when the current OAuth access token has been
 * invalidated. Live requests should fail over immediately without blocking on
 * a refresh, while a single serialized background `unauthorized_recovery`
 * refresh checks whether the refresh_token can still mint a fresh access token.
 */
export function isTerminalCodexOAuthFailure(params: {
  provider: string;
  status: number;
  message?: unknown;
  responseBody?: unknown;
}): boolean {
  if (params.provider !== "codex" || params.status !== 401) return false;

  const errorText = `${normalizeErrorText(params.message)} ${normalizeErrorText(
    params.responseBody
  )}`;
  return TERMINAL_CODEX_OAUTH_MARKERS.some((marker) => errorText.includes(marker));
}

export function buildUnrecoverableRefreshCredentialsUpdate(params: {
  provider: string;
  refreshResult: unknown;
  now?: string;
}): Record<string, unknown> {
  const rawCode =
    params.refreshResult &&
    typeof params.refreshResult === "object" &&
    "code" in params.refreshResult &&
    typeof (params.refreshResult as { code?: unknown }).code === "string" &&
    (params.refreshResult as { code: string }).code.trim().length > 0
      ? (params.refreshResult as { code: string }).code.trim()
      : "unrecoverable_refresh_error";
  const now = params.now ?? new Date().toISOString();
  const label = params.provider ? params.provider.toUpperCase() : "OAUTH";

  return {
    testStatus: "expired",
    isActive: false,
    errorCode: rawCode,
    lastErrorType: "unrecoverable_refresh_error",
    lastErrorSource: "oauth",
    lastError: `${label} OAuth refresh rejected (${rawCode}). Re-authentication required.`,
    lastErrorAt: now,
  };
}

export interface CodexBackgroundRecoveryDeps {
  connectionId?: string | null;
  credentials: Record<string, unknown>;
  parsedMessage?: string | null;
  refreshCredentials: (
    credentials: Record<string, unknown>,
    persistFn: ((refreshResult: Record<string, unknown>) => Promise<void>) | undefined
  ) => Promise<unknown>;
  onCredentialsRefreshed?: (update: Record<string, unknown>) => Promise<void>;
  wasRefreshTokenRotated: (attempted: string | null, latest: string | null | undefined) => boolean;
  getLatestRefreshToken?: (connectionId: string) => Promise<string | null>;
  isUnrecoverableRefreshError: (result: unknown) => boolean;
  log?: {
    info?: (tag: string, message: string) => void;
    warn?: (tag: string, message: string) => void;
  } | null;
}

const activeBackgroundCodexRecoveries = new Map<string, Promise<void>>();

/**
 * Run a single serialized background `unauthorized_recovery` refresh after an
 * invalidated-token 401 on Codex. Deduplicated per connection so a burst of
 * failing requests never fans out concurrent refreshes.
 */
export function scheduleCodexBackgroundUnauthorizedRecovery(
  deps: CodexBackgroundRecoveryDeps
): Promise<void> {
  const connectionId =
    typeof deps.connectionId === "string" && deps.connectionId.trim().length > 0
      ? deps.connectionId.trim()
      : typeof deps.credentials?.connectionId === "string" &&
          deps.credentials.connectionId.trim().length > 0
        ? deps.credentials.connectionId.trim()
        : null;

  const dedupeKey =
    connectionId ||
    (typeof deps.credentials?.refreshToken === "string" && deps.credentials.refreshToken
      ? `rt:${deps.credentials.refreshToken}`
      : null);

  if (dedupeKey) {
    const existing = activeBackgroundCodexRecoveries.get(dedupeKey);
    if (existing) return existing;
  }

  const task = (async () => {
    const attemptedRefreshToken =
      typeof deps.credentials?.refreshToken === "string" ? deps.credentials.refreshToken : null;

    if (!attemptedRefreshToken) {
      if (deps.onCredentialsRefreshed) {
        await deps.onCredentialsRefreshed({
          testStatus: "expired",
          isActive: false,
          errorCode: "no_refresh_token",
          lastErrorType: "no_refresh_token",
          lastErrorSource: "oauth",
          lastError: "Codex OAuth token invalidated and no refresh token is available.",
          lastErrorAt: new Date().toISOString(),
        });
      }
      return;
    }

    let persistFnRan = false;
    const persistFn = deps.onCredentialsRefreshed
      ? async (refreshResult: Record<string, unknown>) => {
          persistFnRan = true;
          Object.assign(deps.credentials, refreshResult);
          await deps.onCredentialsRefreshed!({
            ...refreshResult,
            testStatus: "active",
            isActive: true,
          });
        }
      : undefined;

    let refreshResult: unknown = null;
    try {
      refreshResult = await deps.refreshCredentials(
        { ...deps.credentials, refreshReason: "unauthorized_recovery" },
        persistFn
      );
    } catch (err) {
      deps.log?.warn?.(
        "TOKEN",
        `CODEX | background unauthorized_recovery refresh threw: ${err instanceof Error ? err.message : String(err)}`
      );
      refreshResult = null;
    }

    const refreshedAccessToken =
      refreshResult &&
      typeof refreshResult === "object" &&
      typeof (refreshResult as { accessToken?: unknown }).accessToken === "string"
        ? (refreshResult as { accessToken: string }).accessToken
        : null;

    if (refreshedAccessToken) {
      deps.log?.info?.("TOKEN", "CODEX | background unauthorized_recovery refresh succeeded");
      if (!persistFnRan && deps.onCredentialsRefreshed) {
        Object.assign(deps.credentials, refreshResult as Record<string, unknown>);
        await deps.onCredentialsRefreshed({
          ...(refreshResult as Record<string, unknown>),
          testStatus: "active",
          isActive: true,
        });
      }
      return;
    }

    if (deps.isUnrecoverableRefreshError(refreshResult) && deps.onCredentialsRefreshed) {
      let alreadyRotated = false;
      if (connectionId && deps.getLatestRefreshToken) {
        try {
          const latestRefreshToken = await deps.getLatestRefreshToken(connectionId);
          if (deps.wasRefreshTokenRotated(attemptedRefreshToken, latestRefreshToken)) {
            alreadyRotated = true;
            deps.log?.warn?.(
              "TOKEN",
              "CODEX | background recovery skipped deactivation because refresh_token was already rotated"
            );
          }
        } catch {
          // Fall through to deactivation when DB lookup fails.
        }
      }
      if (!alreadyRotated) {
        await deps.onCredentialsRefreshed(
          buildUnrecoverableRefreshCredentialsUpdate({
            provider: "codex",
            refreshResult,
          })
        );
      }
      return;
    }

    // Transient refresh failure (network/timeout/5xx): park the connection as
    // expired without clearing isActive or fabricating a terminal refresh code,
    // so routing skips it while tokenHealthCheck can probe/recover it later.
    if (deps.onCredentialsRefreshed) {
      await deps.onCredentialsRefreshed({
        testStatus: "expired",
        errorCode: "oauth_token_invalidated",
        lastErrorType: "oauth_token_invalidated",
        lastErrorSource: "oauth",
        lastError:
          deps.parsedMessage ||
          "[401]: Encountered invalidated oauth token; background refresh failed transiently",
        lastErrorAt: new Date().toISOString(),
      });
    }
  })()
    .catch((err) => {
      deps.log?.warn?.(
        "TOKEN",
        `CODEX | background unauthorized_recovery failed unexpectedly: ${err instanceof Error ? err.message : String(err)}`
      );
    })
    .finally(() => {
      if (dedupeKey) activeBackgroundCodexRecoveries.delete(dedupeKey);
    });

  if (dedupeKey) {
    activeBackgroundCodexRecoveries.set(dedupeKey, task);
  }
  return task;
}
