import { AsyncLocalStorage } from "node:async_hooks";
import { CORS_HEADERS } from "@/shared/utils/cors";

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

const requestGuardrailPolicyStorage = new AsyncLocalStorage<Readonly<RequestGuardrailPolicy>>();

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

export function isAnonPath(rawPath?: string | null): boolean {
  if (!rawPath || typeof rawPath !== "string") return false;
  const pathname = extractRawPathname(rawPath).toLowerCase();
  return (
    pathname === "/anon" ||
    pathname.startsWith("/anon/") ||
    pathname === "/api/anon" ||
    pathname.startsWith("/api/anon/")
  );
}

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
  return (
    `data: ${JSON.stringify({
      error: {
        code: "guardrail_fail_closed",
        type: "server_error",
        message: safeMessage,
      },
    })}\n\n`
  );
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
  options?: { anthropicEnvelope?: boolean }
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
      ...CORS_HEADERS,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

// ── Authoritative /anon/v1/* 8-path allowlist & fail-closed deny matrix ──────

export const ANON_EXTERNAL_TO_API_MAP: Readonly<Record<string, string>> = Object.freeze({
  "/anon/v1/responses": "/api/anon/v1/responses",
  "/anon/v1/messages": "/api/anon/v1/messages",
  "/anon/v1/v1/messages": "/api/anon/v1/messages",
  "/anon/v1/chat/completions": "/api/anon/v1/chat/completions",
  "/anon/v1/v1/chat/completions": "/api/anon/v1/chat/completions",
  "/anon/v1/embeddings": "/api/anon/v1/embeddings",
  "/anon/v1/messages/count_tokens": "/api/anon/v1/messages/count_tokens",
  "/anon/v1/v1/messages/count_tokens": "/api/anon/v1/messages/count_tokens",
});

export const ANON_ALLOWED_EXTERNAL_PATHS = Object.freeze(
  Object.keys(ANON_EXTERNAL_TO_API_MAP) as ReadonlyArray<keyof typeof ANON_EXTERNAL_TO_API_MAP>
);

export const ANON_ALLOWED_CANONICAL_API_PATHS = Object.freeze([
  "/api/anon/v1/responses",
  "/api/anon/v1/messages",
  "/api/anon/v1/chat/completions",
  "/api/anon/v1/embeddings",
  "/api/anon/v1/messages/count_tokens",
] as const);

const ALLOWED_CANONICAL_SET = new Set<string>(ANON_ALLOWED_CANONICAL_API_PATHS);

// Reject any path traversal, slash/dot/backslash encoding, double slashes,
// double encoding (%25xx), or NUL bytes BEFORE URL normalization.
const FORBIDDEN_ANON_PATH_PATTERN =
  /(?:\.\.|\/\/|\\|%2e|%2f|%5c|%00|%25(?:[0-9a-f]{2})?)/i;

export type AnonPathInspection =
  | { kind: "not_anon" }
  | { kind: "allowed"; canonicalApiPath: string; isExternalAlias: boolean }
  | { kind: "invalid_traversal"; status: 400; code: "anon_invalid_path" }
  | { kind: "denied"; status: 404; code: "anon_route_not_allowed" };

/**
 * Extract the raw pathname from a URL or path string without resolving `..`,
 * collapsing `//`, or percent-decoding segments.
 */
export function extractRawPathname(rawPathOrUrl: string): string {
  if (!rawPathOrUrl) return "/";
  let stripped = rawPathOrUrl.trim();
  const schemeMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/.exec(stripped);
  if (schemeMatch) {
    stripped = stripped.slice(schemeMatch[0].length) || "/";
  }
  const queryOrHash = stripped.search(/[?#]/);
  if (queryOrHash >= 0) {
    stripped = stripped.slice(0, queryOrHash);
  }
  if (!stripped.startsWith("/")) {
    stripped = "/" + stripped;
  }
  return stripped;
}

function isAnonPrefix(rawPath: string): boolean {
  const lower = rawPath.toLowerCase();
  return (
    lower === "/anon" ||
    lower.startsWith("/anon/") ||
    lower.startsWith("/anon\\") ||
    lower.startsWith("/anon%") ||
    lower === "/api/anon" ||
    lower.startsWith("/api/anon/") ||
    lower.startsWith("/api/anon\\") ||
    lower.startsWith("/api/anon%")
  );
}

/**
 * Authoritative single-source-of-truth classifier for `/anon/**` and `/api/anon/**`.
 * Clean uppercase/mixed-case spellings of the 8 allowed paths canonicalize to their
 * `/api/anon/v1/*` adapter; any traversal/encoded variant fails closed with 400;
 * any other `/anon/**` path (including relay, responses/input_tokens, files, etc.)
 * fails closed with 404 `anon_route_not_allowed`.
 */
export function inspectAnonPath(rawPathOrUrl: string): AnonPathInspection {
  const rawPath = extractRawPathname(rawPathOrUrl);
  if (!isAnonPrefix(rawPath)) {
    return { kind: "not_anon" };
  }

  if (FORBIDDEN_ANON_PATH_PATTERN.test(rawPath)) {
    return { kind: "invalid_traversal", status: 400, code: "anon_invalid_path" };
  }

  let normalized = rawPath.toLowerCase();
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }

  const mappedExternal = ANON_EXTERNAL_TO_API_MAP[normalized];
  if (mappedExternal) {
    return { kind: "allowed", canonicalApiPath: mappedExternal, isExternalAlias: true };
  }

  if (ALLOWED_CANONICAL_SET.has(normalized)) {
    return { kind: "allowed", canonicalApiPath: normalized, isExternalAlias: false };
  }

  return { kind: "denied", status: 404, code: "anon_route_not_allowed" };
}
