import { CORS_HEADERS } from "@/shared/utils/cors";
import { buildGuardrailFailClosedResponse as buildBaseGuardrailFailClosedResponse } from "@omniroute/open-sse/utils/anonGuardrailPolicy.ts";

export {
  type RequestGuardrailPolicy,
  STANDARD_GUARDRAIL_POLICY,
  ANON_ENFORCED_GUARDRAIL_POLICY,
  isEnforceAnonPolicy,
  resolveGuardrailPolicy,
  runWithRequestGuardrailPolicy,
  getActiveRequestGuardrailPolicy,
  GUARDRAIL_FAIL_CLOSED_REDACTED_MARKER,
  ANON_SSE_LOOKAHEAD_CHARS,
  ANON_SSE_MAX_BUFFER_BYTES,
  buildGuardrailFailClosedSseFrame,
  GuardrailFailClosedError,
  isGuardrailFailClosedError,
} from "@omniroute/open-sse/utils/anonGuardrailPolicy.ts";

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

export function buildGuardrailFailClosedResponse(
  error?: unknown,
  options?: { anthropicEnvelope?: boolean }
): Response {
  return buildBaseGuardrailFailClosedResponse(error, {
    ...options,
    corsHeaders: CORS_HEADERS,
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
const FORBIDDEN_ANON_PATH_PATTERN = /(?:\.\.|\/\/|\\|%2e|%2f|%5c|%00|%25(?:[0-9a-f]{2})?)/i;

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
