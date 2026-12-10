/**
 * Strip server-generated item IDs from the input array.
 *
 * The Codex /codex/responses endpoint does not persist response items even when
 * store=true is sent. When proxy clients (e.g. OpenClaw) include response items
 * from previous turns in the input array, those items carry server-assigned IDs
 * (prefixed with "rs_", "fc_", "resp_", "msg_"). The Codex backend tries to
 * validate these IDs against its persistence store and returns 404 when the items
 * are not found (because store was effectively false).
 *
 * This function:
 *   1. Removes bare string references ("rs_abc123") from the input array
 *   2. Removes object items with type "item_reference" (explicit stored-item refs)
 *   3. Strips the "id" field from any object in input whose id matches a
 *      server-generated prefix (rs_, fc_, resp_, msg_) — so the content is
 *      preserved but the backend won't try to look it up
 */
export function stripStoredItemReferences(body: Record<string, unknown>): void {
  if (Array.isArray(body.input) && body.input.length === 0) {
    body.input = [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "continue" }],
      },
    ];
  }

  if (!Array.isArray(body.input)) return;

  const SERVER_ID_PATTERN = /^(rs|fc|resp|msg)_/;
  let strippedCount = 0;

  body.input = body.input.filter((item) => {
    if (typeof item === "string" && SERVER_ID_PATTERN.test(item)) {
      strippedCount++;
      return false;
    }

    if (isDiscardedStoredItem(item)) {
      strippedCount++;
      return false;
    }

    if (item && typeof item === "object" && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      if (typeof record.id === "string" && SERVER_ID_PATTERN.test(record.id)) {
        delete record.id;
        strippedCount++;
      }
    }

    return true;
  });

  if (strippedCount > 0) {
    console.debug(
      `[Codex] stripStoredItemReferences: sanitized ${strippedCount} server-generated ID(s) from input`
    );
  }
}

function isDiscardedStoredItem(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const type = (item as Record<string, unknown>).type;
  return type === "item_reference" || type === "reasoning";
}

const SYNTHETIC_OMNIROUTE_ITEM_ID_PATTERN = /^(rs|fc|msg)_resp_/;

/**
 * Non-mutating stored-item-reference sanitization for OpenAI / OpenAI-compatible
 * Responses API fallback requests:
 * - When `store === false`, upstream does not persist items, so any server-generated
 *   item ID (`rs_`, `fc_`, `resp_`, `msg_`) or `item_reference`/`reasoning` item
 *   triggers HTTP 404 ("Items are not persisted when `store` is set to false").
 * - Even when `store` is omitted/true, OmniRoute-synthesized cross-provider IDs
 *   (`rs_resp_*`, `fc_resp_*`, `msg_resp_*`) never exist in upstream persistence
 *   and must be sanitized so fallback from Codex/compatible upstreams succeeds.
 */
export function sanitizeStatelessResponsesStoredItemRefs<T extends Record<string, unknown>>(
  body: T
): T {
  if (!Array.isArray(body.input) || body.input.length === 0) return body;

  if (body.store === false) {
    const clonedInput = body.input.map((item) =>
      item && typeof item === "object" && !Array.isArray(item)
        ? { ...(item as Record<string, unknown>) }
        : item
    );
    const next: Record<string, unknown> = { ...body, input: clonedInput };
    stripStoredItemReferences(next);
    return next as T;
  }

  let mutated = false;
  const filtered: unknown[] = [];
  for (const item of body.input) {
    const cleaned = stripSyntheticStoredItem(item);
    mutated ||= !Object.is(cleaned, item);
    if (cleaned !== DISCARDED_STORED_ITEM) filtered.push(cleaned);
  }

  if (!mutated) return body;
  return { ...body, input: filtered };
}

const DISCARDED_STORED_ITEM = Symbol("discarded stored item");

function stripSyntheticStoredItem(item: unknown): unknown {
  if (typeof item === "string" && SYNTHETIC_OMNIROUTE_ITEM_ID_PATTERN.test(item)) {
    return DISCARDED_STORED_ITEM;
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
  const record = item as Record<string, unknown>;
  if (typeof record.id !== "string" || !SYNTHETIC_OMNIROUTE_ITEM_ID_PATTERN.test(record.id)) {
    return item;
  }
  if (isDiscardedStoredItem(record)) return DISCARDED_STORED_ITEM;
  const { id: _dropped, ...rest } = record;
  return rest;
}
