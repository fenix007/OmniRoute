import { buildErrorBody } from "../../../utils/error.ts";

interface TerminalState {
  completedSent?: boolean;
  completedOutputItems?: Array<{ output_index: number; seq: number; item: unknown }>;
  upstreamError?: { status?: number; code?: string; type?: string; message?: unknown };
  responseId?: string;
  created?: number;
  model?: string;
  usage?: unknown;
}

function buildTerminalFailureError(
  failure: NonNullable<TerminalState["upstreamError"]>
): Record<string, unknown> {
  const isContextLengthExceeded =
    typeof failure.code === "string" &&
    failure.code.trim().toLowerCase() === "context_length_exceeded";
  const failureCode = isContextLengthExceeded
    ? "context_length_exceeded"
    : String(failure.status ?? "");
  const failureType =
    isContextLengthExceeded && typeof failure.type === "string" && failure.type.trim()
      ? failure.type.trim()
      : undefined;
  const failureStatusCode =
    typeof failure.status === "number" && Number.isFinite(failure.status)
      ? Math.trunc(failure.status)
      : undefined;
  return {
    code: failureCode,
    ...(failureType ? { type: failureType } : {}),
    ...(failureStatusCode !== undefined ? { status_code: failureStatusCode } : {}),
    message: buildErrorBody(failure.status || 502, String(failure.message ?? "")).error.message,
  };
}

// Preserve the frozen output ordering and success contract; failures have their own terminal.
export function sendCompleted(
  state: TerminalState,
  emit: (event: string, data: Record<string, unknown>) => void
) {
  if (state.completedSent) return;
  state.completedSent = true;
  const output = (state.completedOutputItems || [])
    .slice()
    .sort((left, right) => left.output_index - right.output_index || left.seq - right.seq)
    .map(({ item }) => item);
  const failure = state.upstreamError;
  const response: Record<string, unknown> = {
    id: state.responseId,
    object: "response",
    created_at: state.created,
    status: failure ? "failed" : "completed",
    background: false,
    error: failure ? buildTerminalFailureError(failure) : null,
    output,
  };
  if (state.model) response.model = state.model;
  if (state.usage) response.usage = state.usage;
  const event = failure ? "response.failed" : "response.completed";
  emit(event, { type: event, response });
}
