#!/usr/bin/env node
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  ANTHROPIC_AUTH_EXTENSION_ID,
  RETIRED_TLH_DEFAULT_PACKAGE_SOURCES,
  defaultExtensionPackageFilterDisables,
  disabledDefaultExtensionIds as disabledIdsFromSettings,
  managedDefaultExtensionPackageIdentities,
  packageIdentity,
  packageSourceOf,
  readDefaultExtensionProvenance,
  readDefaultExtensions,
  setDefaultExtensionProvenance,
  withLegacyRetiredDefaultPackageIdentities,
  type DefaultExtensionEntry,
} from "./lib/default-extensions.mjs";
import type { AdapterFormat } from "./lib/native-mcp-convert.mjs";
import {
  applyProjectConversion,
  formatProjectPlan,
  planProjectConversion,
} from "./lib/native-mcp-project.mjs";
import {
  assertNotInNormalPiConfig,
  assignOptionValue,
  readOptionValue,
  backupPathWithTimestamp,
  invalidJsonMessage,
  defaultTlhSettingsPath,
  expandHomePath,
} from "./lib/tlh-install-utils.mjs";
import {
  commitSettings,
  SettingsConflictError,
  SettingsWriteError,
  settingsSnapshotText,
  snapshotSettings,
} from "./lib/tlh-settings-cas.mjs";

interface CliArgs extends Record<string, unknown> {
  settingsPath?: string;
  defaultExtensionsPath?: string;
  command?: string;
  commandArgs: string[];
  projects: string[];
  apply: boolean;
  adapterFormat?: string;
  help: boolean;
}

type JsonObject = Record<string, unknown>;

type Settings = JsonObject & {
  packages?: unknown[];
  extensions?: unknown[];
  tlh?: JsonObject;
  warnings?: unknown;
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const RETIRED_DEFAULT_PACKAGE_IDENTITIES = new Set(
  RETIRED_TLH_DEFAULT_PACKAGE_SOURCES.map(packageIdentity).filter((value): value is string =>
    Boolean(value),
  ),
);

function usage(): string {
  return `Usage: tlh defaults <command>

Manage The Last Harness default extension bundle in the isolated tlh profile.

Commands:
  list                 Show bundled default extensions and current status
  disable <id>         Disable a non-critical bundled default extension persistently
  enable <id>          Re-enable a bundled default extension persistently
  migrate-mcp          Convert a project's adapter MCP config into native .pi/mcp.json (preview by default)
  sources              Print enabled default package sources (installer internal)
  critical-sources     Print enabled critical default package sources (installer internal)

Options:
  --settings <path>    Settings file to update (default: ~/.the-last-harness/agent/settings.json, or PI_CODING_AGENT_DIR/settings.json)
  --defaults <path>    Default extension manifest (default: config/default-extensions.json next to this script)

migrate-mcp options:
  --project <dir>      Project to convert (required, repeatable). Previews unless --apply is given.
  --apply              Write <dir>/.pi/mcp.json after backing it up. Root .mcp.json and
                       .pi/mcp-adapter.json are never modified.
  --adapter-format <v5|pre-v5>
                       Adapter generation the project used (default: from the native MCP cutover
                       record in settings; if unknown, only a notice is printed).
  -h, --help           Show this help
`;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    settingsPath: undefined,
    defaultExtensionsPath: undefined,
    command: undefined,
    commandArgs: [],
    projects: [],
    apply: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      args.help = true;
      continue;
    }
    if (arg === "--apply") {
      args.apply = true;
      continue;
    }
    if (arg === "--acknowledge-unverified-mcp-configs") {
      throw new Error(
        "--acknowledge-unverified-mcp-configs was removed; `migrate-mcp` is project-only and previews by default: use `tlh defaults migrate-mcp --project DIR [--apply]`.",
      );
    }
    const project = readOptionValue(argv, index, "--project");
    if (project) {
      args.projects.push(project.value);
      index = project.nextIndex;
      continue;
    }
    const formatIndex = assignOptionValue(
      args,
      "adapterFormat",
      argv,
      index,
      "--adapter-format",
    ) as number | undefined;
    if (formatIndex !== undefined) {
      index = formatIndex;
      continue;
    }
    const settingsIndex = assignOptionValue(args, "settingsPath", argv, index, "--settings") as
      | number
      | undefined;
    if (settingsIndex !== undefined) {
      index = settingsIndex;
      continue;
    }
    const defaultsIndex = assignOptionValue(args, "defaultExtensionsPath", argv, index, [
      "--defaults",
      "--default-extensions",
    ]) as number | undefined;
    if (defaultsIndex !== undefined) {
      index = defaultsIndex;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (!args.command) {
      args.command = arg;
    } else {
      args.commandArgs.push(arg);
    }
  }

  return args;
}

function defaultDefaultExtensionsPath(): string {
  return join(resolve(__dirname, ".."), "config", "default-extensions.json");
}

function isPlainObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cloneJsonObject(value: JsonObject): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function validateSettings(settings: unknown): asserts settings is Settings {
  if (!isPlainObject(settings)) {
    throw new Error("Settings must be a JSON object");
  }
  if (settings.packages !== undefined && !Array.isArray(settings.packages)) {
    throw new Error("Settings field 'packages' must be an array if present");
  }
  if (settings.tlh !== undefined && !isPlainObject(settings.tlh)) {
    throw new Error("Settings field 'tlh' must be an object if present");
  }
}

function ensureMutableSettings(settings: Settings): void {
  validateSettings(settings);
  settings.packages ??= [];
  settings.tlh ??= {};
}

function settingsPackages(settings: Settings): unknown[] {
  return settings.packages ?? [];
}

function orderedDisabledIds(
  ids: Set<string>,
  defaultExtensions: readonly DefaultExtensionEntry[],
): string[] {
  const knownIds = new Set(defaultExtensions.map((extension) => extension.id));
  const ordered: string[] = [];
  for (const extension of defaultExtensions) {
    if (ids.has(extension.id)) ordered.push(extension.id);
  }
  const unknown = [...ids].filter((id) => !knownIds.has(id)).sort((a, b) => a.localeCompare(b));
  return [...ordered, ...unknown];
}

function setDisabledIds(
  settings: Settings,
  ids: Set<string>,
  defaultExtensions: readonly DefaultExtensionEntry[],
): void {
  settings.tlh ??= {};
  settings.tlh.disabledDefaultExtensions = orderedDisabledIds(ids, defaultExtensions);
}

function findDefaultExtension(
  defaultExtensions: readonly DefaultExtensionEntry[],
  id: string,
): DefaultExtensionEntry | undefined {
  return defaultExtensions.find(
    (extension) => extension.id === id || extension.aliases.includes(id),
  );
}

function findPackageIndex(settings: Settings, source: unknown): number {
  const identity = packageIdentity(source);
  return settingsPackages(settings).findIndex((entry) => packageIdentity(entry) === identity);
}

function findPackageSource(settings: Settings, source: unknown): string | undefined {
  const index = findPackageIndex(settings, source);
  if (index === -1) return undefined;
  return (
    packageSourceOf(settingsPackages(settings)[index]) ||
    (typeof source === "string" ? source : undefined)
  );
}

function removePackage(settings: Settings, source: unknown): void {
  let index: number;
  while ((index = findPackageIndex(settings, source)) !== -1) {
    settingsPackages(settings).splice(index, 1);
  }
}

function removeDuplicatePackagesAfterIndex(
  settings: Settings,
  identity: string | undefined,
  firstIndex: number,
): void {
  for (let index = settingsPackages(settings).length - 1; index > firstIndex; index -= 1) {
    if (packageIdentity(settingsPackages(settings)[index]) === identity) {
      settingsPackages(settings).splice(index, 1);
    }
  }
}

function replacedPackageSource(
  settings: Settings,
  extension: DefaultExtensionEntry,
): string | undefined {
  for (const oldSource of extension.replaces) {
    const source = findPackageSource(settings, oldSource);
    if (source) return source;
  }
  return undefined;
}

function isDefaultSourceDeferred(settings: Settings, extension: DefaultExtensionEntry): boolean {
  return (
    extension.migrateReplacements !== true &&
    findPackageIndex(settings, extension.source) === -1 &&
    Boolean(replacedPackageSource(settings, extension))
  );
}

function isDefaultDisabled(
  settings: Settings,
  extension: DefaultExtensionEntry,
  defaultExtensions: readonly DefaultExtensionEntry[],
): boolean {
  if (disabledIdsFromSettings(settings, defaultExtensions).has(extension.id)) return true;
  return defaultExtensionPackageFilterDisables(settings, extension);
}

function disablePackage(settings: Settings, extension: DefaultExtensionEntry): void {
  for (const source of [extension.source, ...extension.replaces]) {
    removePackage(settings, source);
  }
}

function enablePackage(settings: Settings, extension: DefaultExtensionEntry): void {
  const packages = settingsPackages(settings);
  const canonicalIdentity = packageIdentity(extension.source);
  const replacementIdentities = new Set(
    extension.replaces
      .map(packageIdentity)
      .filter((identity): identity is string =>
        Boolean(identity && identity !== canonicalIdentity),
      ),
  );
  const identities = new Set(
    [canonicalIdentity, ...replacementIdentities].filter((identity): identity is string =>
      Boolean(identity),
    ),
  );

  // Any configured canonical identity owns its source pin, whether it is a
  // string or an object. Only replacement objects move to the bundled source;
  // canonical objects retain their metadata while losing the enable filter.
  const canonicalEntry = packages.find(
    (entry: unknown) => packageIdentity(entry) === canonicalIdentity,
  );
  const replacementObjectEntry = packages.find((entry): entry is JsonObject => {
    const identity = packageIdentity(entry);
    return isPlainObject(entry) && identity !== undefined && replacementIdentities.has(identity);
  });
  const retainedEntry = canonicalEntry ?? replacementObjectEntry;

  if (retainedEntry !== undefined) {
    const retainedCanonical = packageIdentity(retainedEntry) === canonicalIdentity;
    let nextEntry: unknown = retainedEntry;
    if (isPlainObject(retainedEntry)) {
      const next: JsonObject = {
        ...cloneJsonObject(retainedEntry),
        ...(retainedCanonical ? {} : { source: extension.source }),
      };
      delete next.extensions;
      nextEntry = next;
    }

    const nextPackages: unknown[] = [];
    let keptEntry = false;
    for (const entry of packages) {
      const identity = packageIdentity(entry);
      if (entry === retainedEntry && !keptEntry) {
        nextPackages.push(nextEntry);
        keptEntry = true;
        continue;
      }
      if (identity !== undefined && identities.has(identity)) continue;
      nextPackages.push(entry);
    }
    packages.splice(0, packages.length, ...nextPackages);
    return;
  }

  for (const oldSource of extension.replaces) {
    removePackage(settings, oldSource);
  }

  const identity = packageIdentity(extension.source);
  const index = findPackageIndex(settings, extension.source);
  if (index === -1) {
    packages.push(extension.source);
    return;
  }

  removeDuplicatePackagesAfterIndex(settings, identity, index);
  const current = packages[index];
  if (!isPlainObject(current)) {
    return;
  }

  const next: JsonObject = {
    ...cloneJsonObject(current),
    source: packageSourceOf(current) || extension.source,
  };
  delete next.extensions;
  if (Object.keys(next).length === 1 && typeof next.source === "string") {
    packages[index] = next.source;
  } else {
    packages[index] = next;
  }
}

function defaultStatus(
  settings: Settings,
  extension: DefaultExtensionEntry,
  defaultExtensions: readonly DefaultExtensionEntry[],
): { enabled: boolean; reason: string } {
  const markerDisabled = disabledIdsFromSettings(settings, defaultExtensions).has(extension.id);
  const packageIndex = findPackageIndex(settings, extension.source);
  const entry = packageIndex === -1 ? undefined : settingsPackages(settings)[packageIndex];
  const configuredSource = entry ? packageSourceOf(entry) : undefined;
  if (markerDisabled) return { enabled: false, reason: "disabled" };
  if (defaultExtensionPackageFilterDisables(settings, extension))
    return { enabled: false, reason: "disabled by package filter" };
  if (entry && configuredSource && configuredSource !== extension.source) {
    return { enabled: true, reason: `enabled with configured package (${configuredSource})` };
  }
  if (entry) return { enabled: true, reason: "enabled" };
  const replacementSource = replacedPackageSource(settings, extension);
  if (replacementSource) {
    const action =
      extension.migrateReplacements === true
        ? "installer will switch it to the bundled TLH source"
        : "installer --force will switch it";
    return {
      enabled: true,
      reason: `enabled with replaced package (${replacementSource}); ${action}`,
    };
  }
  return { enabled: true, reason: "enabled by default; package will be added by installer" };
}

function assertKnownExtension(
  defaultExtensions: readonly DefaultExtensionEntry[],
  id: string,
): DefaultExtensionEntry {
  const extension = findDefaultExtension(defaultExtensions, id);
  if (!extension) {
    const available = defaultExtensions.map((item) => item.id).join(", ");
    throw new Error(`Unknown default extension '${id}'. Available: ${available}`);
  }
  return extension;
}

function backupPathFor(settingsPath: string): string {
  return backupPathWithTimestamp(settingsPath, { marker: "tlh-defaults" });
}

function assertNotNormalPiSettings(settingsPath: string): void {
  assertNotInNormalPiConfig(
    settingsPath,
    `Refusing to modify normal Pi config from The Last Harness defaults command: ${settingsPath}`,
  );
}

function scrubRetiredTlhSettings(settings: Settings): boolean {
  let changed = false;
  if (isPlainObject(settings.subagents) && isPlainObject(settings.subagents.agentOverrides)) {
    for (const value of Object.values(settings.subagents.agentOverrides)) {
      if (!isPlainObject(value) || !Object.hasOwn(value, "toolBudget")) continue;
      delete value.toolBudget;
      changed = true;
    }
  }
  return changed;
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function assertRegularSettingsOrAbsent(settingsPath: string): boolean {
  let status;
  try {
    status = lstatSync(settingsPath);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw new Error(`Could not read settings file ${settingsPath}`);
  }
  if (status.isSymbolicLink()) {
    throw new Error(`symlinked TLH defaults settings source: ${settingsPath}`);
  }
  if (!status.isFile()) {
    throw new Error(`Could not read settings file ${settingsPath}`);
  }
  return true;
}

function parseSettingsText(settingsPath: string, text: string | undefined): Settings {
  let value: unknown = {};
  if (text !== undefined && text.trim()) {
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new Error(invalidJsonMessage(settingsPath, text, error));
    }
  }
  validateSettings(value);
  return value;
}

/** Advisory unlocked read for non-mutating commands: no lock dir, one read. */
function loadSettingsAdvisory(settingsPath: string): Settings {
  if (!assertRegularSettingsOrAbsent(settingsPath))
    return parseSettingsText(settingsPath, undefined);
  return parseSettingsText(settingsPath, readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, ""));
}

const MAX_CONFLICT_RETRIES = 2;

interface MutationPlan {
  /** Whether the settings content changed. */
  changed: boolean;
  /** Lines for stderr, emitted only for the plan that wins. */
  errLines: string[];
  /** Builds stdout lines once the outcome (backup path) is known. */
  stdoutLines: (backupPath: string | undefined) => string[];
}

function planMutation(
  args: CliArgs,
  settings: Settings,
  settingsPath: string,
  defaultExtensions: readonly DefaultExtensionEntry[],
): MutationPlan {
  ensureMutableSettings(settings);
  const before = JSON.stringify(settings);
  scrubRetiredTlhSettings(settings);
  const id = args.commandArgs[0];
  const errLines: string[] = [];

  if (args.command === "disable") {
    if (!id || args.commandArgs.length !== 1) throw new Error("Usage: tlh defaults disable <id>");
    const warningChanged = commandDisable(settings, defaultExtensions, id);
    syncDefaultExtensionProvenance(settings, defaultExtensions);
    const changed = before !== JSON.stringify(settings);
    return {
      changed,
      errLines,
      stdoutLines: (backupPath) => [
        `${id} is disabled for the tlh profile.`,
        ...(warningChanged
          ? ["Restored upstream warnings.anthropicExtraUsage default (warning will reappear)."]
          : []),
        ...(backupPath ? [`Backed up previous settings to: ${backupPath}`] : []),
        ...(!changed ? ["No settings changes were needed."] : []),
      ],
    };
  }

  if (!id || args.commandArgs.length !== 1) throw new Error("Usage: tlh defaults enable <id>");
  const warningChanged = commandEnable(settings, defaultExtensions, id);
  syncDefaultExtensionProvenance(settings, defaultExtensions);
  const changed = before !== JSON.stringify(settings);
  return {
    changed,
    errLines,
    stdoutLines: (backupPath) => [
      `${id} is enabled for the tlh profile.`,
      ...(warningChanged ? ["Suppressed warnings.anthropicExtraUsage (tlh default)."] : []),
      ...(backupPath ? [`Backed up previous settings to: ${backupPath}`] : []),
      ...(!changed ? ["No settings changes were needed."] : []),
    ],
  };
}

function emitPlan(plan: MutationPlan, backupPath: string | undefined): void {
  for (const line of plan.errLines) console.error(line);
  for (const line of plan.stdoutLines(backupPath)) console.log(line);
}

function runMutation(
  args: CliArgs,
  settingsPath: string,
  defaultExtensions: readonly DefaultExtensionEntry[],
): void {
  for (let attempt = 0; ; attempt++) {
    assertRegularSettingsOrAbsent(settingsPath);
    const snapshot = snapshotSettings(settingsPath);
    const text = settingsSnapshotText(snapshot);
    const settings = parseSettingsText(settingsPath, text);
    const plan = planMutation(args, settings, settingsPath, defaultExtensions);
    if (!plan.changed) {
      emitPlan(plan, undefined);
      return;
    }
    const formatted = `${JSON.stringify(settings, null, 2)}\n`;
    if (formatted === (text ?? "") && snapshot.state === "present") {
      emitPlan(plan, undefined);
      return;
    }
    let backupPath: string | undefined;
    try {
      backupPath = commitSettings(settingsPath, snapshot, formatted, {
        backup: snapshot.state === "present" ? backupPathFor(settingsPath) : false,
        label: "TLH defaults settings",
      }).backupPath;
    } catch (error) {
      if (error instanceof SettingsConflictError) {
        if (attempt < MAX_CONFLICT_RETRIES) continue;
        throw new Error(
          `settings changed concurrently while updating ${settingsPath} (gave up after ${
            MAX_CONFLICT_RETRIES + 1
          } attempts); nothing was written. Close running tlh sessions or retry.`,
          { cause: error },
        );
      }
      if (error instanceof SettingsWriteError && error.backupPath) {
        console.error(`Backup of previous settings: ${error.backupPath}`);
      }
      throw error;
    }
    emitPlan(plan, backupPath);
    return;
  }
}

function commandList(
  settings: Settings,
  defaultExtensions: readonly DefaultExtensionEntry[],
): void {
  console.log("The Last Harness default extensions:");
  for (const extension of defaultExtensions) {
    const status = defaultStatus(settings, extension, defaultExtensions);
    const marker = status.enabled ? "enabled " : "disabled";
    const description = extension.description ? ` — ${extension.description}` : "";
    console.log(`  ${marker}  ${extension.id} (${extension.source})${description}`);
    if (status.reason !== marker.trim()) {
      console.log(`            ${status.reason}`);
    }
  }
  console.log("");
  console.log(
    "Use 'tlh defaults disable <id>' for non-critical defaults, or 'tlh defaults enable <id>'.",
  );
}

function commandSources(
  settings: Settings,
  defaultExtensions: readonly DefaultExtensionEntry[],
  { criticalOnly = false }: { criticalOnly?: boolean } = {},
): void {
  for (const extension of defaultExtensions) {
    if (criticalOnly && extension.critical !== true) continue;
    if (extension.critical === true) {
      if (!isDefaultSourceDeferred(settings, extension)) console.log(extension.source);
      continue;
    }
    if (
      !isDefaultDisabled(settings, extension, defaultExtensions) &&
      !isDefaultSourceDeferred(settings, extension)
    ) {
      console.log(extension.source);
    }
  }
}

function applyAnthropicWarningOnDisable(settings: Settings): boolean {
  const warnings = settings.warnings;
  if (!isPlainObject(warnings)) return false;
  if (warnings.anthropicExtraUsage !== false) return false;
  delete warnings.anthropicExtraUsage;
  if (Object.keys(warnings).length === 0) {
    delete settings.warnings;
  }
  return true;
}

function applyAnthropicWarningOnEnable(settings: Settings): boolean {
  const warnings = settings.warnings;
  if (warnings !== undefined && !isPlainObject(warnings)) return false;
  if (warnings?.anthropicExtraUsage !== undefined) return false;
  const mutableWarnings = warnings ?? {};
  settings.warnings = mutableWarnings;
  mutableWarnings.anthropicExtraUsage = false;
  return true;
}

function commandDisable(
  settings: Settings,
  defaultExtensions: readonly DefaultExtensionEntry[],
  id: string,
): boolean {
  const extension = assertKnownExtension(defaultExtensions, id);
  if (extension.critical === true) {
    throw new Error(`Critical default extension '${extension.id}' cannot be disabled.`);
  }
  const disabledIds = disabledIdsFromSettings(settings, defaultExtensions);
  disabledIds.add(extension.id);
  setDisabledIds(settings, disabledIds, defaultExtensions);
  disablePackage(settings, extension);
  if (extension.id === ANTHROPIC_AUTH_EXTENSION_ID) {
    return applyAnthropicWarningOnDisable(settings);
  }
  return false;
}

function commandEnable(
  settings: Settings,
  defaultExtensions: readonly DefaultExtensionEntry[],
  id: string,
): boolean {
  const extension = assertKnownExtension(defaultExtensions, id);
  const disabledIds = disabledIdsFromSettings(settings, defaultExtensions);
  disabledIds.delete(extension.id);
  setDisabledIds(settings, disabledIds, defaultExtensions);
  enablePackage(settings, extension);
  if (extension.id === ANTHROPIC_AUTH_EXTENSION_ID) {
    return applyAnthropicWarningOnEnable(settings);
  }
  return false;
}

function syncDefaultExtensionProvenance(
  settings: Settings,
  defaultExtensions: readonly DefaultExtensionEntry[],
): void {
  const disabledIds = disabledIdsFromSettings(settings, defaultExtensions);
  const previousManagedIdentities =
    readDefaultExtensionProvenance(settings).managedPackageIdentities;
  const managedPackageIdentities = managedDefaultExtensionPackageIdentities(
    settings,
    defaultExtensions,
    disabledIds,
  );
  const nextManagedPackageIdentities = withLegacyRetiredDefaultPackageIdentities(
    settings,
    managedPackageIdentities,
  );
  for (const identity of previousManagedIdentities) {
    if (RETIRED_DEFAULT_PACKAGE_IDENTITIES.has(identity)) {
      nextManagedPackageIdentities.add(identity);
    }
  }
  setDefaultExtensionProvenance(settings, nextManagedPackageIdentities);
}

function recordedAdapterFormat(settings: Settings): AdapterFormat {
  const record = isPlainObject(settings.tlh) ? settings.tlh.nativeMcpCutover : undefined;
  const format = isPlainObject(record) ? record.adapterFormat : undefined;
  return format === "v5" || format === "pre-v5" ? format : "unknown"; // "none" and unrecorded: unknown
}

function recordedNoAdapter(settings: Settings): boolean {
  const record = isPlainObject(settings.tlh) ? settings.tlh.nativeMcpCutover : undefined;
  return isPlainObject(record) && record.adapterFormat === "none";
}

function commandMigrateMcp(args: CliArgs, settingsPath: string, settings: Settings): void {
  if (args.projects.length === 0) {
    throw new Error(
      "migrate-mcp requires --project DIR (global MCP config is converted by install/update): tlh defaults migrate-mcp --project DIR [--apply]",
    );
  }
  let adapterFormat = recordedAdapterFormat(settings);
  if (args.adapterFormat !== undefined) {
    if (args.adapterFormat !== "v5" && args.adapterFormat !== "pre-v5") {
      throw new Error(`--adapter-format must be v5 or pre-v5 (got: ${args.adapterFormat})`);
    }
    adapterFormat = args.adapterFormat;
  }
  const agentDir = dirname(settingsPath);
  // Plan every project first so a refusal aborts before anything is written.
  const plans = args.projects.map((projectDir) =>
    planProjectConversion({ projectDir, adapterFormat, homeDir: homedir(), agentDir }),
  );
  for (const plan of plans) {
    for (const line of formatProjectPlan(plan, {
      apply: args.apply,
      noAdapterAtCutover: recordedNoAdapter(settings),
    }))
      console.log(line);
  }
  if (!args.apply) {
    if (plans.some((plan) => plan.status === "convert")) {
      console.log("Preview only; re-run with --apply to write.");
    }
    return;
  }
  for (const plan of plans) applyProjectConversion(plan);
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));

  if (args.help || !args.command) {
    console.log(usage());
    return;
  }

  const settingsPath = resolve(
    expandHomePath(args.settingsPath || defaultTlhSettingsPath()) || defaultTlhSettingsPath(),
  );
  const defaultExtensionsPath = resolve(
    expandHomePath(args.defaultExtensionsPath || defaultDefaultExtensionsPath()) ||
      defaultDefaultExtensionsPath(),
  );
  if (
    args.command !== "migrate-mcp" &&
    (args.projects.length > 0 || args.apply || args.adapterFormat)
  ) {
    throw new Error("--project, --apply, and --adapter-format are only valid for migrate-mcp");
  }
  const mutatesSettings = args.command === "disable" || args.command === "enable";
  if (mutatesSettings) assertNotNormalPiSettings(settingsPath);
  const defaultExtensions = readDefaultExtensions(defaultExtensionsPath);
  if (mutatesSettings) {
    runMutation(args, settingsPath, defaultExtensions);
    return;
  }
  const settings = loadSettingsAdvisory(settingsPath);

  if (args.command === "migrate-mcp") {
    commandMigrateMcp(args, settingsPath, settings);
    return;
  }
  if (args.command === "list") {
    commandList(settings, defaultExtensions);
    return;
  }
  if (args.command === "sources" || args.command === "critical-sources") {
    commandSources(settings, defaultExtensions, {
      criticalOnly: args.command === "critical-sources",
    });
    return;
  }

  throw new Error(`Unknown command: ${args.command}`);
}

try {
  main();
} catch (error) {
  console.error(`tlh defaults: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
