import pkg from "../../../package.json" with { type: "json" };

export function formatVersionLabel(
  baseVersion = pkg.version,
  forkVersion = process.env.NEXT_PUBLIC_OMNIROUTE_FORK_VERSION
): string {
  const trimmed = forkVersion?.trim();
  if (!trimmed) return `v${baseVersion}`;
  return trimmed.startsWith("v") || trimmed.startsWith("fork") ? trimmed : `v${trimmed}`;
}

export const APP_CONFIG = {
  name: "OmniRoute",
  description: "AI Gateway for Multi-Provider LLMs",
  version: pkg.version,
  forkVersion: process.env.NEXT_PUBLIC_OMNIROUTE_FORK_VERSION?.trim() || null,
  displayVersion: formatVersionLabel(),
};

export const THEME_CONFIG = {
  storageKey: "theme",
  defaultTheme: "system",
};
