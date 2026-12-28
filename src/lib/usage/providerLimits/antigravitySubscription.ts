import {
  extractCodeAssistOnboardTierId,
  extractCodeAssistSubscriptionTier,
} from "@omniroute/open-sse/services/codeAssistSubscription.ts";
import {
  extractAntigravityProjectIdFromPayload,
  getStoredAntigravityProjectId,
} from "@omniroute/open-sse/services/antigravityProjectPersist.ts";
import type { ProviderConnectionLike } from "./credentialRefresh";

type JsonRecord = Record<string, unknown>;

/** Copy tier, plan and a newly discovered projectId from loadCodeAssist into nextPsd. */
export function applyAntigravitySubscriptionInfoToPsd(
  connection: ProviderConnectionLike,
  usage: JsonRecord,
  psd: JsonRecord,
  nextPsd: JsonRecord
): { changed: boolean; nextProjectId?: string } {
  const subscriptionInfo = usage.subscriptionInfo;
  let changed = false;

  const tierId = extractCodeAssistOnboardTierId(subscriptionInfo);
  if (tierId && tierId !== "legacy-tier" && psd.tier !== tierId) {
    nextPsd.tier = tierId;
    changed = true;
  }

  const subscriptionTier = extractCodeAssistSubscriptionTier(subscriptionInfo);
  if (subscriptionTier && psd.subscriptionTier !== subscriptionTier) {
    nextPsd.subscriptionTier = subscriptionTier;
    changed = true;
  }

  const plan = typeof usage.plan === "string" ? usage.plan.trim() : "";
  if (plan && psd.plan !== plan) {
    nextPsd.plan = plan;
    changed = true;
  }

  const discoveredProjectId = extractAntigravityProjectIdFromPayload(
    subscriptionInfo as Record<string, unknown>
  );
  const storedProjectId = getStoredAntigravityProjectId(connection);
  if (discoveredProjectId && !storedProjectId) {
    nextPsd.projectId = discoveredProjectId;
    return { changed: true, nextProjectId: discoveredProjectId };
  }
  return { changed };
}
