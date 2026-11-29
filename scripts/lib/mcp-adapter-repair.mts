import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  defaultExtensionPackageFilterDisables,
  defaultExtensionPackageIdentities,
  disabledDefaultExtensionIds,
  packageEntryDisablesExtensions,
  packageIdentity,
  packageSourceOf,
  readDefaultExtensionProvenance,
  readDefaultExtensions,
} from "./default-extensions.mjs";
import type { DefaultExtensionEntry } from "./default-extensions.mjs";
import {
  evaluateMcpAdapterCutover,
  mcpAdapterNativePinStaleness,
  mcpAdapterInstalledExactVersion,
  MCP_ADAPTER_CUTOVER_EXTENSION_ID,
} from "./mcp-adapter-cutover.mjs";
import { pathIsProtectedPiConfig, pathWithinOrEqual } from "./tlh-install-paths.mjs";
import { readSettingsLayerForInstall } from "./tlh-install-npm.mjs";

export type McpAdapterRepairDecision =
  | { action: "repair"; source: string; installed: string; declared: string }
  | { action: "skip"; reason: string };

export interface McpAdapterRepairInput {
  agentDir: string;
  homeDir: string;
  /** Merged profile settings (parsed). */
  settings: unknown;
  extension: DefaultExtensionEntry | undefined;
  /** True when the project layer (<agentDir>/.pi/settings.json) is held or unreadable. */
  projectLayerHeld: boolean;
}

const ADAPTER_PACKAGE_SUBPATH = ["node_modules", "@diegopetrucci", "pi-mcp-adapter"];

/**
 * True when <agentDir>/npm (or the installed adapter dir) is a symlink or
 * resolves outside the profile or into the normal Pi config; fail closed on
 * any error. A missing path is safe (nothing to repair).
 */
function npmRootUnsafe(agentDir: string, homeDir: string): boolean {
  try {
    const realAgent = realpathSync(agentDir);
    if (
      pathIsProtectedPiConfig(resolve(agentDir), { homeDir }) ||
      pathIsProtectedPiConfig(realAgent, { homeDir })
    ) {
      return true;
    }
    // lstat every component: any existing symlink is unsafe; ENOENT ends the walk.
    const npmRoot = join(agentDir, "npm");
    let current = npmRoot;
    for (const part of [undefined, ...ADAPTER_PACKAGE_SUBPATH]) {
      if (part !== undefined) current = join(current, part);
      try {
        if (lstatSync(current).isSymbolicLink()) return true;
      } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT") return false;
        return true;
      }
      const real = realpathSync(current);
      if (!pathWithinOrEqual(realAgent, real) || pathIsProtectedPiConfig(real, { homeDir })) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'"'"'`)}'`;

const skip = (reason: string): McpAdapterRepairDecision => ({ action: "skip", reason });

/**
 * Decide whether a TLH-managed exact native MCP adapter pin is stale against
 * the profile's installed npm cache and may be repaired by `pi install`.
 * Pure aside from reading installed package metadata.
 */
export function planMcpAdapterExactPinRepair(
  input: McpAdapterRepairInput,
): McpAdapterRepairDecision {
  const { extension, settings } = input;
  if (extension?.id !== MCP_ADAPTER_CUTOVER_EXTENSION_ID) return skip("not-applicable");
  if (input.projectLayerHeld) return skip("project-layer-held");
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    return skip("settings-invalid");
  }
  const packages = (settings as { packages?: unknown }).packages;
  if (!Array.isArray(packages)) return skip("settings-invalid");
  if (
    disabledDefaultExtensionIds(settings, [extension]).has(extension.id) ||
    defaultExtensionPackageFilterDisables(settings, extension)
  ) {
    return skip("opted-out");
  }

  const canonicalIdentity = packageIdentity(extension.source);
  if (!canonicalIdentity?.startsWith("npm:")) return skip("manifest-not-npm");
  const identities = new Set(defaultExtensionPackageIdentities(extension));
  const matches = packages.filter((entry) => {
    const identity = packageIdentity(entry);
    return identity !== undefined && identities.has(identity);
  });
  if (matches.length !== 1) return skip("not-single-selection");
  const [entry] = matches;
  if (packageIdentity(entry) !== canonicalIdentity) return skip("not-canonical-identity");
  if (packageEntryDisablesExtensions(entry)) return skip("opted-out");
  // Fail closed: only a plain string, or an object whose sole key is `source`.
  if (typeof entry !== "string") {
    const keys = typeof entry === "object" && entry !== null ? Object.keys(entry) : [];
    if (keys.length !== 1 || keys[0] !== "source") return skip("non-plain-selection");
  }
  if (!readDefaultExtensionProvenance(settings).managedPackageIdentities.has(canonicalIdentity)) {
    return skip("unmanaged");
  }
  const source = packageSourceOf(entry);
  if (source !== extension.source) return skip("pin-differs-from-manifest");

  if (npmRootUnsafe(input.agentDir, input.homeDir)) return skip("unsafe-npm-root");
  const staleness = mcpAdapterNativePinStaleness(source, {
    agentDir: input.agentDir,
    homeDir: input.homeDir,
  });
  if (!staleness) return skip("installed-not-stale");
  return { action: "repair", source, ...staleness };
}

export interface McpAdapterRepairConfig {
  agentDir: string;
  homeDir: string;
  settingsPath: string;
  dryRun: boolean;
  noSettings: boolean;
  env: NodeJS.ProcessEnv;
  supportFilePaths: Record<string, string>;
}

export interface McpAdapterRepairIo {
  log(message: string): void;
  warn(message: string): void;
  /** Run `pi install <source>` with the isolated profile; throws on failure. */
  installExact(source: string): void;
}

/** True when the project layer (<agentDir>/.pi/settings.json) is held, unreadable, or holds a legacy adapter. */
export function mcpAdapterProjectLayerHeld(
  agentDir: string,
  homeDir: string,
  extension: DefaultExtensionEntry,
): boolean {
  const layer = readSettingsLayerForInstall(join(agentDir, ".pi", "settings.json"));
  if (layer.kind === "held") return true;
  if (layer.kind === "absent") return false;
  return (
    evaluateMcpAdapterCutover(layer.value, extension, {
      agentDir: join(agentDir, ".pi"),
      homeDir,
      optedOut: false,
      preserveOptOut: false,
    }).action === "hold"
  );
}

export function mcpAdapterOffline(env: NodeJS.ProcessEnv | undefined): boolean {
  return ["1", "true", "yes"].includes(env?.PI_OFFLINE?.toLowerCase() ?? "");
}

/** Repair a stale TLH-managed native exact MCP adapter install; never rewrites settings. */
export function repairMcpAdapterExactPin(
  config: McpAdapterRepairConfig,
  io: McpAdapterRepairIo,
): void {
  try {
    if (config.noSettings || mcpAdapterOffline(config.env)) return;
    const defaultsFile = config.supportFilePaths.DEFAULT_EXTENSIONS_FILE;
    if (!defaultsFile) return;
    const extension = readDefaultExtensions(defaultsFile).find(
      (entry) => entry.id === MCP_ADAPTER_CUTOVER_EXTENSION_ID,
    );
    const settingsLayer = readSettingsLayerForInstall(config.settingsPath);
    if (!extension || settingsLayer.kind !== "settings") return;
    const input = {
      agentDir: config.agentDir,
      homeDir: config.homeDir,
      settings: settingsLayer.value,
      extension,
    };
    const plan = planMcpAdapterExactPinRepair({
      ...input,
      projectLayerHeld: mcpAdapterProjectLayerHeld(config.agentDir, config.homeDir, extension),
    });
    if (plan.action !== "repair") return;
    if (config.dryRun) {
      io.log(
        `Would repair stale MCP adapter install (${plan.installed} -> ${plan.declared}): pi install ${plan.source}`,
      );
      return;
    }
    io.log(`Repairing stale MCP adapter install (${plan.installed} -> ${plan.declared})...`);
    const manual = `run \`npm install --prefix ${shellQuote(join(config.agentDir, "npm"))} ${shellQuote(plan.source.slice("npm:".length))}\` manually, then retry \`tlh update\``;
    try {
      io.installExact(plan.source);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      io.warn(`MCP adapter repair failed (${message}); ${manual}.`);
      return;
    }
    const after = mcpAdapterInstalledExactVersion(plan.source, {
      agentDir: config.agentDir,
      homeDir: config.homeDir,
    });
    if (after !== plan.declared) {
      io.warn(
        `MCP adapter repair ran but the installed adapter is ${after === undefined ? "missing or unreadable" : after} (pinned ${plan.declared}); ${manual}.`,
      );
      return;
    }
    io.log(`MCP adapter install repaired to ${plan.declared}.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.warn(`MCP adapter repair skipped: ${message}`);
  }
}
