/**
 * Fail-closed binary media gate for `/anon/v1/*` (`enforce_anon` mode).
 *
 * PII Lite inspects text payloads only and cannot redact personal data or
 * credentials embedded in images, audio, video, or opaque binary documents.
 * Rejecting binary media before modality bridges or upstream dispatch ensures
 * zero uninspected binary bytes leave the gateway on `/anon/v1/*`.
 *
 * @module lib/guardrails/anonMediaGate
 */

const BINARY_MEDIA_PART_TYPES = new Set([
  "image_url",
  "input_image",
  "image",
  "input_audio",
  "audio",
  "audio_url",
  "input_file",
  "file",
  "document",
  "video_url",
  "video",
]);

const BINARY_MEDIA_KEYS = new Set(["image_url", "input_audio", "audio_url", "video_url"]);

const BINARY_DATA_URI_RE =
  /^data:(?:image|audio|video|application\/(?:pdf|octet-stream))[a-zA-Z0-9.+/-]*;base64,/i;

const MAX_SCAN_DEPTH = 64;

/**
 * Returns the offending media kind (e.g. `"image_url"`, `"binary_data_uri"`) if
 * the payload carries any binary media attachment, or `null` when text-only.
 */
export function detectAnonDisallowedMedia(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const visited = new WeakSet<object>();
  const stack: Array<{ value: unknown; depth: number }> = [{ value: payload, depth: 0 }];

  while (stack.length > 0) {
    const current = stack.pop()!;
    const { value, depth } = current;
    if (depth > MAX_SCAN_DEPTH) return "max_depth_exceeded";

    if (typeof value === "string") {
      if (value.startsWith("data:") && BINARY_DATA_URI_RE.test(value)) {
        return "binary_data_uri";
      }
      continue;
    }

    if (!value || typeof value !== "object") continue;
    if (visited.has(value)) continue;
    visited.add(value);

    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) {
        stack.push({ value: value[i], depth: depth + 1 });
      }
      continue;
    }

    const record = value as Record<string, unknown>;
    if (typeof record.type === "string" && BINARY_MEDIA_PART_TYPES.has(record.type.toLowerCase())) {
      return record.type.toLowerCase();
    }
    for (const key of Object.keys(record)) {
      if (BINARY_MEDIA_KEYS.has(key.toLowerCase()) && record[key] != null) {
        return key.toLowerCase();
      }
      stack.push({ value: record[key], depth: depth + 1 });
    }
  }

  return null;
}
