import type { Semver } from "./mcp-adapter-cutover.mjs";
import type { InstallerSettingsPaths } from "./tlh-install-paths.mjs";
import type { FileIdentity } from "./tlh-settings-cas.mjs";
import { MCP_CONFIG_NAME, MCP_ADAPTER_CONFIG_NAME } from "./mcp-adapter-cutover.mjs";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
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
  effectiveStartupDecisions,
  evaluateMcpAdapterCutover,
  mcpAdapterStartupGuardNotice,
  readStartupJson,
  mcpAdapterNativePinStaleness,
  mcpAdapterInstalledExactVersion,
  mcpAdapterInstalledPackageDir,
  MCP_ADAPTER_CUTOVER_EXTENSION_ID,
  MCP_ADAPTER_NATIVE_MAJOR,
  mcpAdapterLegacyFloorSource,
} from "./mcp-adapter-cutover.mjs";
import { pathIsProtectedPiConfig, pathWithinOrEqual } from "./tlh-install-paths.mjs";
import { readSettingsLayerForInstall } from "./tlh-install-npm.mjs";
import { backupPathWithTimestamp } from "./tlh-install-utils.mjs";
import {
  commitSettings,
  SettingsConflictError,
  SettingsLockTimeoutError,
  SettingsWriteError,
  settingsSnapshotText,
  snapshotSettings,
  type SettingsSnapshot,
} from "./tlh-settings-cas.mjs";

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

export interface McpAdapterRepairConfig extends InstallerSettingsPaths {
  dryRun: boolean;
  noSettings: boolean;
  env: NodeJS.ProcessEnv;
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

/**
 * Return why the finished install still cannot start under the wrapper's
 * startup guard (profile settings only), with a fix, or undefined. Names only
 * paths and versions; never other settings content.
 */
export function mcpAdapterStartupHoldMessage(
  config: Pick<
    McpAdapterRepairConfig,
    "agentDir" | "homeDir" | "settingsPath" | "supportFilePaths" | "env"
  >,
): string | undefined {
  const { agentDir, homeDir, settingsPath } = config;
  const lead = "The install finished, but TLH won't start";
  let settings: Record<string, unknown>;
  try {
    settings = readStartupJson(settingsPath, "profile settings");
  } catch (error) {
    // The guard reads the same file and refuses for the same reason.
    return `${lead}. ${error instanceof Error ? error.message : String(error)}`;
  }
  try {
    const defaultsFile = config.supportFilePaths.DEFAULT_EXTENSIONS_FILE;
    if (!defaultsFile) return undefined;
    const extension = readDefaultExtensions(defaultsFile).find(
      (entry) => entry.id === MCP_ADAPTER_CUTOVER_EXTENSION_ID,
    );
    if (!extension) return undefined;
    // With no project settings there is exactly the profile decision.
    const [decision] = effectiveStartupDecisions(
      settings,
      {},
      extension,
      agentDir,
      agentDir,
      homeDir,
    );
    if (!decision) return undefined;
    const unsafe = decision.selected.filter(
      (selection) =>
        mcpAdapterStartupGuardNotice({ ...decision, selected: [selection] }) !== undefined,
    );
    const [selection] = unsafe;
    if (!selection) return undefined;

    const declared =
      selection.versionSource === "declared" && selection.version
        ? formatSemver(selection.version)
        : undefined;
    const installed =
      selection.metadata.kind === "found" && selection.metadata.version
        ? formatSemver(selection.metadata.version)
        : undefined;
    const selects = `${settingsPath} selects ${declared ? `pi-mcp-adapter ${declared}` : "no exact release version of pi-mcp-adapter"}`;
    // Nothing reinstalls an unreadable copy while its folder is there.
    if (unsafe.length === 1 && selection.metadata.kind === "invalid") {
      const folder = npmRootUnsafe(agentDir, homeDir)
        ? undefined
        : mcpAdapterInstalledPackageDir(selection.source, { agentDir, homeDir });
      if (folder) {
        const problem = `${lead}: ${selects}, and the installed copy in ${folder} can't be read.`;
        // Only an exact release is accepted by the guard once the folder is gone.
        return declared
          ? `${problem} Delete that folder, then run \`tlh update\`.`
          : `${problem} Set the pi-mcp-adapter entry to ${extension.source}, delete that folder, then run \`tlh update\`.`;
      }
    }
    if (unsafe.length > 1 || !installed || !selection.identity.startsWith("npm:")) {
      return `${lead}: the pi-mcp-adapter selected in ${settingsPath} could not be verified against the installed package. Keep one adapter entry with an exact version (this release uses ${extension.source}), then run \`tlh update\`.`;
    }
    const problem = `${lead}: ${selects}, but the installed version is ${installed}.`;
    // A rerun only helps when it would reinstall this release's pin.
    const rerunRepairs =
      planMcpAdapterExactPinRepair({
        agentDir,
        homeDir,
        settings,
        extension,
        projectLayerHeld: false,
      }).action === "repair";
    if (!rerunRepairs) {
      return `${problem} Set the pi-mcp-adapter version in ${settingsPath} to ${installed}.`;
    }
    if (mcpAdapterProjectLayerHeld(agentDir, homeDir, extension)) {
      return `${problem} The adapter reinstall is skipped while ${join(agentDir, ".pi", "settings.json")} is unreadable or selects an older or unverified pi-mcp-adapter, so fix that file first, then run \`tlh update\`.`;
    }
    if (mcpAdapterOffline(config.env)) {
      return `${problem} PI_OFFLINE is set, so the adapter was not reinstalled; run \`tlh update\` online, without PI_OFFLINE.`;
    }
    return `${problem} Resolve the adapter reinstall problem reported above, then run \`tlh update\` again.`;
  } catch {
    // A failure of this check alone must not fail a completed install.
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Auto-cutover of eligible held (legacy) adapter profiles to the manifest v5 pin
// ---------------------------------------------------------------------------
//
// Orchestrated only by the installer flow (never merge-settings/doctor). TLH
// writes the pin itself and verifies on-disk state afterwards because Pi's
// `install` records settings errors instead of throwing and is a no-op for an
// identical source already present.

export type McpAdapterAutoCutoverAssessment =
  | (McpAdapterExpectedFloor & {
      kind: "eligible";
      index: number;
      toVersion: string;
      /** Pre-merge prediction of merge-settings' legacy-floor rewrite of this pin, if any. */
      floor?: McpAdapterExpectedFloor;
    })
  | { kind: "ineligible"; reason: string };

/** The exact pin transition merge-settings' legacy floor is expected to make. */
export interface McpAdapterExpectedFloor {
  from: string;
  to: string;
  fromVersion: string;
}

export interface McpAdapterAutoCutoverIo extends McpAdapterRepairIo {
  /** Test seam: after the first post-merge assessment, before the commit re-check. */
  beforeCommit?(): void;
  /** Test seam: after the final re-read, before settings are written. */
  beforeWrite?(): void;
  /** Test seam: after the write, before the global-file re-check. */
  afterWrite?(): void;
}

const GLOBAL_MCP_CONFIG_FILES = [MCP_CONFIG_NAME, MCP_ADAPTER_CONFIG_NAME] as const;

const formatSemver = (v: Semver): string => `${v.major}.${v.minor}.${v.patch}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const ineligible = (reason: string): McpAdapterAutoCutoverAssessment => ({
  kind: "ineligible",
  reason,
});

/** Fail closed: anything but a verified ENOENT (empty file, dangling link, EACCES...) counts as present. */
function globalMcpConfigPresent(agentDir: string): boolean {
  for (const name of GLOBAL_MCP_CONFIG_FILES) {
    try {
      lstatSync(join(agentDir, name));
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "ENOENT") return true;
    }
  }
  return false;
}

function stayOnLegacyRequested(settings: Record<string, unknown>): boolean {
  const tlh = settings.tlh;
  if (!isRecord(tlh) || !Object.hasOwn(tlh, "mcpAdapter")) return false;
  const adapter = tlh.mcpAdapter;
  if (!isRecord(adapter)) return true;
  const value = adapter.stayOnLegacy;
  return value !== undefined && value !== false;
}

/**
 * Pure-ish eligibility check (reads the filesystem, writes nothing).
 * `expectedFloor` is the pre-merge prediction of merge-settings' legacy-floor
 * rewrite; it is the only tolerated installed-metadata conflict (same index, the
 * entry equals the predicted `to`, installed version equals the pre-merge pin).
 */
export function assessMcpAdapterAutoCutover(
  config: Pick<McpAdapterRepairConfig, "agentDir" | "homeDir" | "noSettings" | "env">,
  extension: DefaultExtensionEntry | undefined,
  settings: unknown,
  expectedFloor?: McpAdapterExpectedFloor,
): McpAdapterAutoCutoverAssessment {
  if (config.noSettings) return ineligible("no-settings");
  if (mcpAdapterOffline(config.env)) return ineligible("offline");
  if (extension?.id !== MCP_ADAPTER_CUTOVER_EXTENSION_ID) return ineligible("not-applicable");
  if (!isRecord(settings) || !Array.isArray(settings.packages))
    return ineligible("settings-invalid");
  if (stayOnLegacyRequested(settings)) return ineligible("stay-on-legacy");
  if (
    disabledDefaultExtensionIds(settings, [extension]).has(extension.id) ||
    defaultExtensionPackageFilterDisables(settings, extension)
  ) {
    return ineligible("opted-out");
  }
  if (mcpAdapterProjectLayerHeld(config.agentDir, config.homeDir, extension)) {
    return ineligible("project-layer-held");
  }

  const canonicalIdentity = packageIdentity(extension.source);
  if (!canonicalIdentity?.startsWith("npm:")) return ineligible("manifest-not-npm");
  const decision = evaluateMcpAdapterCutover(settings, extension, {
    agentDir: config.agentDir,
    homeDir: config.homeDir,
    optedOut: false,
    preserveOptOut: false,
  });
  const target = decision.targetVersion;
  if (!target || target.major < MCP_ADAPTER_NATIVE_MAJOR) return ineligible("target-not-v5");
  if (decision.action !== "hold") return ineligible("not-held");
  if (decision.selected.length !== 1) return ineligible("not-single-selection");
  const [selection] = decision.selected;
  if (decision.reason === "installed-metadata-conflict") {
    const installed =
      selection?.metadata.kind === "found" && selection.metadata.version
        ? formatSemver(selection.metadata.version)
        : undefined;
    const floorRewrite =
      expectedFloor !== undefined &&
      selection !== undefined &&
      selection.source === expectedFloor.to &&
      settings.packages[selection.index] === expectedFloor.to &&
      installed === expectedFloor.fromVersion;
    if (!floorRewrite) return ineligible("metadata-conflict");
  } else if (decision.reason !== "selected-pre-v5") {
    return ineligible("not-pre-v5-hold");
  }
  if (!selection || selection.identity !== canonicalIdentity) {
    return ineligible("not-canonical-identity");
  }
  if (selection.versionSource !== "declared" || !selection.version) {
    return ineligible("not-exact-pin");
  }
  if (selection.version.major >= 3) return ineligible("not-old-layout");
  if (selection.metadata.kind === "invalid") return ineligible("invalid-installed-metadata");
  const entry = settings.packages[selection.index];
  if (typeof entry !== "string" || entry !== selection.source) return ineligible("non-plain-pin");
  if (!readDefaultExtensionProvenance(settings).managedPackageIdentities.has(canonicalIdentity)) {
    return ineligible("unmanaged");
  }
  if (npmRootUnsafe(config.agentDir, config.homeDir)) return ineligible("unsafe-npm-root");
  // Last gate so a held profile that is ONLY blocked by global config gets the preview notice.
  if (globalMcpConfigPresent(config.agentDir)) return ineligible("global-config");
  return {
    kind: "eligible",
    index: selection.index,
    from: entry,
    to: extension.source,
    fromVersion: formatSemver(selection.version),
    toVersion: formatSemver(target),
  };
}

function readCutoverInputs(
  config: McpAdapterRepairConfig,
): { extension: DefaultExtensionEntry; raw: string; settings: unknown } | undefined {
  const defaultsFile = config.supportFilePaths.DEFAULT_EXTENSIONS_FILE;
  if (!defaultsFile) return undefined;
  const extension = readDefaultExtensions(defaultsFile).find(
    (entry) => entry.id === MCP_ADAPTER_CUTOVER_EXTENSION_ID,
  );
  if (!extension) return undefined;
  // readSettingsLayerForInstall rejects symlinks/non-files/invalid JSON.
  if (readSettingsLayerForInstall(config.settingsPath).kind !== "settings") return undefined;
  const raw = readFileSync(config.settingsPath, "utf8");
  return { extension, raw, settings: JSON.parse(raw) as unknown };
}

/** Like readCutoverInputs, but the settings come from one locked snapshot (the CAS token for the write). */
function readCutoverInputsSnapshot(
  config: McpAdapterRepairConfig,
): { extension: DefaultExtensionEntry; snapshot: SettingsSnapshot; settings: unknown } | undefined {
  const defaultsFile = config.supportFilePaths.DEFAULT_EXTENSIONS_FILE;
  if (!defaultsFile) return undefined;
  const extension = readDefaultExtensions(defaultsFile).find(
    (entry) => entry.id === MCP_ADAPTER_CUTOVER_EXTENSION_ID,
  );
  if (!extension) return undefined;
  const snapshot = snapshotSettings(config.settingsPath, { homeDir: config.homeDir });
  const text = settingsSnapshotText(snapshot);
  if (text === undefined) return undefined;
  return { extension, snapshot, settings: JSON.parse(text) as unknown };
}

/** Pre-merge capture. Never throws; failures are ineligible. */
export function captureMcpAdapterAutoCutover(
  config: McpAdapterRepairConfig,
): McpAdapterAutoCutoverAssessment {
  try {
    if (config.noSettings) return ineligible("no-settings");
    const inputs = readCutoverInputs(config);
    if (!inputs) return ineligible("settings-unavailable");
    const assessment = assessMcpAdapterAutoCutover(config, inputs.extension, inputs.settings);
    if (assessment.kind !== "eligible") return assessment;
    const decision = evaluateMcpAdapterCutover(inputs.settings, inputs.extension, {
      agentDir: config.agentDir,
      homeDir: config.homeDir,
      optedOut: false,
      preserveOptOut: false,
    });
    const floor = mcpAdapterLegacyFloorSource(inputs.extension, decision, inputs.settings);
    return floor
      ? {
          ...assessment,
          floor: {
            from: floor.from,
            to: floor.to,
            fromVersion: assessment.fromVersion,
          },
        }
      : assessment;
  } catch {
    return ineligible("error");
  }
}

export function mcpAdapterGlobalConfigNotice(agentDir: string): string {
  return `MCP adapter v5 cutover was not applied automatically: ${join(agentDir, "mcp.json")} or ${join(agentDir, "mcp-adapter.json")} exists. Run \`tlh defaults migrate-mcp\` to preview the migration (a preview only; nothing is changed until you apply it).`;
}

/** Privacy: only recognized adapter versions and fixed classifications are ever reported. */
function observedPins(settingsPath: string, extension: DefaultExtensionEntry): string {
  try {
    const settings: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
    const identities = new Set(defaultExtensionPackageIdentities(extension));
    const packages =
      isRecord(settings) && Array.isArray(settings.packages) ? settings.packages : [];
    const pins = packages
      .filter((entry) => {
        const identity = packageIdentity(entry);
        return identity !== undefined && identities.has(identity);
      })
      .map((entry) => {
        if (typeof entry !== "string") return "object entry";
        const version = entry.slice(entry.lastIndexOf("@") + 1);
        return /^\d+\.\d+\.\d+$/.test(version) ? version : "custom selector";
      });
    return pins.length > 0 ? pins.join(", ") : "none";
  } catch {
    return "unreadable";
  }
}

/** True only when exactly one adapter entry is on disk and it is the plain-string `to` pin. */
function onDiskSelectionEquals(
  settingsPath: string,
  extension: DefaultExtensionEntry,
  to: string,
): boolean {
  try {
    const settings: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (!isRecord(settings) || !Array.isArray(settings.packages)) return false;
    const identities = new Set(defaultExtensionPackageIdentities(extension));
    const matches = settings.packages.filter((entry) => {
      const identity = packageIdentity(entry);
      return identity !== undefined && identities.has(identity);
    });
    return matches.length === 1 && matches[0] === to;
  } catch {
    return false;
  }
}

export const MCP_ADAPTER_V5_SUCCESS_NOTICE = [
  "Review after the MCP adapter v5 move:",
  "  - Restart any running tlh sessions.",
  "  - Review project and parent-folder .pi/mcp.json files that use adapter-only fields (see docs/mcp.md).",
  "  - Project MCP servers are gated only by project trust (no separate approval).",
  "  - mcpScript is off by default (settings.scriptMode).",
].join("\n");

/**
 * Move an eligible held profile to the manifest v5 pin. `pre` is the pre-merge
 * capture; both it and the post-merge assessment must be eligible. Throws (so
 * the installer exits nonzero before the bulk refresh) when the post-write
 * state cannot be verified.
 */
export function applyMcpAdapterAutoCutover(
  config: McpAdapterRepairConfig,
  pre: McpAdapterAutoCutoverAssessment,
  io: McpAdapterAutoCutoverIo,
): void {
  if (config.noSettings || mcpAdapterOffline(config.env)) return;
  const noticeGlobal = (): void => io.warn(mcpAdapterGlobalConfigNotice(config.agentDir));
  if (pre.kind === "ineligible") {
    if (pre.reason === "global-config") noticeGlobal();
    return;
  }

  let extension: DefaultExtensionEntry;
  let final: McpAdapterAutoCutoverAssessment;
  let original: { snapshot: Extract<SettingsSnapshot, { state: "present" }>; settings: unknown };
  try {
    if (config.dryRun) {
      io.log(
        `Would move MCP adapter to v5 (${pre.fromVersion} -> ${pre.toVersion}): back up settings, set ${pre.to}, then pi install ${pre.to}.`,
      );
      return;
    }
    const first = readCutoverInputs(config);
    if (!first) return;
    const firstAssessment = assessMcpAdapterAutoCutover(
      config,
      first.extension,
      first.settings,
      pre.floor,
    );
    if (firstAssessment.kind === "ineligible") {
      if (firstAssessment.reason === "global-config") noticeGlobal();
      return;
    }
    io.beforeCommit?.();
    // Re-check immediately before the write: files/settings may have changed.
    const second = readCutoverInputsSnapshot(config);
    if (!second || second.snapshot.state !== "present") return;
    final = assessMcpAdapterAutoCutover(config, second.extension, second.settings, pre.floor);
    if (final.kind === "ineligible") {
      io.warn(`MCP adapter v5 cutover aborted (${final.reason}); no changes were made.`);
      if (final.reason === "global-config") noticeGlobal();
      return;
    }
    io.beforeWrite?.();
    extension = second.extension;
    original = { snapshot: second.snapshot, settings: second.settings };
  } catch (error) {
    if (error instanceof SettingsLockTimeoutError) {
      io.warn(
        "MCP adapter v5 cutover skipped: settings.json is locked by another process. The profile stays on its current adapter pin; no changes were made. Re-run `tlh update` once it is idle.",
      );
      return;
    }
    // Never echo error text: it can embed raw settings content (e.g. JSON parse errors).
    io.warn("MCP adapter v5 cutover skipped: settings.json could not be read or parsed.");
    return;
  }

  const { from, to, index } = final;
  const next = JSON.parse(JSON.stringify(original.settings)) as { packages: unknown[] };
  next.packages[index] = to;
  const wrote = `${JSON.stringify(next, null, 2)}\n`;
  const requestedBackup = backupPathWithTimestamp(config.settingsPath);
  let backupPath = requestedBackup;
  const homeOptions = { agentDir: config.agentDir, homeDir: config.homeDir };
  const quotedPrefix = shellQuote(join(config.agentDir, "npm"));
  const npmFor = (source: string): string =>
    `npm install --prefix ${quotedPrefix} ${shellQuote(source.slice("npm:".length))}`;
  const observedState = (): string =>
    `Observed: adapter pin ${observedPins(config.settingsPath, extension)}; installed adapter ${mcpAdapterInstalledExactVersion(to, homeOptions) ?? "missing or unreadable"}.`;
  const unrestoredRecovery = (): string[] => [
    "Recovery:",
    `  1. Compare ${config.settingsPath} with the backup and decide which adapter pin to keep.`,
    `  2. To finish the move to v5: set the adapter entry to "${to}" and run \`${npmFor(to)}\`, then \`tlh update\`.`,
    `  3. To stay on the legacy adapter: set the entry to "${from}" and run \`${npmFor(from)}\`, and set "tlh": { "mcpAdapter": { "stayOnLegacy": true } } in ${config.settingsPath} so the next full \`tlh update\` does not move the profile again.`,
  ];
  let committedIdentity: FileIdentity | undefined;
  /** Restore `restore` only when settings.json is byte-identical to `expected` and still the file TLH wrote (CAS commit). */
  const rollbackIf = (expected: string | Buffer, restore: string | Buffer): boolean => {
    try {
      const current = snapshotSettings(config.settingsPath, { homeDir: config.homeDir });
      if (current.state !== "present" || !current.bytes.equals(Buffer.from(expected))) return false;
      commitSettings(config.settingsPath, current, restore, {
        homeDir: config.homeDir,
        // A same-bytes atomic replacement by another writer is not ours to roll back.
        ...(committedIdentity ? { expectedIdentity: committedIdentity } : {}),
      });
      return true;
    } catch {
      return false;
    }
  };

  try {
    const committed = commitSettings(config.settingsPath, original.snapshot, wrote, {
      backup: requestedBackup,
      homeDir: config.homeDir,
    });
    if (committed.backupPath !== undefined) backupPath = committed.backupPath;
    committedIdentity = committed.identity;
    io.log(`Moving MCP adapter to v5 (${final.fromVersion} -> ${final.toVersion})...`);
  } catch (error) {
    if (error instanceof SettingsWriteError && error.outcome === "not-written") {
      if (error instanceof SettingsConflictError || error instanceof SettingsLockTimeoutError) {
        // Optional cutover: settings changed or are locked; nothing was written and pi install is not run.
        io.warn(
          `MCP adapter v5 cutover skipped: settings.json ${error instanceof SettingsConflictError ? "changed while TLH was preparing the write" : "is locked by another process"}. The profile stays on its current adapter pin (${from}); no changes were made. Re-run \`tlh update\` once settings are stable.`,
        );
        return;
      }
      throw new Error(
        error.backupPath !== undefined
          ? `MCP adapter v5 cutover aborted: settings.json could not be written (${error.name}); settings.json was left unchanged, a backup was created at ${error.backupPath}, and pi install was not run.`
          : `MCP adapter v5 cutover aborted: settings.json could not be written (${error.name}); nothing was changed and pi install was not run.`,
      );
    }
    // Uncertain (or unclassified): settings may have been replaced. Never run pi install blindly.
    const kept = error instanceof SettingsWriteError ? error.backupPath : undefined;
    throw new Error(
      [
        "MCP adapter v5 cutover aborted: the settings.json write could not be confirmed; pi install was not run.",
        `${config.settingsPath} was left as is.`,
        kept ? `Settings backup kept at ${kept}.` : "No settings backup is confirmed.",
        observedState(),
        ...unrestoredRecovery(),
      ].join("\n"),
    );
  }
  io.afterWrite?.();

  // A global MCP config may have appeared after the last eligibility check.
  if (globalMcpConfigPresent(config.agentDir)) {
    const restoredGlobal = rollbackIf(wrote, original.snapshot.bytes);
    io.warn(mcpAdapterGlobalConfigNotice(config.agentDir));
    throw new Error(
      [
        "MCP adapter v5 cutover aborted: a global mcp.json or mcp-adapter.json appeared before pi install; pi install was not run.",
        restoredGlobal
          ? `Restored the previous adapter pin (${from}) in ${config.settingsPath}.`
          : `${config.settingsPath} was NOT restored automatically (it changed since TLH wrote it, or could not be verified).`,
        `Settings backup kept at ${backupPath}.`,
        observedState(),
        ...(restoredGlobal ? [] : unrestoredRecovery()),
      ].join("\n"),
    );
  }

  let installError: string | undefined;
  try {
    io.installExact(to);
  } catch (error) {
    installError = error instanceof Error ? error.message : String(error);
  }
  const installed = mcpAdapterInstalledExactVersion(to, homeOptions);
  const pinOk = onDiskSelectionEquals(config.settingsPath, extension, to);
  const cacheOk = installed === final.toVersion;
  // Fail closed: a global MCP config may have appeared while pi install ran.
  const globalAppeared = globalMcpConfigPresent(config.agentDir);
  if (installError === undefined && pinOk && cacheOk && !globalAppeared) {
    io.log(`MCP adapter moved to v5 (${final.toVersion}). Settings backup: ${backupPath}`);
    io.log(MCP_ADAPTER_V5_SUCCESS_NOTICE);
    return;
  }

  if (globalAppeared) io.warn(mcpAdapterGlobalConfigNotice(config.agentDir));
  const problem =
    installError !== undefined
      ? `pi install failed (${installError})`
      : globalAppeared
        ? "a global mcp.json or mcp-adapter.json appeared during pi install"
        : !pinOk
          ? "pi install exited 0 but settings.json does not hold the v5 pin"
          : `pi install exited 0 but the installed adapter is ${installed ?? "missing or unreadable"} (expected ${final.toVersion})`;

  // Restore the legacy pin only if settings are byte-identical to what TLH wrote.
  const restored = rollbackIf(wrote, original.snapshot.bytes);
  const afterCache = mcpAdapterInstalledExactVersion(to, homeOptions) ?? "missing or unreadable";
  const observed = observedState();
  if (restored) {
    throw new Error(
      [
        `MCP adapter v5 cutover failed: ${problem}.`,
        `Restored the previous adapter pin (${from}) in ${config.settingsPath}; settings backup kept at ${backupPath}.`,
        observed,
        afterCache === final.fromVersion && !globalAppeared
          ? "Run `tlh update` to retry."
          : `The installed adapter (${afterCache}) does not match the restored pin (${final.fromVersion}). Run \`${npmFor(from)}\` FIRST to realign the cache, then \`tlh update\`.`,
        `To stay on the legacy adapter, set "tlh": { "mcpAdapter": { "stayOnLegacy": true } } in ${config.settingsPath}.`,
      ].join("\n"),
    );
  }
  throw new Error(
    [
      `MCP adapter v5 cutover failed: ${problem}.`,
      `${config.settingsPath} was NOT restored automatically (it changed since TLH wrote it, or could not be verified); settings backup kept at ${backupPath}.`,
      observed,
      ...unrestoredRecovery(),
    ].join("\n"),
  );
}
