import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readDefaultExtensions } from "../../scripts/lib/default-extensions.mjs";
import { MCP_ADAPTER_CUTOVER_EXTENSION_ID } from "../../scripts/lib/mcp-adapter-cutover.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MCP_ADAPTER_PACKAGE = "@diegopetrucci/pi-mcp-adapter";
const EXACT_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function readInstallShPinnedPiVersion() {
  const installSh = readFileSync(join(repoRoot, "install.sh"), "utf8");
  const match = installSh.match(/^TLH_PINNED_PI_VERSION="([^"]+)"$/m);
  if (!match) {
    throw new Error('install.sh is missing TLH_PINNED_PI_VERSION="..."');
  }
  return match[1];
}

function readBundledMcporterSource() {
  const mcporter = readDefaultExtensions(join(repoRoot, "config", "default-extensions.json")).find(
    (entry) => entry.id === MCP_ADAPTER_CUTOVER_EXTENSION_ID,
  );
  if (!mcporter) {
    throw new Error("config/default-extensions.json is missing the mcporter entry");
  }
  const prefix = `npm:${MCP_ADAPTER_PACKAGE}@`;
  if (
    !mcporter.source.startsWith(prefix) ||
    !EXACT_VERSION_RE.test(mcporter.source.slice(prefix.length))
  ) {
    throw new Error(
      `bundled mcporter source must be an exact npm pin, found ${JSON.stringify(mcporter.source)}`,
    );
  }
  return mcporter.source;
}

export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function nextPatchVersion(version) {
  const match = EXACT_VERSION_RE.exec(version);
  if (!match) {
    throw new Error(`expected an exact X.Y.Z version, found ${JSON.stringify(version)}`);
  }
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

export const TLH_PINNED_PI_VERSION = readInstallShPinnedPiVersion();
export const bundledMcporterSource = readBundledMcporterSource();
export const bundledMcporterIdentity = `npm:${MCP_ADAPTER_PACKAGE}`;
export const bundledMcporterVersion = bundledMcporterSource.slice(
  `${bundledMcporterIdentity}@`.length,
);
export const bundledMcporterNewerVersion = nextPatchVersion(bundledMcporterVersion);
export const bundledMcporterVersionPattern = escapeRegExp(bundledMcporterVersion);
export const TLH_PINNED_PI_VERSION_PATTERN = escapeRegExp(TLH_PINNED_PI_VERSION);
