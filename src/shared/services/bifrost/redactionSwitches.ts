import { isCredentialRedactionEnabled } from "@/lib/guardrails/credentialMasker";
import { isRequestPiiMaskingEnabled } from "@/lib/guardrails/piiMasker";
import { isFeatureFlagEnabled } from "@/shared/utils/featureFlags";
import {
  resolveGuardrailPolicy,
  type RequestGuardrailPolicy,
} from "@/lib/guardrails/anonPolicy";

/**
 * Whether redaction / anon enforcement requires staying on the native pipeline
 * (`handleChat()`) instead of bypassing to the Bifrost Go sidecar.
 */
export async function isRedactionOn(
  guardrailPolicy?: RequestGuardrailPolicy | null
): Promise<boolean> {
  if (resolveGuardrailPolicy(guardrailPolicy).disableBifrostFastPath) {
    return true;
  }
  return (
    isRequestPiiMaskingEnabled() ||
    isFeatureFlagEnabled("PII_RESPONSE_SANITIZATION") ||
    (await isCredentialRedactionEnabled())
  );
}
