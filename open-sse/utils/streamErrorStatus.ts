import {
  isNonOverflowExplicitStatus,
  isStreamContextOverflowMessage,
  resolveExplicitOverloadStreamErrorCode,
  resolveTerminalClientStreamErrorCode,
} from "./contextOverflowPatterns.ts";

type StreamErrorStatusKind = "rate_limit" | "authentication" | "permission" | "client" | "server";

const PRESERVED_CLIENT_ERROR_CODES = new Set([
  "context_length_exceeded",
  "invalid_prompt",
  "content_policy_violation",
  "content_filter",
  "invalid_request_error",
]);

const PRESERVED_RATE_LIMIT_ERROR_CODES = new Set([
  "rate_limit_exceeded",
  "usage_limit_reached",
  "insufficient_quota",
]);

const PRESERVED_SERVER_ERROR_CODES = new Set([
  "server_is_overloaded",
  "overloaded_error",
  "service_overloaded",
  "capacity_exhausted",
  "service_unavailable_error",
]);

type StreamErrorStatusMapping = {
  statusCode: number;
  responses: {
    type: string;
    code: string;
  };
  claude: {
    type: string;
  };
};

function getStreamErrorStatusKind(statusCode: number): StreamErrorStatusKind {
  if (statusCode === 429) return "rate_limit";
  if (statusCode === 401) return "authentication";
  if (statusCode === 403) return "permission";
  if (statusCode >= 400 && statusCode < 500) return "client";
  return "server";
}

function resolveOverflowOrTerminalClientMapping(
  statusCode: number,
  normalizedCode: string,
  normalizedType: string,
  errorMsg?: string | null
): StreamErrorStatusMapping | null {
  if (isNonOverflowExplicitStatus(statusCode)) return null;
  if (isStreamContextOverflowMessage(errorMsg, normalizedCode, normalizedType)) {
    return {
      statusCode: 400,
      responses: { type: "invalid_request_error", code: "context_length_exceeded" },
      claude: { type: "invalid_request_error" },
    };
  }
  const terminalClientCode = resolveTerminalClientStreamErrorCode(
    normalizedCode,
    normalizedType,
    errorMsg
  );
  if (!terminalClientCode) return null;
  return {
    statusCode: 400,
    responses: { type: "invalid_request_error", code: terminalClientCode },
    claude: { type: "invalid_request_error" },
  };
}

function buildServerErrorStatusMapping(
  statusCode: number,
  normalizedCode: string,
  normalizedType: string
): StreamErrorStatusMapping {
  const overloadCode = resolveExplicitOverloadStreamErrorCode(normalizedCode, normalizedType);
  const serverCode =
    overloadCode ||
    (PRESERVED_SERVER_ERROR_CODES.has(normalizedCode) ? normalizedCode : "server_error");
  return {
    statusCode,
    responses: { type: "server_error", code: serverCode },
    claude: { type: overloadCode ? "overloaded_error" : "api_error" },
  };
}

export function getStreamErrorStatusMapping(
  statusCode: number,
  errorCode?: string | null,
  errorMsg?: string | null,
  errorType?: string | null
): StreamErrorStatusMapping {
  const normalizedCode = typeof errorCode === "string" ? errorCode.trim().toLowerCase() : "";
  const normalizedType = typeof errorType === "string" ? errorType.trim().toLowerCase() : "";
  const clientOverride = resolveOverflowOrTerminalClientMapping(
    statusCode,
    normalizedCode,
    normalizedType,
    errorMsg
  );
  if (clientOverride) return clientOverride;

  switch (getStreamErrorStatusKind(statusCode)) {
    case "rate_limit":
      return {
        statusCode,
        responses: {
          type: "rate_limit_error",
          code: PRESERVED_RATE_LIMIT_ERROR_CODES.has(normalizedCode)
            ? normalizedCode
            : "rate_limit_exceeded",
        },
        claude: { type: "rate_limit_error" },
      };
    case "authentication":
      return {
        statusCode,
        responses: { type: "authentication_error", code: "invalid_authentication" },
        claude: { type: "authentication_error" },
      };
    case "permission":
      return {
        statusCode,
        responses: { type: "authentication_error", code: "permission_denied" },
        claude: { type: "permission_error" },
      };
    case "client":
      return {
        statusCode,
        responses: {
          type: "invalid_request_error",
          code: PRESERVED_CLIENT_ERROR_CODES.has(normalizedCode) ? normalizedCode : "bad_request",
        },
        claude: { type: "invalid_request_error" },
      };
    case "server":
      return buildServerErrorStatusMapping(statusCode, normalizedCode, normalizedType);
    default:
      return {
        statusCode,
        responses: { type: "server_error", code: "server_error" },
        claude: { type: "api_error" },
      };
  }
}
