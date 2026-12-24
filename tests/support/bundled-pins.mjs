import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readDefaultExtensions } from "../../scripts/lib/default-extensions.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PROJECT_MCP_JSON_PACKAGE = "@diegopetrucci/pi-project-mcp-json";
const PROJECT_MCP_JSON_EXTENSION_ID = "project-mcp-json";
const EXACT_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function readInstallShPinnedPiVersion() {
  const installSh = readFileSync(join(repoRoot, "install.sh"), "utf8");
  const match = installSh.match(/^TLH_PINNED_PI_VERSION="([^"]+)"$/m);
  if (!match) {
    throw new Error('install.sh is missing TLH_PINNED_PI_VERSION="..."');
  }
  return match[1];
}

function readBundledProjectMcpJsonSource() {
  const entry = readDefaultExtensions(join(repoRoot, "config", "default-extensions.json")).find(
    (item) => item.id === PROJECT_MCP_JSON_EXTENSION_ID,
  );
  if (!entry) {
    throw new Error("config/default-extensions.json is missing the project-mcp-json entry");
  }
  const prefix = `npm:${PROJECT_MCP_JSON_PACKAGE}@`;
  if (
    !entry.source.startsWith(prefix) ||
    !EXACT_VERSION_RE.test(entry.source.slice(prefix.length))
  ) {
    throw new Error(
      `bundled project-mcp-json source must be an exact npm pin, found ${JSON.stringify(entry.source)}`,
    );
  }
  return entry.source;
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
export const bundledProjectMcpJsonSource = readBundledProjectMcpJsonSource();
export const bundledProjectMcpJsonIdentity = `npm:${PROJECT_MCP_JSON_PACKAGE}`;
export const bundledProjectMcpJsonVersion = bundledProjectMcpJsonSource.slice(
  `${bundledProjectMcpJsonIdentity}@`.length,
);
export const bundledProjectMcpJsonVersionPattern = escapeRegExp(bundledProjectMcpJsonVersion);
export const TLH_PINNED_PI_VERSION_PATTERN = escapeRegExp(TLH_PINNED_PI_VERSION);
