type JsonRecord = Record<string, unknown>;

const SUBSCHEMA_KEYS = new Set([
  "items",
  "additionalProperties",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "propertyNames",
  "contentSchema",
]);

const SUBSCHEMA_ARRAY_KEYS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);

const SUBSCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);

function isPlainRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stripFromArray(items: unknown[], active: WeakSet<object>): unknown[] {
  let next: unknown[] | null = null;
  for (let i = 0; i < items.length; i++) {
    const entry = items[i];
    const sanitized = isPlainRecord(entry) ? stripSchemaNode(entry, active) : entry;
    if (sanitized === entry) continue;
    next ??= items.slice();
    next[i] = sanitized;
  }
  return next ?? items;
}

function stripFromMap(map: JsonRecord, active: WeakSet<object>): JsonRecord {
  let next: JsonRecord | null = null;
  for (const [key, entry] of Object.entries(map)) {
    const sanitized = isPlainRecord(entry) ? stripSchemaNode(entry, active) : entry;
    if (sanitized === entry) continue;
    next ??= { ...map };
    next[key] = sanitized;
  }
  return next ?? map;
}

function sanitizeSubschemaValue(key: string, value: unknown, active: WeakSet<object>): unknown {
  if (SUBSCHEMA_MAP_KEYS.has(key) && isPlainRecord(value)) {
    return stripFromMap(value, active);
  }
  if ((SUBSCHEMA_ARRAY_KEYS.has(key) || key === "items") && Array.isArray(value)) {
    return stripFromArray(value, active);
  }
  if (SUBSCHEMA_KEYS.has(key) && isPlainRecord(value)) {
    return stripSchemaNode(value, active);
  }
  return value;
}

function stripSchemaNode(node: JsonRecord, active: WeakSet<object>): JsonRecord {
  if (active.has(node)) return node;
  active.add(node);
  try {
    let next: JsonRecord | null = null;
    for (const [key, value] of Object.entries(node)) {
      if (key === "uniqueItems") {
        next ??= { ...node };
        delete next[key];
        continue;
      }
      const sanitized = sanitizeSubschemaValue(key, value, active);
      if (sanitized === value) continue;
      next ??= { ...node };
      next[key] = sanitized;
    }
    return next ?? node;
  } finally {
    active.delete(node);
  }
}

/**
 * Remove the JSON Schema `uniqueItems` keyword from schema nodes sent to Codex
 * while preserving user property names (`properties.uniqueItems`, `$defs.uniqueItems`)
 * and literal values (`default`, `enum`, `examples`, `const`). Copy-on-write.
 */
export function stripUniqueItemsFromSchema(schema: JsonRecord): JsonRecord {
  return stripSchemaNode(schema, new WeakSet<object>());
}
