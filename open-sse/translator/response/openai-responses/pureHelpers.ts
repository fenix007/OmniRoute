import {
  extractStructuredHttpStatus,
  isNonOverflowExplicitStatus,
  isStreamContextOverflowMessage,
  isStreamRateLimitMessage,
  resolveExplicitOverloadStreamErrorCode,
  resolveTerminalClientStreamErrorCode,
} from "../../../utils/contextOverflowPatterns.ts";

// Pure, stateless helpers for the OpenAI Responses <-> Chat response translator.
// Extracted verbatim from response/openai-responses.ts (no host imports, no stream state).

export function normalizeToolName(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Tools whose empty-string/empty-array optional args are safe to strip. Arbitrary
// tools are left untouched because an empty string/array can be a valid payload.
// - "Read": Claude Code's Read tool (empty `pages`) — #2937.
// - "Subagent": Cursor's local subagent tool emits a cloud-only `cloud_base_branch: ""`,
//   which Cursor rejects unless environment is cloud — ported from decolua/9router#2446.
const STRIPPABLE_EMPTY_ARG_TOOLS = new Set(["Read", "Subagent"]);

// Deep-equal for JSON-shaped values (schema `default` comparison). Cheap and safe:
// tool args are always JSON-serializable, so a stringify comparison is exact.
function jsonValuesEqual(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function hasUsableSchema(schema) {
  return !!(schema && typeof schema === "object" && !Array.isArray(schema));
}

function schemaProperties(schema) {
  return hasUsableSchema(schema) && schema.properties && typeof schema.properties === "object"
    ? schema.properties
    : null;
}

function schemaRequiredSet(schema) {
  return new Set(hasUsableSchema(schema) && Array.isArray(schema.required) ? schema.required : []);
}

function isEmptyToolArgValue(entry) {
  return entry === "" || (Array.isArray(entry) && entry.length === 0);
}

// True when `entry` strictly equals the property's declared JSON Schema `default` — an
// emitted value indistinguishable from omission, safe to drop for any tool.
function matchesSchemaDefault(propSchema, entry) {
  if (!propSchema || !Object.prototype.hasOwnProperty.call(propSchema, "default")) return false;
  return jsonValuesEqual(entry, propSchema.default);
}

// True when `entry` is empty and either the tool is on the legacy allowlist, or the
// schema declares this property but does not mark it `required` (generalized #6951 rule).
function isDroppableEmptyEntry(entry, propSchema, required, key, allowlisted) {
  if (!isEmptyToolArgValue(entry)) return false;
  return allowlisted || (propSchema != null && !required.has(key));
}

function stripEmptyOptionalToolArgsObject(value, toolName, schema) {
  const properties = schemaProperties(schema);
  const required = schemaRequiredSet(schema);
  const allowlisted = STRIPPABLE_EMPTY_ARG_TOOLS.has(toolName);

  const cleaned = { ...value };
  for (const [key, entry] of Object.entries(cleaned)) {
    const propSchema = properties ? properties[key] : null;
    if (
      matchesSchemaDefault(propSchema, entry) ||
      isDroppableEmptyEntry(entry, propSchema, required, key, allowlisted)
    ) {
      delete cleaned[key];
    }
  }
  return cleaned;
}

// #6951 — Responses API strict mode forces every tool property into `required`, so the
// model always emits *some* value for "optional" params (no first-class optional).
// When the tool's JSON Schema is available (`schema`, from the request's `tools[]`),
// normalization becomes schema-aware instead of allowlist-only:
//   - drop-if-default: value strictly equals the property's declared `default`.
//   - drop-if-empty (generalized): empty string/array for a property that is declared
//     in `schema.properties` but absent from `schema.required` — any tool, not just the
//     Read/Subagent allowlist above.
// Without a schema, behavior is unchanged (allowlist + empty-only), preserving existing
// callers that only pass (value, toolName).
export function stripEmptyOptionalToolArgs(value, toolName, schema) {
  if (value == null) return value;

  if (typeof value === "string") {
    // JSON-string cleanup runs for allowlisted tools, or for any tool once a schema is
    // supplied (schema-aware normalization is not restricted to the allowlist).
    if (!hasUsableSchema(schema) && !STRIPPABLE_EMPTY_ARG_TOOLS.has(toolName)) return value;
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed) || typeof parsed !== "object" || parsed === null) return value;
      const cleaned = stripEmptyOptionalToolArgs(parsed, toolName, schema);
      return JSON.stringify(cleaned ?? {});
    } catch {
      return value;
    }
  }

  if (Array.isArray(value) || typeof value !== "object") return value;

  return stripEmptyOptionalToolArgsObject(value, toolName, schema);
}

export function normalizeOutputIndex(outputIndex) {
  const normalized = Number(outputIndex);
  return Number.isInteger(normalized) && normalized >= 0 ? normalized : 0;
}

export function normalizeUpstreamFailure(data, fallbackType = "server_error") {
  const error = upstreamErrorObject(data);
  const response = data?.response && typeof data.response === "object" ? data.response : null;

  const code = typeof error?.code === "string" ? error.code : "";
  const errorType = typeof error?.type === "string" ? error.type : "";
  const explicitStatus = extractStructuredHttpStatus(error, response, data);
  const message =
    typeof error?.message === "string"
      ? error.message
      : typeof data?.message === "string"
        ? data.message
        : "Upstream failure";

  const { status, type, fallbackCode, canonicalCode } = classifyUpstreamFailure(
    code,
    errorType,
    explicitStatus,
    message,
    fallbackType
  );

  return {
    status,
    type,
    code: canonicalCode || code || fallbackCode,
    message,
  };
}

export function extractResponsesReasoningSummaryText(item) {
  if (!item || !Array.isArray(item.summary)) return "";
  return item.summary
    .map((part) =>
      part && typeof part === "object" && typeof part.text === "string" ? part.text : ""
    )
    .join("");
}

function classifyUpstreamFailure(code, errorType, explicitStatus, message, fallbackType) {
  // Preserve upstream error semantics with strict precedence:
  // 1. Explicit 429 or rate_limit / TPM / RPM / quota markers → 429
  // 2. Explicit 401 / 403 auth/permission statuses → preserve (never override with overflow)
  // 3. invalid_prompt / usage-policy rejection → 400
  // 4. context_length_exceeded / context window overflow → 400 context_length_exceeded
  // 5. Explicit HTTP error status or 502 fallback
  const normalizedCode = code.toLowerCase();
  const isRateLimit = explicitStatus === 429 || isStreamRateLimitMessage(code, errorType, message);
  const isAuthFailure = explicitStatus === 401 || explicitStatus === 403;
  const isContextOverflow =
    !isRateLimit &&
    !isNonOverflowExplicitStatus(explicitStatus) &&
    isStreamContextOverflowMessage(message, code, errorType);
  const terminalClientCode =
    !isRateLimit && !isAuthFailure && !isContextOverflow
      ? resolveTerminalClientStreamErrorCode(code, errorType, message)
      : null;
  const isGenericCode =
    !normalizedCode ||
    normalizedCode === "server_error" ||
    normalizedCode === "upstream_error" ||
    normalizedCode === "bad_gateway";
  let status: number;
  let type: string;
  let fallbackCode: string;
  let canonicalCode: string | null = null;
  if (isRateLimit) {
    status = 429;
    type = "rate_limit_error";
    fallbackCode = "rate_limit_exceeded";
    if (isGenericCode) canonicalCode = "rate_limit_exceeded";
  } else if (isAuthFailure) {
    status = explicitStatus;
    type = explicitStatus === 401 ? "authentication_error" : "permission_error";
    fallbackCode = explicitStatus === 401 ? "invalid_authentication" : "permission_denied";
  } else if (isContextOverflow) {
    status = 400;
    type = "invalid_request_error";
    fallbackCode = "context_length_exceeded";
    canonicalCode = "context_length_exceeded";
  } else if (terminalClientCode) {
    status = 400;
    type = "invalid_request_error";
    fallbackCode = terminalClientCode;
    canonicalCode = terminalClientCode;
  } else {
    status = explicitStatus ?? 502;
    type = errorType || fallbackType;
    const overloadCode =
      status >= 500 ? resolveExplicitOverloadStreamErrorCode(code, errorType) : null;
    fallbackCode = overloadCode || "bad_gateway";
    if (overloadCode) canonicalCode = overloadCode;
  }

  return { status, type, fallbackCode, canonicalCode };
}

function upstreamErrorObject(data) {
  const response = data?.response && typeof data.response === "object" ? data.response : null;
  const error =
    response?.error && typeof response.error === "object"
      ? response.error
      : data?.error && typeof data.error === "object"
        ? data.error
        : null;
  return error;
}
