import { connectionHasExtraKeys } from "@omniroute/open-sse/services/apiKeyRotator.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import { isStreamContextOverflowMessage } from "@omniroute/open-sse/utils/contextOverflowPatterns.ts";
import { isLocalStreamLifecycleError } from "../../shared/utils/circuitBreaker";
import { markAccountUnavailable } from "../services/auth";
import { evictSessionAffinityOnStreamFailure } from "../services/sessionAffinityPin";
import * as log from "../utils/logger";

export interface BreakerStreamFailureArgs {
  failure: any;
  isShadowTraffic: boolean;
  credentials: any;
  provider: string;
  model: string;
  providerProfile: any;
  isCombo: boolean;
  sessionAffinityKey: string | null;
}

export async function handleBreakerStreamFailure({
  failure,
  isShadowTraffic,
  credentials,
  provider,
  model,
  providerProfile,
  isCombo,
  sessionAffinityKey,
}: BreakerStreamFailureArgs): Promise<void> {
  if (isShadowTraffic || !credentials.connectionId) return;
  const failureStatus = Number(failure?.status || HTTP_STATUS.BAD_GATEWAY);
  const failureCode = typeof failure?.code === "string" ? failure.code : null;
  if (
    failureStatus === 499 ||
    failureCode === "client_disconnected" ||
    failure?.type === "client_disconnected" ||
    isLocalStreamLifecycleError(failure)
  ) {
    return;
  }
  if (
    failureStatus === HTTP_STATUS.BAD_REQUEST &&
    isStreamContextOverflowMessage(String(failure?.message || ""), failureCode)
  ) {
    return;
  }
  const extraKeys = (credentials.providerSpecificData?.extraApiKeys as string[] | undefined) ?? [];
  const hasExtraKeys = extraKeys.length > 0 || connectionHasExtraKeys(credentials.connectionId);
  if (failureStatus === 401 && hasExtraKeys) {
    log.debug(
      "AUTH",
      `A3 guard: skipping markAccountUnavailable for 401 with extra keys on ${credentials.connectionId.slice(0, 8)}`
    );
    return;
  }
  evictSessionAffinityOnStreamFailure({
    sessionKey: sessionAffinityKey,
    provider,
    connectionId: credentials.connectionId,
    status: failureStatus,
    code: failureCode,
  });
  await markAccountUnavailable(
    credentials.connectionId,
    failureStatus,
    String(failure?.message || failureCode || "stream failure"),
    provider,
    model,
    providerProfile,
    {
      isCombo,
      errorCode: failureCode,
      errorType: typeof failure?.type === "string" ? failure.type : null,
    }
  );
}
