/**
 * Target-independent compression guarantee resolver for pre-flight context checks.
 *
 * Mirrors `handleChatCore` modular compression selection (`selectCompressionPlan`)
 * while deliberately EXCLUDING `combo.config.fallbackCompressionMode` (`combo.ts:1650`),
 * which only runs at dispatch index `i > 0`.
 */

import {
  getHeaderValueCaseInsensitive,
  isPlainRecord,
  type HeaderBag,
} from "../contextPreflight.ts";
import { adaptBodyForCompression } from "../compression/bodyAdapter.ts";
import { buildNamedComboLookup, selectCompressionPlan } from "../compression/strategySelector.ts";
import type {
  CompressionConfig,
  CompressionMode,
  CompressionPipelineStep,
} from "../compression/types.ts";
import { getTargetFormat } from "../provider.ts";
import type { ComboLike, CompressionResolutionDeps } from "./types.ts";

const VALID_COMBO_COMPRESSION_MODES = new Set<CompressionMode>([
  "off",
  "lite",
  "standard",
  "aggressive",
  "ultra",
  "rtk",
  "stacked",
  "omniglyph",
]);

/**
 * Mirrors `chatCore.ts:1120-1132`: compression only runs when the body carries
 * a non-empty compressible messages / contents array.
 */
export function hasCompressibleMessages(body: unknown): boolean {
  if (!isPlainRecord(body)) return false;
  try {
    const adapted = adaptBodyForCompression(body).body as Record<string, unknown> | null;
    const reqObj = isPlainRecord(body.request) ? body.request : null;
    const allMessages = adapted?.messages || body.contents || reqObj?.contents || [];
    return Array.isArray(allMessages) && allMessages.length > 0;
  } catch {
    return false;
  }
}

async function loadDefaultCompressionDeps(): Promise<CompressionResolutionDeps> {
  try {
    const [
      { getCompressionSettings },
      { listCompressionCombos, getCompressionComboForRoutingCombo },
    ] = await Promise.all([
      import("../../../src/lib/db/compression"),
      import("../../../src/lib/db/compressionCombos"),
    ]);
    return {
      getCompressionSettings: () => getCompressionSettings(),
      listCompressionCombos: () => listCompressionCombos(),
      getCompressionComboForRoutingCombo: (id: string) => getCompressionComboForRoutingCombo(id),
    };
  } catch {
    return {};
  }
}

function readComboCompressionModeOverride(
  combo: ComboLike | null | undefined
): CompressionMode | null {
  if (!combo) return null;
  const runtimeCfg = isPlainRecord(combo.config) ? combo.config : null;
  const raw =
    typeof runtimeCfg?.compressionMode === "string"
      ? runtimeCfg.compressionMode
      : typeof combo.compressionOverride === "string"
        ? combo.compressionOverride
        : null;
  if (raw && VALID_COMBO_COMPRESSION_MODES.has(raw as CompressionMode)) {
    return raw as CompressionMode;
  }
  return null;
}

async function loadBaseCompressionConfig(
  deps: CompressionResolutionDeps
): Promise<CompressionConfig | null> {
  if (!deps.getCompressionSettings) return null;
  try {
    return await deps.getCompressionSettings();
  } catch {
    return null;
  }
}

function applyComboModeOverride(
  config: CompressionConfig,
  comboOverride: CompressionMode | null,
  comboKey: string | null,
  comboId: string | null
): CompressionConfig {
  if (!comboOverride) return config;
  return {
    ...config,
    comboOverrides: {
      ...(config.comboOverrides ?? {}),
      ...(comboKey ? { [comboKey]: comboOverride } : {}),
      ...(comboId ? { [comboId]: comboOverride } : {}),
    },
  };
}

function applyAssignedCompressionCombo(
  config: CompressionConfig,
  comboKey: string | null,
  comboId: string | null,
  deps: CompressionResolutionDeps
): CompressionConfig {
  if (!comboKey || !deps.getCompressionComboForRoutingCombo) return config;
  try {
    const routingIds = [
      comboId,
      comboKey,
      comboKey.startsWith("combo/") ? comboKey.slice(6) : null,
    ].filter((v): v is string => typeof v === "string" && v.length > 0);
    const assigned =
      routingIds
        .map((id) => deps.getCompressionComboForRoutingCombo?.(id) ?? null)
        .find((c) => c !== null) ?? null;
    if (!assigned || assigned.pipeline.length === 0) return config;
    const nextOverrides = { ...(config.comboOverrides ?? {}) };
    for (const id of routingIds) nextOverrides[id] = "stacked";
    return {
      ...config,
      compressionComboId: assigned.id,
      stackedPipeline: assigned.pipeline,
      comboOverrides: nextOverrides,
    };
  } catch {
    return config;
  }
}

async function loadNamedCombosSafe(
  deps: CompressionResolutionDeps
): Promise<Record<string, CompressionPipelineStep[]>> {
  if (!deps.listCompressionCombos) return {};
  try {
    const list = await deps.listCompressionCombos();
    return Array.isArray(list)
      ? buildNamedComboLookup(list as Parameters<typeof buildNamedComboLookup>[0])
      : {};
  } catch {
    return {};
  }
}

function hasExplicitComboOffOverride(
  config: CompressionConfig,
  comboKey: string | null,
  comboId: string | null
): boolean {
  const overrides = config.comboOverrides;
  if (!overrides) return false;
  const bareComboKey = comboKey?.startsWith("combo/") ? comboKey.slice(6) : null;
  return (
    (comboKey !== null && overrides[comboKey] === "off") ||
    (bareComboKey !== null && overrides[bareComboKey] === "off") ||
    (comboId !== null && overrides[comboId] === "off")
  );
}

/**
 * Shared opt-out predicate used by BOTH Stage 1 pre-flight (`comboCompressionPreflight.ts`)
 * and Stage 2 / legacy proactive `compressContext()` (`chatCore.ts:1694`).
 */
export function isCompressionExplicitlyOptedOut(options: {
  requestHeaders?: HeaderBag;
  combo?: ComboLike | null;
  comboName?: string | null;
  compressionConfig?: CompressionConfig | null;
}): boolean {
  const compressionHeader = (
    getHeaderValueCaseInsensitive(options.requestHeaders, "x-omniroute-compression") || ""
  ).trim();
  if (compressionHeader.toLowerCase() === "off") return true;
  if (readComboCompressionModeOverride(options.combo) === "off") return true;
  const comboKey = options.comboName ?? options.combo?.name ?? null;
  const comboId = options.combo?.id ? String(options.combo.id) : null;
  return Boolean(
    options.compressionConfig &&
    hasExplicitComboOffOverride(options.compressionConfig, comboKey, comboId)
  );
}

function resolveCompressionGuardrail(options: {
  body: unknown;
  combo?: ComboLike | null;
  comboName?: string | null;
  requestHeaders?: HeaderBag;
}):
  | { ok: false }
  | {
      ok: true;
      body: Record<string, unknown>;
      compressionHeader: string;
      comboOverride: CompressionMode | null;
    } {
  if (!isPlainRecord(options.body) || !hasCompressibleMessages(options.body)) return { ok: false };
  if (isCompressionExplicitlyOptedOut(options)) return { ok: false };
  const compressionHeader = (
    getHeaderValueCaseInsensitive(options.requestHeaders, "x-omniroute-compression") || ""
  ).trim();
  const comboOverride = readComboCompressionModeOverride(options.combo);
  return { ok: true, body: options.body, compressionHeader, comboOverride };
}

function buildEffectiveCompressionConfig(
  baseConfig: CompressionConfig,
  comboOverride: CompressionMode | null,
  comboKey: string | null,
  comboId: string | null,
  deps: CompressionResolutionDeps
): CompressionConfig {
  const withOverride = applyComboModeOverride(baseConfig, comboOverride, comboKey, comboId);
  return applyAssignedCompressionCombo(withOverride, comboKey, comboId, deps);
}

export interface GuaranteedCompressionOptions {
  body: unknown;
  provider: string;
  model: string;
  targetFormat?: string | null;
  comboName?: string | null;
  combo?: ComboLike | null;
  requestHeaders?: HeaderBag;
  modelContextLimit?: number | null;
  estimatedTokensForPlan?: number;
  compressionDeps?: CompressionResolutionDeps | null;
}

function buildCompressionPlanInputs(
  options: GuaranteedCompressionOptions,
  body: Record<string, unknown>
): {
  comboKey: string | null;
  comboId: string | null;
  modelContextLimit: number | null;
  estimatedTokens: number;
  requestMaxTokens: number | null;
  targetFormat: string;
} {
  const modelContextLimit = options.modelContextLimit ?? null;
  return {
    comboKey: options.comboName ?? options.combo?.name ?? null,
    comboId: options.combo?.id ? String(options.combo.id) : null,
    modelContextLimit,
    estimatedTokens: options.estimatedTokensForPlan ?? Math.max(1, modelContextLimit ?? 100_000),
    requestMaxTokens: typeof body.max_tokens === "number" ? body.max_tokens : null,
    targetFormat: options.targetFormat || getTargetFormat(options.provider),
  };
}

/**
 * Mirrors `chatCore.ts:1694-1705` + `contextManager.ts:161`:
 * When `settings.enabled === true` (even if `defaultMode === "off"` and
 * `autoTriggerTokens === 0`), legacy proactive `compressContext()` runs on
 * `body.messages` whenever `estimatedTokens > 0.7 * contextLimit` unless
 * explicitly opted out via `isCompressionExplicitlyOptedOut`.
 */
function isLegacyProactiveCompressionActive(
  body: Record<string, unknown>,
  baseConfig: CompressionConfig,
  options: GuaranteedCompressionOptions
): boolean {
  if (!baseConfig.enabled) return false;
  if (!Array.isArray(body.messages) || body.messages.length === 0) return false;
  return !isCompressionExplicitlyOptedOut({
    requestHeaders: options.requestHeaders,
    combo: options.combo,
    comboName: options.comboName,
    compressionConfig: baseConfig,
  });
}

export async function resolveGuaranteedCompressionForTarget(
  options: GuaranteedCompressionOptions
): Promise<boolean> {
  const guard = resolveCompressionGuardrail(options);
  if (!guard.ok) return false;

  const deps = options.compressionDeps ?? (await loadDefaultCompressionDeps());
  const baseConfig = await loadBaseCompressionConfig(deps);
  if (!baseConfig?.enabled) return false;
  if (
    isCompressionExplicitlyOptedOut({
      requestHeaders: options.requestHeaders,
      combo: options.combo,
      comboName: options.comboName,
      compressionConfig: baseConfig,
    })
  ) {
    return false;
  }

  const inputs = buildCompressionPlanInputs(options, guard.body);
  const effectiveConfig = buildEffectiveCompressionConfig(
    baseConfig,
    guard.comboOverride,
    inputs.comboKey,
    inputs.comboId,
    deps
  );
  const namedCombos = await loadNamedCombosSafe(deps);

  const plan = selectCompressionPlan(
    effectiveConfig,
    inputs.comboKey,
    inputs.estimatedTokens,
    guard.body,
    { provider: options.provider, targetFormat: inputs.targetFormat, model: options.model },
    namedCombos,
    guard.compressionHeader || null,
    { modelContextLimit: inputs.modelContextLimit, requestMaxTokens: inputs.requestMaxTokens }
  );
  if (plan.mode !== "off") return true;
  return isLegacyProactiveCompressionActive(guard.body, baseConfig, options);
}
