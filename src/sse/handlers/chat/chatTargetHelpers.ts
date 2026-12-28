import { resolveCodexAdvertisedVersion } from "@omniroute/open-sse/config/codexClient.ts";
import { isAstraSlug } from "@omniroute/open-sse/config/gpt62Models.ts";
import {
  clearModelLock,
  clearModelLockExemptingUpstreamResets,
} from "@omniroute/open-sse/services/accountFallback.ts";
import { trustedInternalTestMark } from "@omniroute/open-sse/utils/selfHop.ts";
import { isFeatureFlagEnabled } from "@/shared/utils/featureFlags";
import { markQuotaHealthy } from "../../../domain/quotaCache";

/** The credential-selection flags a combo target may carry. */
export type ComboTargetSelectionFlags = {
  allowRateLimitedConnection?: boolean;
  allowModelLockedConnection?: boolean;
};

/** The combo target fields the availability check reads. */
export type ComboAvailabilityTarget = {
  allowRateLimitedConnection?: boolean;
  ignoreCachedQuotaExhaustion?: boolean;
  connectionId?: string | null;
  expandedConnection?: boolean;
  pinnedSessionAdmission?: boolean;
  stickyConnection?: boolean;
  allowedConnectionIds?: string[] | null;
  executionKey?: string | null;
  providerId?: string | null;
  trafficType?: "production" | "shadow";
};

/** The trusted live combo test's agent guard exemption, also when a safety-net redirect carries it. */
export function hasAgentGuardLiveTestExemption(options: {
  forceLiveComboTest?: boolean;
  agentGuardTrustedLiveTest?: boolean;
}): boolean {
  return options.forceLiveComboTest === true || options.agentGuardTrustedLiveTest === true;
}

/**
 * Credential-selection allowances a combo target may carry: a transiently
 * rate-limited provider, and the last target's same-model retry past the model
 * lock its own first failure created.
 */
export function comboTargetSelectionAllowances(target: ComboTargetSelectionFlags) {
  return {
    ...(target.allowRateLimitedConnection ? { allowRateLimitedConnections: true } : {}),
    ...(target.allowModelLockedConnection ? { allowModelLockedConnections: true } : {}),
  };
}

/** A combo target's traffic type: shadow targets meet the agent guard without recording state. */
export function trafficTypeOf(target: { trafficType?: "production" | "shadow" } | undefined) {
  return target?.trafficType;
}

/** A combo target's selection flags as the booleans handleSingleModelChat takes. */
export function comboTargetSelectionOptions(target?: ComboTargetSelectionFlags) {
  return {
    allowRateLimitedConnection: target?.allowRateLimitedConnection === true,
    allowModelLockedConnection: target?.allowModelLockedConnection === true,
  };
}

/** The combo's bounded cached-quota recovery flag as a credential-selection option. */
export function cachedQuotaRecoveryOption(target?: { ignoreCachedQuotaExhaustion?: boolean }) {
  return target?.ignoreCachedQuotaExhaustion ? { ignoreCachedQuotaExhaustion: true } : {};
}

export function readEmptyStreamSiblingRecoveryFlag(): boolean {
  try {
    return isFeatureFlagEnabled("EMPTY_STREAM_SIBLING_RECOVERY_ENABLED");
  } catch {
    return false;
  }
}

/** #21849: off by default; see settleLockoutsAfterSuccess. */
const UPSTREAM_RESET_LOCKOUT_GUARD_FLAG = "UPSTREAM_RESET_LOCKOUT_GUARD_ENABLED";

/**
 * Success path for model lockouts and quota health. With UPSTREAM_RESET_LOCKOUT_GUARD_ENABLED off (the
 * default), every success clears the model lockout and marks quota healthy, as before. On, a
 * success does not prove a rate/quota window reopened, since walls routinely let small or
 * test-shaped requests through while still rejecting real traffic:
 * (A) a lockout whose cooldown IS a verified upstream reset declaration (Retry-After /
 *     X-RateLimit-Reset / RetryInfo) stays until its declared instant; every other lockout
 *     clears exactly as before;
 * (B) an internal live-test probe (the model/combo/connection test routes self-loop through
 *     this handler with the self-hop-vouched internal-test mark) proves the credential
 *     answers, not that quota is healthy: it clears no lockout and never marks quota healthy,
 *     the same ruling the test routes apply to a future rate_limited_until.
 */
export function settleLockoutsAfterSuccess(
  provider: string,
  connectionId: string,
  model: string | null | undefined,
  headers: Parameters<typeof trustedInternalTestMark>[0] | undefined
): void {
  if (!isFeatureFlagEnabled(UPSTREAM_RESET_LOCKOUT_GUARD_FLAG)) {
    clearModelLock(provider, connectionId, model);
    markQuotaHealthy(connectionId);
    return;
  }
  if (trustedInternalTestMark(headers) !== null) return;
  clearModelLockExemptingUpstreamResets(provider, connectionId, model);
  markQuotaHealthy(connectionId);
}

export function astraCallerOptions(
  provider: string,
  model: string,
  request: { headers?: Record<string, string> | null } | null
) {
  return provider === "codex" && isAstraSlug(model)
    ? { codexClientVersion: resolveCodexAdvertisedVersion(request?.headers) }
    : {};
}
