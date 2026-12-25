/**
 * Strip a markdown code fence from Kiro content when the request asked for JSON.
 */

import { KIRO_JSON_CONTRACT_MARKER } from "../../translator/request/openai-to-kiro/responseFormat.ts";

const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

const OPENING_FENCE = /^\s*```[A-Za-z0-9_-]*[ \t]*\r?\n/;
const CLOSING_FENCE_HOLD = /[\s`]*$/;
const CLOSING_FENCE = /\s*```\s*$/;
const PREFIX_DECISION_CHARS = 16;

export type JsonFenceState = { pending: string; prefixResolved: boolean };

export function createJsonFenceState(): JsonFenceState {
  return { pending: "", prefixResolved: false };
}

export function kiroPayloadWantsJsonOnly(transformedBody: unknown): boolean {
  const record = transformedBody as
    | { conversationState?: { currentMessage?: { userInputMessage?: { content?: unknown } } } }
    | null
    | undefined;
  const content = record?.conversationState?.currentMessage?.userInputMessage?.content;
  return typeof content === "string" && content.includes(KIRO_JSON_CONTRACT_MARKER);
}

export function pushJsonFenceChunk(state: JsonFenceState, text: string): string {
  state.pending += text;

  if (!state.prefixResolved) {
    const opening = OPENING_FENCE.exec(state.pending);
    if (opening) {
      state.pending = state.pending.slice(opening[0].length);
      state.prefixResolved = true;
    } else if (
      /\r?\n/.test(state.pending) ||
      state.pending.trimStart().length > PREFIX_DECISION_CHARS
    ) {
      state.prefixResolved = true;
    } else {
      return "";
    }
  }

  const hold = CLOSING_FENCE_HOLD.exec(state.pending)?.[0] ?? "";
  const emit = state.pending.slice(0, state.pending.length - hold.length);
  state.pending = hold;
  return emit;
}

export function flushJsonFence(state: JsonFenceState): string {
  const out = state.pending.replace(CLOSING_FENCE, "");
  state.pending = "";
  state.prefixResolved = true;
  return out;
}

type ChunkMeta = { id?: unknown; created?: unknown; model?: unknown };

function contentChunkLine(meta: ChunkMeta, content: string): string {
  return `data: ${JSON.stringify({
    ...meta,
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  })}`;
}

export function stripJsonFenceFromSse(
  body: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
  const state = createJsonFenceState();
  let lineBuffer = "";
  let meta: ChunkMeta = {};

  const processLine = (line: string): string[] => {
    if (!line.startsWith("data: ")) return [line];
    const payload = line.slice("data: ".length);

    if (payload === "[DONE]") {
      const tail = flushJsonFence(state);
      return tail ? [contentChunkLine(meta, tail), line] : [line];
    }

    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return [line];
    }

    meta = { id: chunk.id, created: chunk.created, model: chunk.model };
    const choice = (chunk.choices as Array<Record<string, unknown>> | undefined)?.[0];
    if (!choice) return [line];

    if (choice.finish_reason != null) {
      const tail = flushJsonFence(state);
      return tail ? [contentChunkLine(meta, tail), line] : [line];
    }

    const delta = choice.delta as Record<string, unknown> | undefined;
    if (!delta || typeof delta.content !== "string") return [line];

    delta.content = pushJsonFenceChunk(state, delta.content);
    return [`data: ${JSON.stringify(chunk)}`];
  };

  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        lineBuffer += TEXT_DECODER.decode(bytes, { stream: true });
        const lines = lineBuffer.split("\n");
        lineBuffer = lines.pop() ?? "";
        for (const line of lines) {
          for (const out of processLine(line)) {
            controller.enqueue(TEXT_ENCODER.encode(`${out}\n`));
          }
        }
      },
      flush(controller) {
        if (lineBuffer) {
          for (const out of processLine(lineBuffer)) {
            controller.enqueue(TEXT_ENCODER.encode(out));
          }
        }
        const tail = flushJsonFence(state);
        if (tail) {
          controller.enqueue(TEXT_ENCODER.encode(`${contentChunkLine(meta, tail)}\n\n`));
        }
      },
    })
  );
}
