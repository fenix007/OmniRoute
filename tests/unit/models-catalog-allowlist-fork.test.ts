import test from "node:test";
import assert from "node:assert/strict";
import {
  filterModelsByCatalogAllowlist,
  getCatalogAllowlistCacheSignature,
  isAutoCombosCatalogDisabled,
  parseModelsCatalogAllowlist,
} from "../../src/app/api/v1/models/catalogAllowlist.ts";

test("parseModelsCatalogAllowlist returns null when unset or blank", () => {
  assert.equal(parseModelsCatalogAllowlist({}), null);
  assert.equal(parseModelsCatalogAllowlist({ OMNIROUTE_MODELS_CATALOG_ALLOWLIST: "   " }), null);
});

test("parseModelsCatalogAllowlist expands canonical aliases (codex/cx, kiro/kr)", () => {
  const allowlist = parseModelsCatalogAllowlist({
    OMNIROUTE_MODELS_CATALOG_ALLOWLIST: "codex, combo, kiro",
  });
  assert.ok(allowlist);
  assert.equal(allowlist.has("codex"), true);
  assert.equal(allowlist.has("cx"), true);
  assert.equal(allowlist.has("kiro"), true);
  assert.equal(allowlist.has("kr"), true);
  assert.equal(allowlist.has("combo"), true);
  assert.equal(allowlist.has("auto"), false);
  assert.equal(isAutoCombosCatalogDisabled(allowlist, {}), true);
});

test("filterModelsByCatalogAllowlist keeps codex/combo/kiro and drops auto/* and unlisted providers", () => {
  const env = { OMNIROUTE_MODELS_CATALOG_ALLOWLIST: "codex,combo,kiro" };
  const allowlist = parseModelsCatalogAllowlist(env);
  const models = [
    { id: "auto", owned_by: "combo", root: "auto" },
    { id: "auto/coding", owned_by: "combo", root: "auto/coding" },
    { id: "coding", owned_by: "combo", root: "coding" },
    { id: "gpt-6.2-sol", owned_by: "combo", root: "gpt-6.2-sol" },
    { id: "codex/gpt-6.2-sol", owned_by: "codex", root: "codex/gpt-6.2-sol" },
    { id: "cx/gpt-6.3-astra", owned_by: "cx", root: "codex/gpt-6.3-astra" },
    { id: "kr/claude-sonnet-4.5", owned_by: "kiro", root: "kiro/claude-sonnet-4.5" },
    { id: "openai/gpt-4o", owned_by: "openai", root: "openai/gpt-4o" },
    { id: "perplexity-web/sonar", owned_by: "perplexity-web", root: "perplexity-web/sonar" },
  ];

  const filtered = filterModelsByCatalogAllowlist(
    models,
    allowlist,
    { cx: "codex", kr: "kiro" },
    env
  );
  assert.deepEqual(
    filtered.map((m) => m.id),
    ["coding", "gpt-6.2-sol", "codex/gpt-6.2-sol", "cx/gpt-6.3-astra", "kr/claude-sonnet-4.5"]
  );
});

test("OMNIROUTE_MODELS_CATALOG_DISABLE_AUTO hides auto/* even when allowlist is unset", () => {
  const env = { OMNIROUTE_MODELS_CATALOG_DISABLE_AUTO: "true" };
  const models = [
    { id: "auto", owned_by: "combo" },
    { id: "auto/fast", owned_by: "combo" },
    { id: "coding", owned_by: "combo" },
    { id: "openai/gpt-5", owned_by: "openai" },
  ];
  const filtered = filterModelsByCatalogAllowlist(models, null, {}, env);
  assert.deepEqual(
    filtered.map((m) => m.id),
    ["coding", "openai/gpt-5"]
  );
  assert.equal(getCatalogAllowlistCacheSignature(env), "|1");
});
