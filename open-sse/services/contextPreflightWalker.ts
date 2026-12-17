/**
 * Bounded-allocation prompt walker for context-window pre-flight validation.
 *
 * Extracts canonical non-media prompt text segments (`segments[]`), exact UTF-8
 * byte counts (`utf8Bytes`), and a diagnostic wire upper bound without calling
 * `JSON.stringify(wholeBody)`.
 *
 * Invariants:
 * - Selects exactly ONE primary message source (`input` / `messages` / `contents` / `prompt`)
 *   and one deduplicated system prompt source to avoid double counting.
 * - Coalesces consecutive plain-text blocks (`text` / `input_text` / `output_text` / string)
 *   within a single message using `""` to eliminate segment-boundary BPE overcounting.
 * - Excludes ONLY strictly verified binary base64 media payloads (image/audio/video/pdf/octet-stream);
 *   preserves ordinary prose `data:` strings, `data:text/*`, and ordinary text `file` fields.
 * - Fails open cleanly on cycles, `depth > 64`, `nodes > 100_000`, `BigInt`, throwing getters,
 *   throwing `toJSON()`, and oversized coalesced segments (`> 16M` chars).
 */

export const MAX_WALK_DEPTH = 64;
export const MAX_WALK_NODES = 100_000;
export const MAX_COALESCED_SEGMENT_CHARS = 16_000_000;

/**
 * Fields excluded from hard rejection when running either `stage: "pre_dispatch"`
 * (before tool truncation / provider tool filtering) or on custom executors that
 * do not implement `prepareWireBodyForPreflight` (Option 3 fallback contract).
 */
export const OPTION3_DROPPABLE_TOOL_FIELDS = [
  "tools",
  "functions",
  "tool_choice",
  "response_format",
] as const;

export type FailOpenReason =
  | "max_depth_exceeded"
  | "max_nodes_exceeded"
  | "oversized_coalesced_segment"
  | "oversized_pretoken"
  | "time_budget_exceeded"
  | "tokenizer_streaming_unsupported"
  | "tokenizer_unavailable"
  | "serialization_error"
  | "unknown_limit"
  | "uncalibrated_family";

export type PromptSegmentsResult =
  | {
      status: "ok";
      segments: string[];
      utf8Bytes: number;
      messageCount: number;
      wireUpperBoundEstimate: number;
    }
  | {
      status: "fail_open";
      reason: FailOpenReason;
    };

const BINARY_MEDIA_MIME_PREFIXES = [
  "image/",
  "audio/",
  "video/",
  "application/pdf",
  "application/octet-stream",
] as const;

const BINARY_FILE_EXTENSIONS = [
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".tiff",
  ".mp3",
  ".wav",
  ".ogg",
  ".flac",
  ".m4a",
  ".mp4",
  ".mov",
  ".webm",
  ".zip",
  ".gz",
] as const;

/**
 * Exact UTF-8 byte length matching `new TextEncoder().encode(str).length`
 * without allocating a Uint8Array (surrogate pairs = 4 B, lone surrogates = 3 B U+FFFD).
 */
export function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function isBinaryMediaMime(mime: unknown): boolean {
  if (typeof mime !== "string") return false;
  const lower = mime.trim().toLowerCase();
  return BINARY_MEDIA_MIME_PREFIXES.some((prefix) =>
    prefix.endsWith("/") ? lower.startsWith(prefix) : lower === prefix
  );
}

function isPureBase64Payload(payload: string): boolean {
  let nonWsChars = 0;
  for (let i = 0; i < payload.length; i += 1) {
    const c = payload.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) continue;
    const isValid =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 43 ||
      c === 47 ||
      c === 61;
    if (!isValid) return false;
    nonWsChars += 1;
  }
  return nonWsChars >= 64;
}

/**
 * Strict binary base64 data-URI detector (O(N) linear scan, no ReDoS).
 * Ordinary prose containing "data:image/...", `data:text/plain,...`, and malformed
 * strings return false so they are counted normally.
 */
export function isStrictBinaryBase64DataUri(value: string): boolean {
  if (value.length < 80) return false;
  const first = value.charCodeAt(0);
  if (first !== 100 && first !== 68) return false;
  const prefix = value.slice(0, 128).toLowerCase();
  if (!prefix.startsWith("data:")) return false;
  const markerIdx = prefix.indexOf(";base64,");
  if (markerIdx < 6) return false;
  const mimePart = prefix.slice(5, markerIdx).split(";")[0].trim();
  if (!isBinaryMediaMime(mimePart)) return false;
  return isPureBase64Payload(value.slice(markerIdx + 8));
}

function hasBinaryFilenameExtension(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const lower = name.trim().toLowerCase();
  return BINARY_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPlainTextBlock(part: Record<string, unknown>): string | null {
  const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
  if (
    (type === "text" || type === "input_text" || type === "output_text") &&
    typeof part.text === "string"
  ) {
    return part.text;
  }
  return null;
}

function selectPrimaryMessageSource(
  body: Record<string, unknown>,
  sourceFormat: string
): { kind: "messages" | "input" | "contents" | "prompt" | "none"; value: unknown } {
  if (sourceFormat === "openai-responses" && body.input !== undefined) {
    return { kind: "input", value: body.input };
  }
  if (Array.isArray(body.messages)) {
    return { kind: "messages", value: body.messages };
  }
  if (body.input !== undefined) {
    return { kind: "input", value: body.input };
  }
  const reqObj = isPlainRecord(body.request) ? body.request : null;
  if (reqObj && Array.isArray(reqObj.contents)) {
    return { kind: "contents", value: reqObj.contents };
  }
  if (Array.isArray(body.contents)) {
    return { kind: "contents", value: body.contents };
  }
  if (typeof body.prompt === "string" || Array.isArray(body.prompt)) {
    return { kind: "prompt", value: body.prompt };
  }
  return { kind: "none", value: undefined };
}

function selectPrimarySystemPrompt(body: Record<string, unknown>, sourceFormat: string): unknown[] {
  if (sourceFormat === "openai-responses") {
    if (body.instructions !== undefined) return [body.instructions];
    if (body.system !== undefined) return [body.system];
  } else {
    if (body.system !== undefined) return [body.system];
    if (body.instructions !== undefined) return [body.instructions];
  }
  const reqObj = isPlainRecord(body.request) ? body.request : null;
  if (reqObj?.systemInstruction !== undefined) return [reqObj.systemInstruction];
  if (body.systemInstruction !== undefined) return [body.systemInstruction];
  return [];
}

class WalkerAbortError extends Error {
  reason: FailOpenReason;
  constructor(reason: FailOpenReason) {
    super(reason);
    this.reason = reason;
  }
}

interface WalkerState {
  segments: string[];
  utf8Bytes: number;
  nodeCount: number;
  blockCount: number;
  ancestors: Set<object>;
}

function pushWalkerSegment(state: WalkerState, str: string): void {
  if (!str || isStrictBinaryBase64DataUri(str)) return;
  state.segments.push(str);
  state.utf8Bytes += utf8ByteLength(str);
}

function enterWalkerNode(state: WalkerState, obj: object, depth: number): void {
  if (depth > MAX_WALK_DEPTH) throw new WalkerAbortError("max_depth_exceeded");
  state.nodeCount += 1;
  if (state.nodeCount > MAX_WALK_NODES) throw new WalkerAbortError("max_nodes_exceeded");
  if (state.ancestors.has(obj)) throw new WalkerAbortError("serialization_error");
  state.ancestors.add(obj);
}

function extractCoalesceableText(part: unknown): string | null {
  if (typeof part === "string") return part;
  if (isPlainRecord(part)) return isPlainTextBlock(part);
  return null;
}

function walkContentArray(state: WalkerState, items: unknown[], depth: number): void {
  enterWalkerNode(state, items, depth);
  const pendingText: string[] = [];
  let pendingChars = 0;

  const flushPendingText = (): void => {
    if (pendingText.length === 0) return;
    const combined = pendingText.length === 1 ? pendingText[0] : pendingText.join("");
    pendingText.length = 0;
    pendingChars = 0;
    pushWalkerSegment(state, combined);
  };

  try {
    for (let i = 0; i < items.length; i += 1) {
      const part = items[i];
      state.blockCount += 1;
      const text = extractCoalesceableText(part);
      if (text !== null) {
        if (isStrictBinaryBase64DataUri(text)) {
          flushPendingText();
        } else {
          pendingChars += text.length;
          if (pendingChars > MAX_COALESCED_SEGMENT_CHARS) {
            throw new WalkerAbortError("oversized_coalesced_segment");
          }
          pendingText.push(text);
        }
        continue;
      }
      flushPendingText();
      walkWalkerValue(state, part, depth + 1, false);
    }
    flushPendingText();
  } finally {
    state.ancestors.delete(items);
  }
}

function isSkippableBinaryFileData(fileObj: Record<string, unknown>, value: unknown): boolean {
  if (typeof value !== "string") return false;
  return (
    isStrictBinaryBase64DataUri(value) ||
    (hasBinaryFilenameExtension(fileObj.filename) && isPureBase64Payload(value))
  );
}

function walkObjectSkippingStringKey(
  state: WalkerState,
  obj: Record<string, unknown>,
  skipKey: string,
  depth: number,
  inToolSchema: boolean
): void {
  enterWalkerNode(state, obj, depth);
  try {
    if (typeof obj.toJSON === "function") obj.toJSON();
    for (const key of Object.keys(obj)) {
      if (key === skipKey && typeof obj[key] === "string") continue;
      walkWalkerValue(state, obj[key], depth + 1, inToolSchema);
    }
  } finally {
    state.ancestors.delete(obj);
  }
}

function walkBinaryGuardedFileObj(
  state: WalkerState,
  fileObj: Record<string, unknown>,
  depth: number,
  inToolSchema: boolean
): void {
  enterWalkerNode(state, fileObj, depth);
  try {
    if (typeof fileObj.toJSON === "function") fileObj.toJSON();
    for (const fKey of Object.keys(fileObj)) {
      const fVal = fileObj[fKey];
      if (fKey === "file_data" && isSkippableBinaryFileData(fileObj, fVal)) continue;
      walkWalkerValue(state, fVal, depth + 1, inToolSchema);
    }
  } finally {
    state.ancestors.delete(fileObj);
  }
}

interface RecordMediaFlags {
  skipDataField: boolean;
  isOpenAiInputAudio: boolean;
  isOpenAiFileBlock: boolean;
}

function classifyRecordMediaFlags(obj: Record<string, unknown>): RecordMediaFlags {
  const objType = typeof obj.type === "string" ? obj.type.toLowerCase() : "";
  const isAnthropicBinarySource = objType === "base64" && isBinaryMediaMime(obj.media_type);
  const isGeminiBinaryInline =
    (isBinaryMediaMime(obj.mimeType) || isBinaryMediaMime(obj.mime_type)) &&
    typeof obj.data === "string" &&
    isPureBase64Payload(obj.data);
  return {
    skipDataField: isAnthropicBinarySource || isGeminiBinaryInline,
    isOpenAiInputAudio: objType === "input_audio",
    isOpenAiFileBlock: objType === "file" || objType === "input_file",
  };
}

function handleBinaryMediaChild(
  state: WalkerState,
  obj: Record<string, unknown>,
  key: string,
  child: unknown,
  flags: RecordMediaFlags,
  depth: number,
  inToolSchema: boolean
): boolean {
  if (key === "data" && flags.skipDataField) return true;
  if (key === "file_data" && flags.isOpenAiFileBlock) {
    return isSkippableBinaryFileData(obj, child);
  }
  if (!isPlainRecord(child)) return false;
  if (key === "input_audio" && flags.isOpenAiInputAudio) {
    walkObjectSkippingStringKey(state, child, "data", depth + 1, inToolSchema);
    return true;
  }
  if (key === "file" && flags.isOpenAiFileBlock) {
    walkBinaryGuardedFileObj(state, child, depth + 1, inToolSchema);
    return true;
  }
  if (
    (key === "inlineData" || key === "inline_data") &&
    isBinaryMediaMime(child.mimeType ?? child.mime_type)
  ) {
    walkObjectSkippingStringKey(state, child, "data", depth + 1, inToolSchema);
    return true;
  }
  return false;
}

function handleSpecialRecordChild(
  state: WalkerState,
  obj: Record<string, unknown>,
  key: string,
  child: unknown,
  flags: RecordMediaFlags,
  depth: number,
  inToolSchema: boolean
): boolean {
  if (handleBinaryMediaChild(state, obj, key, child, flags, depth, inToolSchema)) return true;
  if ((key === "content" || key === "parts") && Array.isArray(child) && !inToolSchema) {
    walkContentArray(state, child, depth + 1);
    return true;
  }
  return false;
}

function walkObjectRecord(
  state: WalkerState,
  obj: Record<string, unknown>,
  depth: number,
  inToolSchema: boolean
): void {
  enterWalkerNode(state, obj, depth);
  try {
    if (typeof obj.toJSON === "function") obj.toJSON();
    const flags = classifyRecordMediaFlags(obj);
    for (const key of Object.keys(obj)) {
      const child = obj[key];
      if (handleSpecialRecordChild(state, obj, key, child, flags, depth, inToolSchema)) {
        continue;
      }
      if (inToolSchema && key) pushWalkerSegment(state, key);
      walkWalkerValue(state, child, depth + 1, inToolSchema);
    }
  } finally {
    state.ancestors.delete(obj);
  }
}

function walkWalkerValue(
  state: WalkerState,
  value: unknown,
  depth: number,
  inToolSchema: boolean
): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    pushWalkerSegment(state, value);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    if (inToolSchema) pushWalkerSegment(state, String(value));
    return;
  }
  if (typeof value === "bigint") throw new WalkerAbortError("serialization_error");
  if (typeof value !== "object") return;

  if (Array.isArray(value)) {
    enterWalkerNode(state, value, depth);
    try {
      for (let i = 0; i < value.length; i += 1) {
        walkWalkerValue(state, value[i], depth + 1, inToolSchema);
      }
    } finally {
      state.ancestors.delete(value);
    }
    return;
  }
  walkObjectRecord(state, value as Record<string, unknown>, depth, inToolSchema);
}

function walkDiagnosticToolFields(state: WalkerState, body: Record<string, unknown>): number {
  let diagnosticToolBytes = 0;
  for (const field of OPTION3_DROPPABLE_TOOL_FIELDS) {
    const val = body[field];
    if (val === undefined) continue;
    walkWalkerValue(state, val, 1, true);
    const items = Array.isArray(val) ? val : [val];
    for (let i = 0; i < items.length; i += 1) {
      const serialized = JSON.stringify(items[i]);
      if (typeof serialized === "string") diagnosticToolBytes += utf8ByteLength(serialized);
    }
  }
  return diagnosticToolBytes;
}

function walkPrimaryMessages(
  state: WalkerState,
  body: Record<string, unknown>,
  sourceFormat: string
): number {
  let messageCount = 0;
  for (const sys of selectPrimarySystemPrompt(body, sourceFormat)) {
    messageCount += 1;
    if (Array.isArray(sys)) walkContentArray(state, sys, 1);
    else walkWalkerValue(state, sys, 1, false);
  }

  const primaryMessages = selectPrimaryMessageSource(body, sourceFormat);
  if (primaryMessages.kind === "none") return messageCount;

  if (Array.isArray(primaryMessages.value)) {
    messageCount += primaryMessages.value.length;
    enterWalkerNode(state, primaryMessages.value, 1);
    try {
      for (let i = 0; i < primaryMessages.value.length; i += 1) {
        walkWalkerValue(state, primaryMessages.value[i], 2, false);
      }
    } finally {
      state.ancestors.delete(primaryMessages.value);
    }
    return messageCount;
  }
  walkWalkerValue(state, primaryMessages.value, 1, false);
  return messageCount + 1;
}

export function extractPromptSegments(
  body: unknown,
  options: { sourceFormat: string; includeTools: boolean }
): PromptSegmentsResult {
  if (!isPlainRecord(body)) {
    return {
      status: "ok",
      segments: [],
      utf8Bytes: 0,
      messageCount: 0,
      wireUpperBoundEstimate: 0,
    };
  }

  const state: WalkerState = {
    segments: [],
    utf8Bytes: 0,
    nodeCount: 0,
    blockCount: 0,
    ancestors: new Set<object>(),
  };

  try {
    const messageCount = walkPrimaryMessages(state, body, options.sourceFormat);
    const diagnosticToolBytes = options.includeTools ? walkDiagnosticToolFields(state, body) : 0;
    const perMessageOverhead =
      options.sourceFormat === "claude"
        ? 16
        : options.sourceFormat === "openai-responses"
          ? 24
          : 12;
    return {
      status: "ok",
      segments: state.segments,
      utf8Bytes: state.utf8Bytes,
      messageCount,
      wireUpperBoundEstimate:
        state.utf8Bytes +
        messageCount * perMessageOverhead +
        state.blockCount * 8 +
        diagnosticToolBytes,
    };
  } catch (err) {
    if (err instanceof WalkerAbortError) return { status: "fail_open", reason: err.reason };
    return { status: "fail_open", reason: "serialization_error" };
  }
}
