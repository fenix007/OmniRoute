/**
 * Single source of truth for Kiro IDE client identity headers.
 *
 * Pure module (no Node built-ins) so it can be imported safely from both
 * provider registry / shared config and server-side executors/services.
 *
 * AWS CodeWhisperer / Amazon Q Developer enforces a minimum Kiro IDE version
 * on `KiroIDE-<x.y.z>` in `User-Agent` / `X-Amz-User-Agent` and rejects older
 * or untagged clients with HTTP 400:
 *   "This version of Kiro is no longer supported. Please update to the latest version of Kiro to continue."
 */

export const KIRO_IDE_VERSION_PIN = "1.6.32";
export const KIRO_VERSION_GATE_TEXT = "This version of Kiro is no longer supported";

const KIRO_SDK_VERSION = "1.0.0";
const KIRO_AGENT_OS = "windows";
const KIRO_AGENT_OS_VERSION = "10.0.26200";
const KIRO_NODE_VERSION = "22.21.1";

const DOTTED_TRIPLE_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const KIRO_IDE_TAG_RE = /KiroIDE-(\d+\.\d+\.\d+)\b/;
const SAFE_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;

export type KiroClientKind = "streaming" | "runtime";

function parseTriple(value: string): [number, number, number] | null {
  const match = DOTTED_TRIPLE_RE.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Returns true strictly when `candidate` is a valid dotted `x.y.z` triple
 * greater than `floor`.
 */
export function isNewerKiroVersion(candidate: string, floor: string): boolean {
  const cand = parseTriple(candidate);
  const base = parseTriple(floor);
  if (!cand || !base) return false;
  if (cand[0] !== base[0]) return cand[0] > base[0];
  if (cand[1] !== base[1]) return cand[1] > base[1];
  return cand[2] > base[2];
}

/**
 * Resolve the effective Kiro IDE version. Honors `KIRO_IDE_VERSION` only when
 * it is a valid dotted triple strictly newer than `KIRO_IDE_VERSION_PIN` so a
 * stale env value can never regress Kiro back behind AWS's version gate.
 */
export function getKiroIdeVersion(envOverride?: string): string {
  const raw =
    envOverride ?? (typeof process !== "undefined" ? process.env?.KIRO_IDE_VERSION : undefined);
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed && isNewerKiroVersion(trimmed, KIRO_IDE_VERSION_PIN)) {
    return trimmed;
  }
  return KIRO_IDE_VERSION_PIN;
}

/**
 * Extract the `x.y.z` version from a `KiroIDE-<x.y.z>` token in a User-Agent
 * string, or null when missing.
 */
export function kiroUserAgentIdeVersion(userAgent: string): string | null {
  const match = KIRO_IDE_TAG_RE.exec(userAgent);
  return match ? match[1] : null;
}

/**
 * Validate an explicit `KIRO_USER_AGENT` override. Only accepted when it is a
 * clean ASCII header value carrying a `KiroIDE-<x.y.z>` tag strictly newer
 * than `KIRO_IDE_VERSION_PIN`. Legacy values like `AWS-SDK-JS/3.0.0 kiro-ide/1.0.0`
 * are ignored so stale `.env` entries cannot trigger HTTP 400 version-gate failures.
 */
export function resolveKiroUserAgentOverride(raw?: string): string | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || !SAFE_HEADER_VALUE_RE.test(trimmed)) return null;
  const version = kiroUserAgentIdeVersion(trimmed);
  if (!version || !isNewerKiroVersion(version, KIRO_IDE_VERSION_PIN)) {
    return null;
  }
  return trimmed;
}

/**
 * Build the canonical AWS SDK + KiroIDE `User-Agent` and `X-Amz-User-Agent`
 * headers shared by Kiro streaming inference, model catalog, and usage calls.
 */
export function buildKiroUserAgentHeaders(options?: {
  client?: KiroClientKind;
  machineId?: string;
  version?: string;
}): { "User-Agent": string; "X-Amz-User-Agent": string } {
  const client = options?.client ?? "streaming";
  const version = options?.version ?? getKiroIdeVersion();
  const machineId = typeof options?.machineId === "string" ? options.machineId.trim() : "";
  const ideTag = machineId ? `KiroIDE-${version}-${machineId}` : `KiroIDE-${version}`;
  const apiPart =
    client === "runtime"
      ? `api/codewhispererruntime#${KIRO_SDK_VERSION} m/N,E`
      : `api/codewhispererstreaming#${KIRO_SDK_VERSION} m/E`;

  return {
    "User-Agent":
      `aws-sdk-js/${KIRO_SDK_VERSION} ua/2.1 ` +
      `os/${KIRO_AGENT_OS}#${KIRO_AGENT_OS_VERSION} ` +
      `lang/js md/nodejs#${KIRO_NODE_VERSION} ` +
      `${apiPart} ${ideTag}`,
    "X-Amz-User-Agent": `aws-sdk-js/${KIRO_SDK_VERSION} ${ideTag}`,
  };
}

/**
 * Return an actionable operator hint when an upstream error matches AWS's Kiro
 * IDE minimum-version gate.
 */
export function kiroVersionGateHint(errorText: string): string | null {
  if (!errorText.includes(KIRO_VERSION_GATE_TEXT)) return null;
  return (
    `Kiro rejected client version ${getKiroIdeVersion()}. ` +
    "Set KIRO_IDE_VERSION to the latest release from https://kiro.dev/changelog/ide/ " +
    "or update KIRO_IDE_VERSION_PIN."
  );
}
