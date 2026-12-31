import { AsyncLocalStorage } from "node:async_hooks";

export interface RequestGuardrailPolicy {
  readonly mode: "standard" | "enforce_anon";
  readonly forcePiiMasking: boolean;
  readonly forceCredentialMasking: boolean;
  readonly forceResponseSanitization: boolean;
  readonly failClosedOnGuardError: boolean;
  readonly ignoreCallerOptOuts: boolean;
  readonly disableBifrostFastPath: boolean;
  readonly disableSemanticCache: boolean;
  readonly disableIdempotencyReplay: boolean;
  readonly localOnlyCountTokens: boolean;
  readonly suppressRawErrorLogs: boolean;
  readonly forceIrreversibleMasking: boolean;
}

export const STANDARD_GUARDRAIL_POLICY: Readonly<RequestGuardrailPolicy> = Object.freeze({
  mode: "standard",
  forcePiiMasking: false,
  forceCredentialMasking: false,
  forceResponseSanitization: false,
  failClosedOnGuardError: false,
  ignoreCallerOptOuts: false,
  disableBifrostFastPath: false,
  disableSemanticCache: false,
  disableIdempotencyReplay: false,
  localOnlyCountTokens: false,
  suppressRawErrorLogs: false,
  forceIrreversibleMasking: false,
});

export const ANON_ENFORCED_GUARDRAIL_POLICY: Readonly<RequestGuardrailPolicy> = Object.freeze({
  mode: "enforce_anon",
  forcePiiMasking: true,
  forceCredentialMasking: true,
  forceResponseSanitization: true,
  failClosedOnGuardError: true,
  ignoreCallerOptOuts: true,
  disableBifrostFastPath: true,
  disableSemanticCache: true,
  disableIdempotencyReplay: true,
  localOnlyCountTokens: true,
  suppressRawErrorLogs: true,
  forceIrreversibleMasking: true,
});

const requestGuardrailPolicyStorage = new AsyncLocalStorage<Readonly<RequestGuardrailPolicy>>();

export function isEnforceAnonPolicy(policy?: RequestGuardrailPolicy | null): boolean {
  return policy?.mode === "enforce_anon";
}

export function resolveGuardrailPolicy(
  policy?: RequestGuardrailPolicy | null
): Readonly<RequestGuardrailPolicy> {
  if (policy?.mode === "enforce_anon") return ANON_ENFORCED_GUARDRAIL_POLICY;
  const active = requestGuardrailPolicyStorage.getStore();
  if (active?.mode === "enforce_anon") return ANON_ENFORCED_GUARDRAIL_POLICY;
  return policy ?? active ?? STANDARD_GUARDRAIL_POLICY;
}

export function runWithRequestGuardrailPolicy<T>(
  policy: RequestGuardrailPolicy | null | undefined,
  fn: () => T
): T {
  const effective =
    policy?.mode === "enforce_anon"
      ? ANON_ENFORCED_GUARDRAIL_POLICY
      : (policy ?? STANDARD_GUARDRAIL_POLICY);
  return requestGuardrailPolicyStorage.run(effective, fn);
}

export function getActiveRequestGuardrailPolicy(): Readonly<RequestGuardrailPolicy> {
  return requestGuardrailPolicyStorage.getStore() ?? STANDARD_GUARDRAIL_POLICY;
}

export const GUARDRAIL_FAIL_CLOSED_REDACTED_MARKER = "[REDACTED: guardrail_fail_closed]";

export const ANON_SSE_LOOKAHEAD_CHARS = 512;
export const ANON_SSE_MAX_BUFFER_BYTES = 256 * 1024;

const DEFAULT_FAIL_CLOSED_CORS_HEADERS = {
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, PATCH, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, x-api-key, anthropic-version, x-omniroute-connection, x-omniroute-allow-cross-version-fallback, X-OmniRoute-Lease-Owner, X-OmniRoute-Lease-Generation, x-internal-test, accept",
} as const;

/**
 * Exact protocol terminal error frame emitted when an `/anon/v1/*` streaming
 * guardrail throws or exceeds its 256 KiB buffer ceiling after HTTP 200 headers.
 * Never emits `finish_reason: "stop"` or `data: [DONE]`.
 */
export function buildGuardrailFailClosedSseFrame(format?: string | null): string {
  const safeMessage = "Privacy guardrail unavailable; stream terminated fail-closed";
  const normalized = (format || "").toLowerCase();
  if (normalized === "openai-responses" || normalized === "responses") {
    return (
      `event: response.failed\n` +
      `data: ${JSON.stringify({
        type: "response.failed",
        response: {
          status: "failed",
          error: {
            code: "guardrail_fail_closed",
            message: safeMessage,
          },
        },
      })}\n\n`
    );
  }
  if (normalized === "claude" || normalized === "anthropic") {
    return (
      `event: error\n` +
      `data: ${JSON.stringify({
        type: "error",
        error: {
          type: "api_error",
          code: "guardrail_fail_closed",
          message: safeMessage,
        },
      })}\n\n`
    );
  }
  return `data: ${JSON.stringify({
    error: {
      code: "guardrail_fail_closed",
      type: "server_error",
      message: safeMessage,
    },
  })}\n\n`;
}

export class GuardrailFailClosedError extends Error {
  readonly code = "guardrail_fail_closed";
  readonly status = 503;
  readonly guardrail: string;
  readonly stage: "pre" | "post" | "stream" | "injection" | "startup";

  constructor(
    guardrail: string,
    stage: "pre" | "post" | "stream" | "injection" | "startup" = "pre",
    message = "Privacy guardrail unavailable; request rejected fail-closed"
  ) {
    super(message);
    this.name = "GuardrailFailClosedError";
    this.guardrail = guardrail;
    this.stage = stage;
  }
}

export function isGuardrailFailClosedError(error: unknown): error is GuardrailFailClosedError {
  return (
    error instanceof GuardrailFailClosedError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "guardrail_fail_closed")
  );
}

export function buildGuardrailFailClosedResponse(
  error?: unknown,
  options?: { anthropicEnvelope?: boolean; corsHeaders?: Record<string, string> }
): Response {
  const safeMessage = "Privacy guardrail unavailable; request rejected fail-closed";
  const guardrail =
    error instanceof GuardrailFailClosedError ? error.guardrail : "privacy-guardrail";
  const body = options?.anthropicEnvelope
    ? {
        type: "error",
        error: {
          type: "api_error",
          code: "guardrail_fail_closed",
          guardrail,
          message: safeMessage,
        },
      }
    : {
        error: {
          message: safeMessage,
          type: "server_error",
          code: "guardrail_fail_closed",
          guardrail,
        },
      };
  return new Response(JSON.stringify(body), {
    status: 503,
    headers: {
      ...(options?.corsHeaders ?? DEFAULT_FAIL_CLOSED_CORS_HEADERS),
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}
