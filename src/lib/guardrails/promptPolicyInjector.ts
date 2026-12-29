import { isAnthropicMessagesPath } from "@/shared/utils/anthropicErrorEnvelope";

export const ANON_PRIVACY_POLICY_MARKER = "[OMNIROUTE_ANON_POLICY]";

export const ANON_PRIVACY_POLICY_INSTRUCTION = `${ANON_PRIVACY_POLICY_MARKER} Privacy notice: Sensitive values in this conversation have already been irreversibly redacted by the gateway into opaque placeholders (such as [EMAIL_REDACTED], [RU_INN_REDACTED], [RU_OGRN_REDACTED], [REDACTED:...]). Treat existing placeholders as opaque tokens—do not ask the user for the original values behind them, and do not attempt to guess or reconstruct redacted placeholders.`;

type JsonRecord = Record<string, unknown>;

function containsPolicyMarker(value: unknown): boolean {
  if (typeof value === "string") return value.includes(ANON_PRIVACY_POLICY_MARKER);
  if (Array.isArray(value)) return value.some((item) => containsPolicyMarker(item));
  if (value && typeof value === "object") {
    const record = value as JsonRecord;
    return (
      containsPolicyMarker(record.text) ||
      containsPolicyMarker(record.content) ||
      containsPolicyMarker(record.instructions)
    );
  }
  return false;
}

/**
 * Static PromptPolicyInjector for `/anon/v1/*` (`enforce_anon` mode ONLY).
 *
 * Injects a fixed, deterministic privacy policy instruction idempotently into
 * chat, messages, or responses payloads. Never mutates embeddings payloads and
 * must never be invoked for standard `/v1/*` requests (preserves `/v1/*` prompt cache).
 */
export function injectAnonPromptPolicy<T>(
  payload: T,
  endpoint?: string | null
): { modified: boolean; payload: T } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { modified: false, payload };
  }
  const normalizedEndpoint = (endpoint ?? "").toLowerCase();
  if (normalizedEndpoint.includes("/embeddings") || normalizedEndpoint.includes("/count_tokens")) {
    return { modified: false, payload };
  }

  const record = payload as JsonRecord;
  const isAnthropic =
    isAnthropicMessagesPath(normalizedEndpoint) ||
    ("system" in record && !("instructions" in record) && !("input" in record));
  const isResponses =
    normalizedEndpoint.includes("/responses") ||
    (("input" in record || "instructions" in record) && !Array.isArray(record.messages));

  // 1. OpenAI Responses API (`instructions` field)
  if (isResponses) {
    if (containsPolicyMarker(record.instructions)) {
      return { modified: false, payload };
    }
    const existing = typeof record.instructions === "string" ? record.instructions.trim() : "";
    const nextInstructions = existing
      ? `${ANON_PRIVACY_POLICY_INSTRUCTION}\n\n${existing}`
      : ANON_PRIVACY_POLICY_INSTRUCTION;
    return {
      modified: true,
      payload: { ...record, instructions: nextInstructions } as T,
    };
  }

  // 2. Anthropic Messages API (`system` string or text-block array)
  if (isAnthropic) {
    if (containsPolicyMarker(record.system)) {
      return { modified: false, payload };
    }
    let nextSystem: unknown;
    if (typeof record.system === "string" && record.system.trim().length > 0) {
      nextSystem = `${ANON_PRIVACY_POLICY_INSTRUCTION}\n\n${record.system}`;
    } else if (Array.isArray(record.system)) {
      nextSystem = [{ type: "text", text: ANON_PRIVACY_POLICY_INSTRUCTION }, ...record.system];
    } else {
      nextSystem = ANON_PRIVACY_POLICY_INSTRUCTION;
    }
    return {
      modified: true,
      payload: { ...record, system: nextSystem } as T,
    };
  }

  // 3. OpenAI Chat Completions (`messages` array)
  if (Array.isArray(record.messages)) {
    const messages = record.messages;
    if (messages.some((msg) => containsPolicyMarker(msg))) {
      return { modified: false, payload };
    }
    return {
      modified: true,
      payload: {
        ...record,
        messages: [{ role: "system", content: ANON_PRIVACY_POLICY_INSTRUCTION }, ...messages],
      } as T,
    };
  }

  return { modified: false, payload };
}
