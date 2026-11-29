#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

import {
  ANTHROPIC_AUTH_EXTENSION_ID,
  criticalDefaultExtensionOptOutIds,
  defaultExtensionPackageFilterDisables,
  defaultExtensionPackageIdentities,
  disabledDefaultExtensionIds,
  FORCE_REMOVED_RETIRED_DEFAULT_EXTENSION_SOURCES,
  managedDefaultExtensionPackageIdentities,
  MCPORTER_EXTENSION_ID,
  packageIdentity,
  packageSourceOf,
  readDefaultExtensionProvenance,
  readDefaultExtensions,
  RETIRED_TLH_DEFAULT_PACKAGE_SOURCES,
  setDefaultExtensionProvenance,
  withLegacyRetiredDefaultPackageIdentities,
} from "./lib/default-extensions.mjs";
import type { DefaultExtensionEntry } from "./lib/default-extensions.mjs";
import {
  cloneMcpAdapterEntries,
  evaluateMcpAdapterCutover,
  mcpAdapterCutoverNotice,
  mcpAdapterLegacyFloorSource,
  mcpAdapterManagedIdentityPreservation,
  mcpAdapterMigrationFrozen,
  mcpAdapterPackageIdentities,
  sameMcpAdapterEntries,
  type McpAdapterCutoverDecision,
} from "./lib/mcp-adapter-cutover.mjs";
import {
  isLocalPackageSource,
  packageSourceInstallDir,
  packageSourcePiSource,
} from "./lib/tlh-install-package-source.mjs";
import {
  assertNotInNormalPiConfig,
  assignOptionValue,
  backupPathWithTimestamp,
  invalidJsonMessage,
  defaultTlhSettingsPath,
  expandHomePath,
  readJsonFile,
} from "./lib/tlh-install-utils.mjs";
import {
  commitSettings,
  SettingsConflictError,
  settingsSnapshotText,
  SettingsWriteError,
  snapshotSettings,
  type SettingsCommitResult,
  type SettingsSnapshot,
} from "./lib/tlh-settings-cas.mjs";

interface CliArgs extends Record<string, unknown> {
  defaultsPath?: string;
  settingsPath?: string;
  packageSource?: string;
  defaultExtensionsPath?: string;
  dryRun: boolean;
  force: boolean;
  quiet: boolean;
  help: boolean;
}

type JsonObject = Record<string, unknown>;

interface MergeOptions {
  force: boolean;
  path: string[];
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEFAULT_PACKAGE_SOURCE = "git:github.com/diegopetrucci/the-last-harness";
const TLH_CHANGELOG_SENTINEL = "9999.0.0";
const HARNESS_PACKAGE_IDENTITY = packageIdentity(DEFAULT_PACKAGE_SOURCE);
const BUILTIN_MCP_EXCLUSION = "-builtin:mcp";

function usage(): string {
  return `Usage: node scripts/merge-settings.mjs [defaults.json] [options]

Merge installer defaults into The Last Harness isolated Pi settings without clobbering user values.

Options:
  --settings <path>        Settings file to update (default: ~/.the-last-harness/agent/settings.json, or PI_CODING_AGENT_DIR/settings.json)
  --package-source <src>   Package source to ensure in settings.packages
  --default-extensions <p> Default extension manifest to enable unless opted out
  --dry-run                Print intended changes without writing
  --force                  Overwrite scalar values from defaults
  --quiet                  Only print errors
  -h, --help               Show this help
`;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    defaultsPath: undefined,
    settingsPath: undefined,
    packageSource: undefined,
    defaultExtensionsPath: undefined,
    dryRun: false,
    force: false,
    quiet: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      args.dryRun = true;
      continue;
    }
    if (arg === "--force") {
      args.force = true;
      continue;
    }
    if (arg === "--quiet") {
      args.quiet = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      args.help = true;
      continue;
    }
    const settingsIndex = assignOptionValue(args, "settingsPath", argv, index, "--settings");
    if (settingsIndex !== undefined) {
      index = settingsIndex;
      continue;
    }
    const packageSourceIndex = assignOptionValue(
      args,
      "packageSource",
      argv,
      index,
      "--package-source",
    );
    if (packageSourceIndex !== undefined) {
      index = packageSourceIndex;
      continue;
    }
    const defaultExtensionsIndex = assignOptionValue(
      args,
      "defaultExtensionsPath",
      argv,
      index,
      "--default-extensions",
    );
    if (defaultExtensionsIndex !== undefined) {
      index = defaultExtensionsIndex;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (args.defaultsPath) {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
    args.defaultsPath = arg;
  }

  return args;
}

function defaultDefaultsPath(): string {
  return join(resolve(__dirname, ".."), "config", "settings.defaults.json");
}

function defaultDefaultExtensionsPath(): string {
  return join(resolve(__dirname, ".."), "config", "default-extensions.json");
}

function isPlainObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function packageIdentityExists(
  packages: readonly unknown[],
  identity: string | undefined,
): boolean {
  return Boolean(identity) && packages.some((entry) => packageIdentity(entry) === identity);
}

function isPinnedNpmSource(source: unknown): boolean {
  return (
    typeof source === "string" &&
    source.trim().startsWith("npm:") &&
    packageIdentity(source) !== source.trim()
  );
}

function isUnpinnedNpmSource(source: unknown): boolean {
  return (
    typeof source === "string" &&
    source.trim().startsWith("npm:") &&
    packageIdentity(source) === source.trim()
  );
}

function shouldMigrateManagedDefaultExtensionSource(
  currentSource: unknown,
  extension: DefaultExtensionEntry,
  {
    force,
    managedPackageIdentities = new Set<string>(),
  }: { force: boolean; managedPackageIdentities?: Set<string> },
): boolean {
  if (force || extension.critical === true) return true;
  const identity = packageIdentity(extension.source);
  if (!identity || packageIdentity(currentSource) !== identity) return false;
  if (!isPinnedNpmSource(extension.source)) return false;
  if (isUnpinnedNpmSource(currentSource)) return true;
  return managedPackageIdentities.has(identity);
}

function shouldMigrateDefaultExtensionReplacements(
  extension: DefaultExtensionEntry,
  { force }: { force: boolean },
): boolean {
  return force || extension.migrateReplacements === true;
}

function shouldEnsureDefaultExtensionSource(
  existingPackages: readonly unknown[],
  extension: DefaultExtensionEntry,
  { force }: { force: boolean },
): boolean {
  if (shouldMigrateDefaultExtensionReplacements(extension, { force })) return true;
  if (packageIdentityExists(existingPackages, packageIdentity(extension.source))) return true;
  return !extension.replaces.some((oldSource) =>
    packageIdentityExists(existingPackages, packageIdentity(oldSource)),
  );
}

function objectPackageIdentities(packages: readonly unknown[]): Set<string> {
  return new Set(
    packages
      .filter((entry) => isPlainObject(entry))
      .map(packageIdentity)
      .filter((identity): identity is string => Boolean(identity)),
  );
}

function isUnpersistedPackageFilter(
  settings: unknown,
  extension: DefaultExtensionEntry,
  disabledIds: ReadonlySet<string>,
): boolean {
  return (
    !disabledIds.has(extension.id) && defaultExtensionPackageFilterDisables(settings, extension)
  );
}

function hasCanonicalEntryWithReplacementObject(
  settings: JsonObject,
  extension: DefaultExtensionEntry,
): boolean {
  if (!Array.isArray(settings.packages)) return false;
  const canonicalIdentity = packageIdentity(extension.source);
  if (!canonicalIdentity) return false;
  const replacementIdentities = new Set(
    extension.replaces
      .map(packageIdentity)
      .filter((identity): identity is string =>
        Boolean(identity && identity !== canonicalIdentity),
      ),
  );
  if (replacementIdentities.size === 0) return false;
  return (
    settings.packages.some((entry) => packageIdentity(entry) === canonicalIdentity) &&
    settings.packages.some((entry) => {
      const identity = packageIdentity(entry);
      return isPlainObject(entry) && identity !== undefined && replacementIdentities.has(identity);
    })
  );
}

function prepareDefaults(
  defaults: JsonObject,
  packageSource: string | undefined,
  defaultExtensions: readonly DefaultExtensionEntry[],
  disabledIds: Set<string>,
  existingSettings: unknown,
  { force, mcpCutover }: { force: boolean; mcpCutover?: McpAdapterCutoverDecision },
): JsonObject {
  const next = clone(defaults);
  next.lastChangelogVersion = TLH_CHANGELOG_SENTINEL;

  // Strip the builtin:mcp exclusion from the defaults clone when mcporter is
  // disabled, so the merge engine does not add it when the adapter is not
  // active. Removing it from the persisted settings is handled separately by
  // applyBuiltinMcpExclusionSync. A missing manifest entry also means there is
  // no adapter to coordinate with, so do not introduce the exclusion.
  const mcporterEntry = defaultExtensions.find((e) => e.id === MCPORTER_EXTENSION_ID);
  if (
    !mcporterEntry ||
    disabledIds.has(MCPORTER_EXTENSION_ID) ||
    defaultExtensionPackageFilterDisables(existingSettings, mcporterEntry)
  ) {
    if (Array.isArray(next.extensions)) {
      const filtered = (next.extensions as unknown[]).filter(
        (e: unknown) => e !== BUILTIN_MCP_EXCLUSION,
      );
      if (filtered.length === 0) {
        delete next.extensions;
      } else {
        next.extensions = filtered;
      }
    }
  }

  // Strip the anthropic-auth warning suppression from the defaults clone when
  // that extension is disabled, so the merge engine cannot re-introduce
  // warnings.anthropicExtraUsage into an opted-out user's settings on update.
  if (disabledIds.has(ANTHROPIC_AUTH_EXTENSION_ID)) {
    const warnings = isPlainObject(next.warnings) ? next.warnings : undefined;
    if (warnings?.anthropicExtraUsage !== undefined) {
      delete warnings.anthropicExtraUsage;
      if (Object.keys(warnings).length === 0) {
        delete next.warnings;
      }
    }
  }

  const ensuredSource = packageSource || DEFAULT_PACKAGE_SOURCE;
  const existingPackages =
    isPlainObject(existingSettings) && Array.isArray(existingSettings.packages)
      ? existingSettings.packages
      : [];
  const objectIdentities = objectPackageIdentities(existingPackages);
  const ensuredPackages = [
    ensuredSource,
    ...defaultExtensions
      .filter((extension) => !disabledIds.has(extension.id))
      .filter((extension) => !mcpAdapterMigrationFrozen(extension, mcpCutover))
      .filter((extension) => !isUnpersistedPackageFilter(existingSettings, extension, disabledIds))
      .filter(
        (extension) =>
          !defaultExtensionPackageIdentities(extension).some((identity) =>
            objectIdentities.has(identity),
          ),
      )
      .filter((extension) =>
        shouldEnsureDefaultExtensionSource(existingPackages, extension, { force }),
      )
      .map((extension) => extension.source),
  ];
  const ensuredIdentities = new Set(
    ensuredPackages.map(packageIdentity).filter((value): value is string => Boolean(value)),
  );
  // When the ensured source is non-canonical (local path, file: URL, etc.), add the
  // canonical TLH identity to the exclusion set so the defaults' canonical entry is
  // not carried through into packages. Without this, two TLH entries reach the
  // profile and Pi clones both, failing at launch with a tool-registration conflict.
  // Revert: remove the block below to restore the prior inclusive behaviour.
  if (HARNESS_PACKAGE_IDENTITY && packageIdentity(ensuredSource) !== HARNESS_PACKAGE_IDENTITY) {
    ensuredIdentities.add(HARNESS_PACKAGE_IDENTITY);
  }
  const disabledIdentities = new Set(
    defaultExtensions
      .filter((extension) => disabledIds.has(extension.id))
      .flatMap(defaultExtensionPackageIdentities),
  );
  const preservedPackageFilterIdentities = new Set(
    defaultExtensions
      .filter((extension) => isUnpersistedPackageFilter(existingSettings, extension, disabledIds))
      .flatMap(defaultExtensionPackageIdentities),
  );
  const packages = Array.isArray(next.packages) ? next.packages : [];
  next.packages = [
    ...ensuredPackages,
    ...packages.filter((entry) => {
      const identity = packageIdentity(entry);
      return (
        !ensuredIdentities.has(identity || "") &&
        !disabledIdentities.has(identity || "") &&
        !preservedPackageFilterIdentities.has(identity || "")
      );
    }),
  ];
  return next;
}

function removePackageByIdentity(
  settings: JsonObject,
  identity: string | undefined,
): string | undefined {
  if (!identity || !Array.isArray(settings.packages)) return undefined;
  const index = settings.packages.findIndex(
    (entry: unknown) => packageIdentity(entry) === identity,
  );
  if (index === -1) return undefined;
  const [removed] = settings.packages.splice(index, 1);
  return packageSourceOf(removed) || identity;
}

function removeDuplicatePackagesByIdentity(
  settings: JsonObject,
  identity: string | undefined,
): string[] {
  if (!identity || !Array.isArray(settings.packages)) return [];
  const removedSources: string[] = [];
  let seen = false;
  for (let index = 0; index < settings.packages.length;) {
    if (packageIdentity(settings.packages[index]) !== identity) {
      index += 1;
      continue;
    }
    if (!seen) {
      seen = true;
      index += 1;
      continue;
    }
    const [removed] = settings.packages.splice(index, 1);
    removedSources.push(packageSourceOf(removed) || identity);
  }
  return removedSources;
}

function applyHarnessPackageDedupes(
  settings: JsonObject,
  ensuredSource: string,
  changes: string[],
): void {
  if (!Array.isArray(settings.packages)) return;
  for (const removedSource of removeDuplicatePackagesByIdentity(
    settings,
    HARNESS_PACKAGE_IDENTITY,
  )) {
    changes.push(
      `remove duplicate harness package: ${removedSource} (same identity as ${ensuredSource})`,
    );
  }
}

function isTlhPackageManifest(path: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    return isPlainObject(parsed) && parsed.name === "the-last-harness";
  } catch {
    return false;
  }
}

function isConfirmedLocalTlhPackage(source: string, profileDir: string, homeDir: string): boolean {
  const trimmedSource = source.trim();
  if (!trimmedSource || !isLocalPackageSource(trimmedSource)) return false;

  // packageSourcePiSource returns the original value for unsupported file: forms;
  // do not reinterpret those values as profile-relative directory names.
  if (
    /^file:/i.test(trimmedSource) &&
    packageSourcePiSource(trimmedSource, { agentDir: profileDir, homeDir }) === trimmedSource
  ) {
    return false;
  }

  const packageDir = packageSourceInstallDir(trimmedSource, { agentDir: profileDir, homeDir });
  return Boolean(packageDir) && isTlhPackageManifest(join(packageDir, "package.json"));
}

function existingTlhPackageSource(
  settings: unknown,
  profileDir: string,
  homeDir: string,
): string | undefined {
  if (!isPlainObject(settings) || !Array.isArray(settings.packages)) return undefined;

  let canonicalSource: string | undefined;
  for (const entry of settings.packages) {
    const source = packageSourceOf(entry);
    if (!source) continue;
    if (isConfirmedLocalTlhPackage(source, profileDir, homeDir)) return source;
    if (canonicalSource === undefined && packageIdentity(entry) === HARNESS_PACKAGE_IDENTITY) {
      canonicalSource = source;
    }
  }
  return canonicalSource;
}

function applyCanonicalHarnessCleanup(
  settings: JsonObject,
  ensuredSource: string,
  profileDir: string,
  homeDir: string,
  changes: string[],
): void {
  if (packageIdentity(ensuredSource) !== HARNESS_PACKAGE_IDENTITY) return;
  if (!Array.isArray(settings.packages)) return;

  settings.packages = settings.packages.filter((entry: unknown) => {
    const source = packageSourceOf(entry);
    if (source === undefined || !isConfirmedLocalTlhPackage(source, profileDir, homeDir)) {
      return true;
    }
    changes.push(`remove local TLH package superseded by canonical source: ${source}`);
    return false;
  });
}

function applyNonCanonicalHarnessCleanup(
  settings: JsonObject,
  ensuredSource: string,
  changes: string[],
): void {
  // When re-installing or updating from a non-canonical source (local path,
  // file: URL, etc.) over a profile that already contains the canonical TLH
  // package entry, remove that canonical entry. Without this, mergePackages
  // carries the canonical entry forward from existing settings alongside the
  // non-canonical ensured source, producing the same dual-registration and
  // tool-conflict launch failure.
  // Revert: remove this function and its call in main() to restore prior behaviour.
  if (packageIdentity(ensuredSource) === HARNESS_PACKAGE_IDENTITY) return;
  if (!Array.isArray(settings.packages)) return;
  let removedSource: string | undefined;
  while ((removedSource = removePackageByIdentity(settings, HARNESS_PACKAGE_IDENTITY))) {
    changes.push(`remove canonical TLH package superseded by local source: ${removedSource}`);
  }
}

function applyReplacedDefaultExtensions(
  settings: JsonObject,
  defaultExtensions: readonly DefaultExtensionEntry[],
  disabledIds: Set<string>,
  changes: string[],
  { force, mcpCutover }: { force: boolean; mcpCutover?: McpAdapterCutoverDecision },
): void {
  const initialPackages = settings.packages;
  if (!Array.isArray(initialPackages)) return;
  let packages: unknown[] = initialPackages;

  for (const extension of defaultExtensions) {
    if (mcpAdapterMigrationFrozen(extension, mcpCutover)) continue;
    if (!shouldMigrateDefaultExtensionReplacements(extension, { force })) continue;
    if (disabledIds.has(extension.id)) continue;

    const newIdentity = packageIdentity(extension.source);
    const oldIdentities = new Set(
      extension.replaces
        .map(packageIdentity)
        .filter((identity): identity is string => Boolean(identity && identity !== newIdentity)),
    );
    if (!newIdentity || oldIdentities.size === 0) continue;
    if (!packages.some((entry: unknown) => oldIdentities.has(packageIdentity(entry) || ""))) {
      continue;
    }

    // Any existing canonical identity is authoritative, including a plain
    // string pin. Only replacement identities may be removed; a canonical
    // object may carry a different pin and user-owned metadata.
    const canonicalEntry = packages.find(
      (entry: unknown) => packageIdentity(entry) === newIdentity,
    );
    const replacementObjectEntry = packages.find((entry: unknown): entry is JsonObject => {
      const identity = packageIdentity(entry);
      return isPlainObject(entry) && identity !== undefined && oldIdentities.has(identity);
    });
    const retainedEntry = canonicalEntry ?? replacementObjectEntry;

    if (retainedEntry === undefined) {
      for (const oldIdentity of oldIdentities) {
        let removedSource: string | undefined;
        while ((removedSource = removePackageByIdentity(settings, oldIdentity))) {
          changes.push(
            `remove replaced default extension package: ${removedSource} -> ${extension.source}`,
          );
        }
      }
      continue;
    }

    const retainedCanonical = packageIdentity(retainedEntry) === newIdentity;
    const objectSource = packageSourceOf(retainedEntry);
    let migratedEntry: unknown = retainedEntry;
    let removesCriticalExtensionFilter = false;
    if (isPlainObject(retainedEntry)) {
      const next: JsonObject = {
        ...clone(retainedEntry),
        ...(retainedCanonical ? {} : { source: extension.source }),
      };
      removesCriticalExtensionFilter =
        extension.critical === true && Object.hasOwn(next, "extensions");
      if (removesCriticalExtensionFilter) delete next.extensions;
      migratedEntry = next;
    }

    const nextPackages: unknown[] = [];
    let keptEntry = false;
    for (const entry of packages) {
      const identity = packageIdentity(entry);
      if (entry === retainedEntry && !keptEntry) {
        nextPackages.push(migratedEntry);
        keptEntry = true;
        if (!retainedCanonical && objectSource !== extension.source) {
          changes.push(
            `update replaced default extension package source: ${objectSource} -> ${extension.source}`,
          );
        }
        if (removesCriticalExtensionFilter) {
          changes.push(`remove critical default extension package filter: ${extension.id}`);
        }
        continue;
      }
      if (identity === newIdentity) {
        changes.push(
          `remove duplicate default extension package: ${packageSourceOf(entry) || identity} (same identity as ${extension.source})`,
        );
        continue;
      }
      if (identity !== undefined && oldIdentities.has(identity)) {
        changes.push(
          `remove replaced default extension package: ${packageSourceOf(entry) || identity} -> ${extension.source}`,
        );
        continue;
      }
      nextPackages.push(entry);
    }
    settings.packages = nextPackages;
    packages = nextPackages;
  }
}

function applyDefaultExtensionPackageDedupes(
  settings: JsonObject,
  defaultExtensions: readonly DefaultExtensionEntry[],
  disabledIds: Set<string>,
  changes: string[],
  {
    force,
    sourceUpdatedIdentities = new Set<string>(),
    mcpCutover,
  }: {
    force: boolean;
    sourceUpdatedIdentities?: Set<string>;
    mcpCutover?: McpAdapterCutoverDecision;
  },
): void {
  if (!Array.isArray(settings.packages)) return;

  for (const extension of defaultExtensions) {
    if (mcpAdapterMigrationFrozen(extension, mcpCutover)) continue;
    const identity = packageIdentity(extension.source);
    if (
      !shouldMigrateDefaultExtensionReplacements(extension, { force }) &&
      !sourceUpdatedIdentities.has(identity || "")
    )
      continue;
    if (disabledIds.has(extension.id)) continue;
    if (isUnpersistedPackageFilter(settings, extension, disabledIds)) continue;
    const removedSources = removeDuplicatePackagesByIdentity(settings, identity);
    for (const removedSource of removedSources) {
      changes.push(
        `remove duplicate default extension package: ${removedSource} (same identity as ${extension.source})`,
      );
    }
  }
}

function applyDefaultExtensionSourceUpdates(
  settings: JsonObject,
  defaultExtensions: readonly DefaultExtensionEntry[],
  disabledIds: Set<string>,
  changes: string[],
  {
    force,
    managedPackageIdentities = new Set<string>(),
    mcpCutover,
  }: {
    force: boolean;
    managedPackageIdentities?: Set<string>;
    mcpCutover?: McpAdapterCutoverDecision;
  },
): Set<string> {
  const updatedIdentities = new Set<string>();
  if (!Array.isArray(settings.packages)) return updatedIdentities;

  for (const extension of defaultExtensions) {
    if (mcpAdapterMigrationFrozen(extension, mcpCutover)) continue;
    if (disabledIds.has(extension.id)) continue;
    if (isUnpersistedPackageFilter(settings, extension, disabledIds)) continue;
    if (extension.critical !== true && hasCanonicalEntryWithReplacementObject(settings, extension))
      continue;
    const identity = packageIdentity(extension.source);
    if (!identity) continue;
    const index = settings.packages.findIndex(
      (entry: unknown) => packageIdentity(entry) === identity,
    );
    if (index === -1) continue;

    const current = settings.packages[index];
    const currentSource = packageSourceOf(current);
    if (!currentSource) continue;
    if (
      !shouldMigrateManagedDefaultExtensionSource(currentSource, extension, {
        force,
        managedPackageIdentities,
      })
    )
      continue;

    const sourceNeedsUpdate = currentSource !== extension.source;
    const removesCriticalExtensionFilter =
      extension.critical === true && isPlainObject(current) && Object.hasOwn(current, "extensions");
    if (!sourceNeedsUpdate && !removesCriticalExtensionFilter) continue;

    if (isPlainObject(current)) {
      const next: JsonObject = { ...clone(current), source: extension.source };
      if (removesCriticalExtensionFilter) delete next.extensions;
      settings.packages[index] =
        Object.keys(next).length === 1 && typeof next.source === "string" ? next.source : next;
    } else {
      settings.packages[index] = extension.source;
    }
    if (sourceNeedsUpdate) {
      changes.push(
        `update default extension package source: ${currentSource} -> ${extension.source}`,
      );
    }
    if (removesCriticalExtensionFilter) {
      changes.push(`remove critical default extension package filter: ${extension.id}`);
    }
    updatedIdentities.add(identity);
  }

  return updatedIdentities;
}

function applyDisabledDefaultExtensions(
  settings: JsonObject,
  defaultExtensions: readonly DefaultExtensionEntry[],
  disabledIds: Set<string>,
  changes: string[],
): void {
  if (disabledIds.size === 0 || !Array.isArray(settings.packages)) return;

  for (const extension of defaultExtensions) {
    if (!disabledIds.has(extension.id)) continue;
    const removedSources: string[] = [];
    for (const identity of defaultExtensionPackageIdentities(extension)) {
      let removedSource: string | undefined;
      while ((removedSource = removePackageByIdentity(settings, identity))) {
        removedSources.push(removedSource);
      }
    }
    if (removedSources.length === 0) continue;

    changes.push(`remove disabled default extension package: ${extension.id}`);
  }
}

function applyRetiredTlhDefaultPackageCleanup(
  settings: JsonObject,
  changes: string[],
  managedPackageIdentities: Set<string>,
): void {
  if (!Array.isArray(settings.packages)) return;

  for (const source of RETIRED_TLH_DEFAULT_PACKAGE_SOURCES) {
    const identity = packageIdentity(source);
    if (!identity || !managedPackageIdentities.has(identity)) continue;
    let removedSource: string | undefined;
    while ((removedSource = removePackageByIdentity(settings, identity))) {
      changes.push(`remove retired TLH default package: ${removedSource}`);
    }
    managedPackageIdentities.delete(identity);
  }
}

function purgeForceRemovedRetiredDefaultExtensionPackages(
  settings: JsonObject,
  changes: string[],
): void {
  if (!Array.isArray(settings.packages)) return;
  for (const source of FORCE_REMOVED_RETIRED_DEFAULT_EXTENSION_SOURCES) {
    const identity = packageIdentity(source);
    if (!identity) continue;
    while (removePackageByIdentity(settings, identity)) {
      changes.push(`force-remove retired default extension package: ${source}`);
    }
  }
}

function pruneVoiceTranscribeDisabledDefaultExtension(
  settings: JsonObject,
  changes: string[],
): void {
  if (!isPlainObject(settings) || !isPlainObject(settings.tlh)) return;
  const values = settings.tlh.disabledDefaultExtensions;
  if (!Array.isArray(values)) return;
  const nextValues = values.filter(
    (value: unknown) =>
      !(typeof value === "string" && ["pi-voice", "pi-transcribe"].includes(value.trim())),
  );
  if (nextValues.length === values.length) return;
  settings.tlh.disabledDefaultExtensions = nextValues;
  changes.push("remove stale voice/transcribe opt-out from tlh.disabledDefaultExtensions");
}

function scrubRetiredSubagentToolBudgets(settings: JsonObject, changes: string[]): void {
  if (!isPlainObject(settings) || !isPlainObject(settings.subagents)) return;
  const overrides = settings.subagents.agentOverrides;
  if (!isPlainObject(overrides)) return;
  for (const [name, value] of Object.entries(overrides)) {
    if (!isPlainObject(value) || !Object.hasOwn(value, "toolBudget")) continue;
    delete value.toolBudget;
    changes.push(`remove subagents.agentOverrides.${name}.toolBudget (one-time cleanup)`);
  }
}

function removeCriticalDisabledDefaultExtensionOptOuts(
  settings: JsonObject,
  defaultExtensions: readonly DefaultExtensionEntry[],
  changes: string[],
): void {
  if (!isPlainObject(settings) || !isPlainObject(settings.tlh)) return;
  const values = settings.tlh.disabledDefaultExtensions;
  if (!Array.isArray(values)) return;

  const criticalIds = criticalDefaultExtensionOptOutIds(defaultExtensions);
  if (criticalIds.size === 0) return;

  const nextValues = values.filter(
    (value: unknown) => !(typeof value === "string" && criticalIds.has(value.trim())),
  );
  if (nextValues.length === values.length) return;

  settings.tlh.disabledDefaultExtensions = nextValues;
  changes.push("remove invalid critical default extension opt-out");
}

function sameIdentitySets(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function syncDefaultExtensionProvenance(
  settings: JsonObject,
  defaultExtensions: readonly DefaultExtensionEntry[],
  disabledIds: Set<string>,
  changes: string[],
  mcpCutover?: McpAdapterCutoverDecision,
): void {
  const previous = readDefaultExtensionProvenance(settings);
  const tlh = isPlainObject(settings) && isPlainObject(settings.tlh) ? settings.tlh : undefined;
  const previousRaw =
    tlh && Object.hasOwn(tlh, "defaultExtensionProvenance")
      ? JSON.stringify(tlh.defaultExtensionProvenance)
      : undefined;
  const effectiveDisabledIds = new Set(disabledIds);
  for (const extension of defaultExtensions) {
    if (isUnpersistedPackageFilter(settings, extension, disabledIds)) {
      effectiveDisabledIds.add(extension.id);
    }
  }
  const nextManagedIdentities = managedDefaultExtensionPackageIdentities(
    settings,
    defaultExtensions,
    effectiveDisabledIds,
  );
  const mcporterEntry = defaultExtensions.find((entry) => entry.id === MCPORTER_EXTENSION_ID);
  const preservedManagedIdentities = mcpAdapterManagedIdentityPreservation(
    mcporterEntry,
    mcpCutover,
    previous.managedPackageIdentities,
  );
  if (mcpAdapterMigrationFrozen(mcporterEntry, mcpCutover)) {
    for (const identity of mcpAdapterPackageIdentities(mcporterEntry)) {
      nextManagedIdentities.delete(identity);
      if (preservedManagedIdentities.has(identity)) nextManagedIdentities.add(identity);
    }
  }
  if (!setDefaultExtensionProvenance(settings, nextManagedIdentities)) return;
  const nextTlh = isPlainObject(settings.tlh) ? settings.tlh : undefined;
  const nextRaw = JSON.stringify(nextTlh?.defaultExtensionProvenance);
  if (
    previousRaw !== nextRaw ||
    !previous.exists ||
    !sameIdentitySets(previous.managedPackageIdentities, nextManagedIdentities)
  ) {
    changes.push("update TLH default extension provenance metadata");
  }
}

function hasBuiltinMcpExclusion(settings: unknown): boolean {
  return (
    isPlainObject(settings) &&
    Array.isArray(settings.extensions) &&
    settings.extensions.includes(BUILTIN_MCP_EXCLUSION)
  );
}

function isBuiltinMcpExclusionManaged(settings: unknown): boolean {
  return (
    isPlainObject(settings) &&
    isPlainObject(settings.tlh) &&
    settings.tlh.builtinMcpExclusionManaged === true
  );
}

function markBuiltinMcpExclusionManaged(settings: JsonObject): boolean {
  const tlh = settings.tlh;
  if (tlh === undefined) {
    settings.tlh = { builtinMcpExclusionManaged: true };
    return true;
  }
  if (!isPlainObject(tlh)) return false;
  if (tlh.builtinMcpExclusionManaged === true) return false;
  tlh.builtinMcpExclusionManaged = true;
  return true;
}

function clearBuiltinMcpExclusionManaged(settings: JsonObject): boolean {
  if (!isPlainObject(settings.tlh)) return false;
  if (!Object.hasOwn(settings.tlh, "builtinMcpExclusionManaged")) return false;
  delete settings.tlh.builtinMcpExclusionManaged;
  return true;
}

function removeBuiltinMcpExclusion(settings: JsonObject): boolean {
  if (!Array.isArray(settings.extensions)) return false;
  const before = settings.extensions;
  const filtered = before.filter((entry: unknown) => entry !== BUILTIN_MCP_EXCLUSION);
  if (filtered.length === before.length) return false;
  if (filtered.length === 0) {
    delete settings.extensions;
  } else {
    settings.extensions = filtered;
  }
  return true;
}

function isMcporterEffectivelyEnabled(
  disabledIds: ReadonlySet<string>,
  existingSettings: unknown,
  defaultExtensions: readonly DefaultExtensionEntry[],
): boolean {
  const mcporter = defaultExtensions.find((e) => e.id === MCPORTER_EXTENSION_ID);
  if (!mcporter || disabledIds.has(MCPORTER_EXTENSION_ID)) return false;
  return !defaultExtensionPackageFilterDisables(existingSettings, mcporter);
}

/**
 * Coordinate the persisted builtin:mcp exclusion with the bundled mcporter
 * adapter. The ownership marker is only written when this merge inserts the
 * exclusion; an unmarked entry is user-owned and is never removed here.
 */
function applyBuiltinMcpExclusionSync(
  settings: JsonObject,
  disabledIds: ReadonlySet<string>,
  existingSettings: unknown,
  defaultExtensions: readonly DefaultExtensionEntry[],
  changes: string[],
): void {
  const mcporterEnabled = isMcporterEffectivelyEnabled(
    disabledIds,
    existingSettings,
    defaultExtensions,
  );
  const exclusionWasPresent = hasBuiltinMcpExclusion(existingSettings);
  const exclusionIsPresent = hasBuiltinMcpExclusion(settings);

  if (mcporterEnabled) {
    if (!exclusionWasPresent && exclusionIsPresent && markBuiltinMcpExclusionManaged(settings)) {
      changes.push("mark builtin:mcp exclusion as TLH-managed");
    }
    return;
  }

  if (!isBuiltinMcpExclusionManaged(settings)) return;
  if (removeBuiltinMcpExclusion(settings)) {
    changes.push("remove TLH-managed builtin:mcp exclusion (mcporter disabled)");
  }
  if (clearBuiltinMcpExclusionManaged(settings)) {
    changes.push("clear builtin:mcp exclusion ownership");
  }
}

/** Retired TLH-packaged compaction.reserveTokens default (#785); Pi >=1.4.0 no longer needs it. */
const RETIRED_COMPACTION_RESERVE_TOKENS = 49152;

/**
 * One-time cleanup of the retired reserve default. Only acts on profiles that
 * carry the TLH provenance marker; unmarked values (even 49152) are user-owned.
 */
function retireCompactionReserveTokensDefault(settings: JsonObject, changes: string[]): void {
  const tlh = settings.tlh;
  if (!isPlainObject(tlh) || tlh.compactionReserveTokensManaged !== true) return;

  const compaction = settings.compaction;
  if (isPlainObject(compaction) && compaction.reserveTokens === RETIRED_COMPACTION_RESERVE_TOKENS) {
    delete compaction.reserveTokens;
    if (Object.keys(compaction).length === 0) delete settings.compaction;
    changes.push("remove retired TLH compaction.reserveTokens default");
  }
  delete tlh.compactionReserveTokensManaged;
  changes.push("clear compaction.reserveTokens ownership marker");
}

function mergeSettings(
  existing: unknown,
  defaults: unknown,
  { force }: { force: boolean },
): { next: JsonObject; changes: string[] } {
  if (!isPlainObject(existing)) {
    throw new Error("Existing settings must be a JSON object");
  }
  if (!isPlainObject(defaults)) {
    throw new Error("Default settings must be a JSON object");
  }

  const next = clone(existing);
  const changes: string[] = [];
  mergeObject(next, defaults, changes, { force, path: [] });
  return { next, changes };
}

function isPersistentTelemetryOptOut(
  path: readonly string[],
  currentValue: unknown,
  defaultValue: unknown,
): boolean {
  // Telemetry opt-outs are user-owned and must survive installer reruns and forced updates.
  return (
    path.join(".") === "tlh.telemetry.enabled" && currentValue === false && defaultValue === true
  );
}

function isInstallerOwnedSetting(path: readonly string[]): boolean {
  const joinedPath = path.join(".");
  return joinedPath === "lastChangelogVersion";
}

function isInstallerOwnedObjectContainer(path: readonly string[]): boolean {
  return path.join(".") === "subagents";
}

function mergeObject(
  target: JsonObject,
  defaults: JsonObject,
  changes: string[],
  options: MergeOptions,
): void {
  for (const [key, value] of Object.entries(defaults)) {
    const path = [...options.path, key];
    const label = path.join(".");

    if (key === "packages" && options.path.length === 0) {
      mergePackages(target, value, changes);
      continue;
    }

    if (target[key] === undefined) {
      target[key] = clone(value);
      changes.push(`set ${label}`);
      continue;
    }

    if (Array.isArray(value) && Array.isArray(target[key])) {
      mergeArray(target[key], value, changes, { label });
      continue;
    }

    if (isPlainObject(value) && isPlainObject(target[key])) {
      mergeObject(target[key], value, changes, { ...options, path });
      continue;
    }

    if (isPlainObject(value) && isInstallerOwnedObjectContainer(path)) {
      target[key] = clone(value);
      changes.push(`overwrite ${label}`);
      continue;
    }

    if (isPersistentTelemetryOptOut(path, target[key], value)) {
      continue;
    }

    if (
      (options.force || isInstallerOwnedSetting(path)) &&
      JSON.stringify(target[key]) !== JSON.stringify(value)
    ) {
      target[key] = clone(value);
      changes.push(`overwrite ${label}`);
    }
  }
}

function mergePackages(target: JsonObject, packageDefaults: unknown, changes: string[]): void {
  if (!Array.isArray(packageDefaults)) {
    throw new Error("Default settings field 'packages' must be an array");
  }
  if (target.packages === undefined) {
    target.packages = [];
  }
  if (!Array.isArray(target.packages)) {
    throw new Error("Existing settings field 'packages' must be an array if present");
  }

  const seen = new Map<string, number>();
  target.packages.forEach((entry: unknown, index: number) => {
    const identity = packageIdentity(entry);
    if (identity && !seen.has(identity)) seen.set(identity, index);
  });

  for (const entry of packageDefaults) {
    const source = packageSourceOf(entry);
    const identity = packageIdentity(entry);
    if (!source || !identity) {
      throw new Error(`Invalid package entry in defaults: ${JSON.stringify(entry)}`);
    }
    if (seen.has(identity)) {
      const existingIndex = seen.get(identity) as number;
      const existingSource = packageSourceOf(target.packages[existingIndex]);
      if (identity === HARNESS_PACKAGE_IDENTITY && existingSource !== source) {
        const existingEntry = target.packages[existingIndex];
        if (isPlainObject(existingEntry)) {
          existingEntry.source = source;
        } else {
          target.packages[existingIndex] = clone(entry);
        }
        changes.push(`replace packages: ${existingSource} -> ${source}`);
      }
      continue;
    }
    target.packages.push(clone(entry));
    seen.set(identity, target.packages.length - 1);
    changes.push(`append packages: ${source}`);
  }
}

function arrayMergeKey(item: unknown): string {
  return `json:${JSON.stringify(item)}`;
}

function mergeArray(
  targetArray: unknown[],
  defaultArray: readonly unknown[],
  changes: string[],
  { label }: { label: string },
): void {
  const seen = new Set(targetArray.map((item) => arrayMergeKey(item)));
  for (const item of defaultArray) {
    const key = arrayMergeKey(item);
    if (seen.has(key)) continue;
    targetArray.push(clone(item));
    seen.add(key);
    changes.push(`append ${label}`);
  }
}

function backupPathFor(settingsPath: string): string {
  return backupPathWithTimestamp(settingsPath);
}

function assertNotNormalPiSettings(settingsPath: string): void {
  assertNotInNormalPiConfig(
    settingsPath,
    `Refusing to modify normal Pi config from The Last Harness installer: ${settingsPath}`,
  );
}

/**
 * Advance a held, TLH-owned exact pre-v5 adapter pin to the legacy floor. The
 * decision is always the one computed from the original settings.
 */
function applyMcpAdapterLegacyFloor(
  settings: JsonObject,
  extension: DefaultExtensionEntry | undefined,
  decision: McpAdapterCutoverDecision,
  { force, managedPackageIdentities }: { force: boolean; managedPackageIdentities: Set<string> },
): string | undefined {
  const floor = mcpAdapterLegacyFloorSource(extension, decision, settings);
  if (!floor || !Array.isArray(settings.packages)) return undefined;
  if (!force && !managedPackageIdentities.has(floor.identity)) return undefined;
  settings.packages[floor.index] = floor.to;
  return `update ${floor.identity} pin: ${floor.from} -> ${floor.to} (last pre-v5 adapter; v5 cutover still held)`;
}

function log(args: CliArgs, message: string): void {
  if (!args.quiet) console.log(message);
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }

  const defaultsPath = resolve(
    expandHomePath(args.defaultsPath || defaultDefaultsPath()) || defaultDefaultsPath(),
  );
  const defaultExtensionsPath = resolve(
    expandHomePath(args.defaultExtensionsPath || defaultDefaultExtensionsPath()) ||
      defaultDefaultExtensionsPath(),
  );
  const settingsPath = resolve(
    expandHomePath(args.settingsPath || defaultTlhSettingsPath()) || defaultTlhSettingsPath(),
  );
  assertNotNormalPiSettings(settingsPath);
  if (args.dryRun) {
    // Advisory unlocked read: dry runs never create a lock, backup, or parent.
    const existed = existsSync(settingsPath);
    const existing = readJsonFile<JsonObject>(settingsPath, { missingValue: {} });
    const plan = planMerge(args, settingsPath, defaultsPath, defaultExtensionsPath, existing);
    reportPlan(args, settingsPath, plan, existed);
    return;
  }

  for (let attempt = 0; ; attempt++) {
    const snapshot = snapshotSettings(settingsPath);
    const existing = parseSnapshot(settingsPath, snapshot);
    const plan = planMerge(args, settingsPath, defaultsPath, defaultExtensionsPath, existing);
    const existed = snapshot.state === "present";
    if (plan.changes.length === 0) {
      reportPlan(args, settingsPath, plan, existed);
      return;
    }
    let result: SettingsCommitResult;
    try {
      result = commitSettings(settingsPath, snapshot, `${JSON.stringify(plan.next, null, 2)}\n`, {
        backup: existed ? backupPathFor(settingsPath) : false,
        label: "Pi settings",
      });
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
    reportPlan(args, settingsPath, plan, existed, { backupPath: result.backupPath });
    return;
  }
}

interface MergePlan {
  next: JsonObject;
  changes: string[];
  notice: string | undefined;
}

const MAX_CONFLICT_RETRIES = 2;

function parseSnapshot(settingsPath: string, snapshot: SettingsSnapshot): JsonObject {
  const text = settingsSnapshotText(snapshot);
  if (text === undefined || !text.trim()) return {};
  try {
    return JSON.parse(text) as JsonObject;
  } catch (error) {
    throw new Error(invalidJsonMessage(settingsPath, text, error));
  }
}

function reportPlan(
  args: CliArgs,
  settingsPath: string,
  plan: MergePlan,
  existed: boolean,
  outcome: { backupPath?: string | undefined } = {},
): void {
  if (plan.notice) console.error(plan.notice);
  log(args, `Pi settings: ${settingsPath}`);
  if (plan.changes.length === 0) {
    log(args, "No settings changes needed.");
    return;
  }
  for (const change of plan.changes) {
    log(args, `${args.dryRun ? "Would" : "Will"} ${change}`);
  }
  if (args.dryRun) {
    if (existed) log(args, "Would back up existing settings before writing.");
    log(args, "Dry run only; no settings were changed.");
    return;
  }
  if (outcome.backupPath) log(args, `Backed up previous settings to: ${outcome.backupPath}`);
  log(args, "Settings updated.");
}

function planMerge(
  args: CliArgs,
  settingsPath: string,
  defaultsPath: string,
  defaultExtensionsPath: string,
  existing: JsonObject,
): MergePlan {
  const rawDefaults = readJsonFile<JsonObject>(defaultsPath);
  const defaultExtensions = readDefaultExtensions(defaultExtensionsPath, { allowMissing: true });
  const disabledIds = disabledDefaultExtensionIds(existing, defaultExtensions);
  const mcporterEntry = defaultExtensions.find((entry) => entry.id === MCPORTER_EXTENSION_ID);
  const mcpExplicitlyDisabled = disabledIds.has(MCPORTER_EXTENSION_ID);
  const mcpPackageFilterDisabled =
    mcporterEntry !== undefined && defaultExtensionPackageFilterDisables(existing, mcporterEntry);
  const mcpCutover = evaluateMcpAdapterCutover(existing, mcporterEntry, {
    agentDir: dirname(settingsPath),
    homeDir: process.env.HOME || homedir(),
    optedOut: mcpExplicitlyDisabled || mcpPackageFilterDisabled,
    preserveOptOut: mcpPackageFilterDisabled,
  });
  const notice = mcpAdapterCutoverNotice(mcpCutover);
  const floorOptions = {
    force: args.force,
    managedPackageIdentities: readDefaultExtensionProvenance(existing).managedPackageIdentities,
  };
  // Snapshot after the floor rewrite so the invariant below still guards every
  // other change to a held adapter entry.
  const flooredExisting = clone(existing);
  applyMcpAdapterLegacyFloor(flooredExisting, mcporterEntry, mcpCutover, floorOptions);
  const heldMcpState =
    mcpCutover.freeze && mcporterEntry
      ? { packageEntries: cloneMcpAdapterEntries(flooredExisting, mcporterEntry) }
      : undefined;
  const profileDir = dirname(settingsPath);
  const homeDir = process.env.HOME || homedir();
  const explicitPackageSource = args.packageSource?.trim() || undefined;
  const packageSource =
    explicitPackageSource || existingTlhPackageSource(existing, profileDir, homeDir);
  const ensuredHarnessSource = packageSource || DEFAULT_PACKAGE_SOURCE;
  const defaults = prepareDefaults(
    rawDefaults,
    packageSource,
    defaultExtensions,
    disabledIds,
    existing,
    {
      force: args.force,
      mcpCutover,
    },
  );
  const { next, changes } = mergeSettings(existing, defaults, { force: args.force });
  const floorChange = applyMcpAdapterLegacyFloor(next, mcporterEntry, mcpCutover, floorOptions);
  if (floorChange) changes.push(floorChange);
  applyHarnessPackageDedupes(next, ensuredHarnessSource, changes);
  // Omitted sources are inferred from the existing TLH registration above, but
  // only an explicit override authorizes switching between canonical and local
  // registrations in either direction.
  if (explicitPackageSource) {
    if (packageIdentity(ensuredHarnessSource) === HARNESS_PACKAGE_IDENTITY) {
      applyCanonicalHarnessCleanup(next, ensuredHarnessSource, profileDir, homeDir, changes);
    }
    applyNonCanonicalHarnessCleanup(next, ensuredHarnessSource, changes);
  }
  const managedDefaultExtensionProvenance =
    readDefaultExtensionProvenance(next).managedPackageIdentities;
  const sourceUpdatedIdentities = applyDefaultExtensionSourceUpdates(
    next,
    defaultExtensions,
    disabledIds,
    changes,
    {
      force: args.force,
      managedPackageIdentities: managedDefaultExtensionProvenance,
      mcpCutover,
    },
  );
  applyReplacedDefaultExtensions(next, defaultExtensions, disabledIds, changes, {
    force: args.force,
    mcpCutover,
  });
  applyDefaultExtensionPackageDedupes(next, defaultExtensions, disabledIds, changes, {
    force: args.force,
    sourceUpdatedIdentities,
    mcpCutover,
  });
  applyDisabledDefaultExtensions(next, defaultExtensions, disabledIds, changes);
  applyRetiredTlhDefaultPackageCleanup(
    next,
    changes,
    withLegacyRetiredDefaultPackageIdentities(
      next,
      readDefaultExtensionProvenance(next).managedPackageIdentities,
    ),
  );
  removeCriticalDisabledDefaultExtensionOptOuts(next, defaultExtensions, changes);
  scrubRetiredSubagentToolBudgets(next, changes);
  purgeForceRemovedRetiredDefaultExtensionPackages(next, changes);
  pruneVoiceTranscribeDisabledDefaultExtension(next, changes);
  applyBuiltinMcpExclusionSync(next, disabledIds, existing, defaultExtensions, changes);
  retireCompactionReserveTokensDefault(next, changes);
  syncDefaultExtensionProvenance(next, defaultExtensions, disabledIds, changes, mcpCutover);

  if (heldMcpState && mcporterEntry) {
    if (!sameMcpAdapterEntries(next, mcporterEntry, heldMcpState.packageEntries)) {
      throw new Error("MCP adapter cutover invariant violated: selected package changed");
    }
  }

  return { next, changes, notice };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

try {
  main();
} catch (error) {
  console.error(`merge-settings: ${errorMessage(error)}`);
  process.exit(1);
}
