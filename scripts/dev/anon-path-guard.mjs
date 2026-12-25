/**
 * Raw HTTP wire-level guard for `/anon/**` and `/api/anon/**` requests.
 *
 * Runs BEFORE Next.js parses `req.url` with `new URL()` (which silently resolves
 * dot segments like `/anon/v1/../v1/responses` into `/anon/v1/responses`).
 * Mirrors `src/lib/guardrails/anonPolicy.ts` as a self-contained ESM helper so
 * standalone `server-ws.mjs` rejects traversal, encoded separators, double
 * slashes, double encoding, and non-allowlisted `/anon/**` paths fail-closed.
 */

const ALLOWED_ANON_PATHS = new Set([
  "/anon/v1/responses",
  "/anon/v1/messages",
  "/anon/v1/v1/messages",
  "/anon/v1/chat/completions",
  "/anon/v1/v1/chat/completions",
  "/anon/v1/embeddings",
  "/anon/v1/messages/count_tokens",
  "/anon/v1/v1/messages/count_tokens",
  "/api/anon/v1/responses",
  "/api/anon/v1/messages",
  "/api/anon/v1/chat/completions",
  "/api/anon/v1/embeddings",
  "/api/anon/v1/messages/count_tokens",
]);

const FORBIDDEN_RAW_ANON_PATTERN = /(?:\.\.|\/\/|\\|%2e|%2f|%5c|%00|%25(?:[0-9a-f]{2})?)/i;

function extractRawPath(rawUrl) {
  let path = typeof rawUrl === "string" ? rawUrl.trim() : "/";
  const schemeMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/.exec(path);
  if (schemeMatch) {
    path = path.slice(schemeMatch[0].length) || "/";
  }
  const q = path.search(/[?#]/);
  if (q >= 0) path = path.slice(0, q);
  if (!path.startsWith("/")) path = "/" + path;
  return path;
}

export function inspectRawAnonWirePath(rawUrl) {
  const rawPath = extractRawPath(rawUrl);
  const lower = rawPath.toLowerCase();
  const isAnon =
    lower === "/anon" ||
    lower.startsWith("/anon/") ||
    lower.startsWith("/anon\\") ||
    lower.startsWith("/anon%") ||
    lower === "/api/anon" ||
    lower.startsWith("/api/anon/") ||
    lower.startsWith("/api/anon\\") ||
    lower.startsWith("/api/anon%");
  if (!isAnon) return { kind: "not_anon" };

  if (FORBIDDEN_RAW_ANON_PATTERN.test(rawPath)) {
    return { kind: "invalid_traversal", status: 400, code: "anon_invalid_path" };
  }

  let normalized = lower;
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  if (ALLOWED_ANON_PATHS.has(normalized)) {
    return { kind: "allowed", normalized };
  }
  return { kind: "denied", status: 404, code: "anon_route_not_allowed" };
}

export function wrapRequestListenerWithAnonPathGuard(listener) {
  return function anonPathGuardedListener(req, res) {
    const verdict = inspectRawAnonWirePath(req?.url || "/");
    if (verdict.kind === "invalid_traversal" || verdict.kind === "denied") {
      const payload = JSON.stringify({
        error: {
          code: verdict.code,
          type: verdict.status === 400 ? "invalid_request_error" : "not_found_error",
          message:
            verdict.status === 400
              ? "Invalid /anon/v1 request path"
              : "Route is not allowed on /anon/v1/*",
        },
      });
      res.statusCode = verdict.status;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Length", Buffer.byteLength(payload));
      if (req?.method === "HEAD") {
        res.end();
      } else {
        res.end(payload);
      }
      return;
    }
    return listener.call(this, req, res);
  };
}
