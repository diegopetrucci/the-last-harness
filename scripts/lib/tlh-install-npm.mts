import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

import {
  disabledDefaultExtensionIds,
  packageIdentity,
  packageSourceOf,
  readDefaultExtensions,
} from "./default-extensions.mjs";
import {
  evaluateMcpAdapterCutover,
  mcpAdapterPackageIdentities,
  MCP_ADAPTER_CUTOVER_EXTENSION_ID,
} from "./mcp-adapter-cutover.mjs";
import type { InstallerPathConfig } from "./tlh-install-paths.mjs";
import {
  packageSourceInstallDir,
  packageSourcePiSource,
  piUpdateMarkerPath,
} from "./tlh-install-package-source.mjs";
import { assertProfilePathWithinAgent, isSymlink } from "./tlh-install-paths.mjs";
import { invalidJsonMessage, isPinnedTagRef, readJsonFile } from "./tlh-install-utils.mjs";
import { commitSettings, settingsSnapshotText, snapshotSettings } from "./tlh-settings-cas.mjs";

// The grammar of semver.org, which Pi applies too. npm allows a tag such as 1.2.3-a..b that only
// looks like a version, and a tag can move. The same goes for more than 256 characters.
const EXACT_NPM_VERSION_RE =
  /^(?=.{1,256}$)v?(?:0|[1-9]\d{0,14})(?:\.(?:0|[1-9]\d{0,14})){2}(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const NPM_PREINSTALL_STAGE_PREFIX = ".tlh-npm-defaults-";

type CommandArgs = readonly string[];
type JsonRecord = Record<string, unknown>;

export interface NpmPreinstallConfig extends InstallerPathConfig {
  agentDir: string;
  dryRun: boolean;
  noSettings: boolean;
  env: NodeJS.ProcessEnv;
  settingsPath: string;
  supportFilePaths: Record<string, string>;
}

export interface NpmPreinstallIo {
  log(message: string): void;
  verboseLog(message: string): void;
  warn(message: string): void;
  runCommand(commandArgs: CommandArgs): void;
  inheritedCommandEnv(): NodeJS.ProcessEnv;
}

export interface McpAdapterInstallConfig {
  agentDir: string;
  homeDir: string;
  settingsPath: string;
  supportFilePaths: Record<string, string>;
}

// Read a settings file for a gate-check layer.  Returns:
//   { kind: "absent" }   — file does not exist (ENOENT); contributes no hold
//   { kind: "held" }     — any other error, symlink, non-file, parse failure,
//                          non-object, or non-array packages; means held
//   { kind: "settings"; value: JsonRecord } — successfully read
export function readSettingsLayerForInstall(
  settingsPath: string,
): { kind: "absent" } | { kind: "held" } | { kind: "settings"; value: JsonRecord } {
  let status;
  try {
    status = lstatSync(settingsPath);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return { kind: "absent" };
    }
    return { kind: "held" };
  }
  if (status.isSymbolicLink() || !status.isFile()) return { kind: "held" };
  try {
    const raw: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (!isJsonRecord(raw)) return { kind: "held" };
    if (raw.packages !== undefined && !Array.isArray(raw.packages)) return { kind: "held" };
    return { kind: "settings", value: raw };
  } catch {
    return { kind: "held" };
  }
}

export function mcpAdapterCutoverHeldForInstall(config: McpAdapterInstallConfig): boolean {
  try {
    if (!config.supportFilePaths.DEFAULT_EXTENSIONS_FILE) return true;

    // Profile layer: a missing profile settings file is neutral for this layer
    // only; it must not short-circuit to false before the project layer is
    // checked.
    const profileResult = readSettingsLayerForInstall(config.settingsPath);
    if (profileResult.kind === "held") return true;

    // Project layer: <agentDir>/.pi/settings.json, mirroring tlh-update's
    // readSettingsForPackageGuard.  ENOENT is neutral; all other errors are
    // fail-closed (held).
    const projectSettingsPath = join(config.agentDir, ".pi", "settings.json");
    const projectResult = readSettingsLayerForInstall(projectSettingsPath);
    if (projectResult.kind === "held") return true;

    // Both layers absent → no hold
    if (profileResult.kind === "absent" && projectResult.kind === "absent") return false;

    const defaultExtensions = readDefaultExtensions(
      config.supportFilePaths.DEFAULT_EXTENSIONS_FILE,
    );
    const extension = defaultExtensions.find(
      (entry) => entry.id === MCP_ADAPTER_CUTOVER_EXTENSION_ID,
    );
    if (!extension) return false;

    // Evaluate the gate independently of load opt-outs so that a filtered or
    // marker-disabled selection cannot bypass the legacy-adapter hold that
    // protects the bulk settings-wide `pi update --extensions` refresh.  Opt-out
    // semantics (whether the adapter is installed/enabled) are preserved
    // separately: marker-disabled adapters are excluded by `disabledIds` in the
    // loop, and filter-disabled entries are never rewritten.

    // Profile layer
    if (profileResult.kind === "settings") {
      const decision = evaluateMcpAdapterCutover(profileResult.value, extension, {
        agentDir: config.agentDir,
        homeDir: config.homeDir,
        optedOut: false,
        preserveOptOut: false,
      });
      if (decision.action === "hold") return true;
    }

    // Project layer: agentDir is <agentDir>/.pi so that the metadata lookup
    // resolves to <agentDir>/.pi/npm/node_modules/<name>/package.json.
    if (projectResult.kind === "settings") {
      const decision = evaluateMcpAdapterCutover(projectResult.value, extension, {
        agentDir: join(config.agentDir, ".pi"),
        homeDir: config.homeDir,
        optedOut: false,
        preserveOptOut: false,
      });
      if (decision.action === "hold") return true;
    }

    return false;
  } catch {
    return true;
  }
}

function spawnErrorCode(error: unknown): string | number | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return (error as NodeJS.ErrnoException).code;
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function npmPinnedSpec(source: string): string | undefined {
  const trimmed = source.trim();
  if (!trimmed.startsWith("npm:")) return undefined;

  const spec = trimmed.slice("npm:".length).trim();
  const separator = spec.startsWith("@") ? spec.indexOf("@", 1) : spec.lastIndexOf("@");
  if (separator <= 0) return undefined;

  const version = spec.slice(separator + 1);
  if (!EXACT_NPM_VERSION_RE.test(version)) return undefined;
  return spec;
}

/** True when the pinned npm source is already installed at that exact version (Pi's launch check). */
export function pinnedNpmInstallPresent(
  config: { agentDir: string },
  source: string,
  io: Pick<NpmPreinstallIo, "verboseLog">,
): boolean {
  const spec = npmPinnedSpec(source);
  if (!spec) return false;
  const separator = spec.startsWith("@") ? spec.indexOf("@", 1) : spec.lastIndexOf("@");
  const name = spec.slice(0, separator);
  const version = spec.slice(separator + 1);
  try {
    const manifest = join(config.agentDir, "npm", "node_modules", name, "package.json");
    const installed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
    if (!isJsonRecord(installed) || installed.version !== version) return false;
  } catch {
    return false;
  }
  io.verboseLog(
    `Skipping pi install for ${source}: pinned version already present in the npm root.`,
  );
  return true;
}

/**
 * The source configured for a package. Pi and the settings merge use the first entry that matches.
 * Pi fails on an entry without a source, so nothing counts as configured next to one.
 */
export function configuredPackageSource(settingsPath: string, source: string): string | undefined {
  const settings = readSettingsLayerForInstall(settingsPath);
  if (settings.kind !== "settings" || !Array.isArray(settings.value.packages)) return undefined;
  if (!settings.value.packages.every(packageSourceOf)) return undefined;
  const identity = packageIdentity(source);
  return packageSourceOf(
    settings.value.packages.find((entry) => packageIdentity(entry) === identity),
  );
}

/**
 * Names the installed source in the settings, as Pi does right after an install. Without this, a run
 * that fails before the settings merge would leave settings that take the checkout back. The
 * installer has backed the settings up by then.
 */
export function saveConfiguredPackageSource(
  { settingsPath, homeDir }: { settingsPath: string; homeDir?: string },
  source: string,
): void {
  const snapshot = snapshotSettings(settingsPath, { homeDir });
  const text = settingsSnapshotText(snapshot) ?? "";
  let settings;
  try {
    settings = JSON.parse(text);
  } catch (error) {
    throw new Error(invalidJsonMessage(settingsPath, text, error));
  }
  const identity = packageIdentity(source);
  const index = settings.packages.findIndex(
    (entry: unknown) => packageIdentity(entry) === identity,
  );
  if (index === -1) throw new Error(`${source} is no longer in the settings`);
  const entry = settings.packages[index];
  if (packageSourceOf(entry) === source) return;
  settings.packages[index] = typeof entry === "string" ? source : { ...entry, source };
  commitSettings(settingsPath, snapshot, `${JSON.stringify(settings, null, 2)}\n`, { homeDir });
}

/** Pi runs in the profile directory, so a .pi folder there adds a second layer of settings. */
function profileHasProjectSettings(agentDir: string): boolean {
  return readSettingsLayerForInstall(join(agentDir, ".pi", "settings.json")).kind !== "absent";
}

/** The release this install follows, unless its ref may be a branch or Pi has settings TLH ignores. */
export function followedRelease(config: {
  agentDir: string;
  ref: string;
  updateTrack: string;
}): string | undefined {
  const followsTag = ["latest-release", "pinned-tag"].includes(config.updateTrack);
  if (!followsTag || !isPinnedTagRef(config.ref)) return undefined;
  return profileHasProjectSettings(config.agentDir) ? undefined : config.ref;
}

/**
 * True when `pi update --extensions` has nothing to do. Pi skips exact npm pins there (split into
 * name and version as below). This run has already installed the harness package, so Pi would go
 * back to it only to finish a clean install that failed.
 */
export function extensionRefreshHasNoWork(
  config: Pick<NpmPreinstallConfig, "agentDir" | "settingsPath"> & { packageSource: string },
): boolean {
  const settings = readSettingsLayerForInstall(config.settingsPath);
  if (settings.kind !== "settings" || profileHasProjectSettings(config.agentDir)) return false;
  if (!Array.isArray(settings.value.packages)) return false;
  const checkout = packageSourceInstallDir(config.packageSource, config);
  if (checkout && existsSync(piUpdateMarkerPath(checkout))) return false;
  const installedSource = packageSourcePiSource(config.packageSource, config);
  return settings.value.packages.every((entry) => {
    const source = packageSourceOf(entry);
    const version = /^npm:@?[^@]+@(.+)$/.exec(source ?? "")?.[1];
    return source === installedSource || EXACT_NPM_VERSION_RE.test(version ?? "");
  });
}

function readNpmPreinstallSettings(
  config: NpmPreinstallConfig,
  io: NpmPreinstallIo,
): JsonRecord | undefined {
  try {
    const parsed: unknown = readJsonFile<unknown>(config.settingsPath, { emptyValue: null });
    if (!isJsonRecord(parsed)) throw new Error("settings must be a JSON object");
    if (parsed.packages !== undefined && !Array.isArray(parsed.packages)) {
      throw new Error("settings.packages must be an array when present");
    }
    return parsed;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const prefix = config.dryRun ? "Would skip" : "Skipping";
    io.log(
      `${prefix} pinned npm default-extension pre-install because merged settings are unreadable or malformed (${message}).`,
    );
    return undefined;
  }
}

function configuredPlainNpmCommand(settings: JsonRecord): string[] | undefined {
  if (!Object.hasOwn(settings, "npmCommand")) return ["npm"];
  const value = settings.npmCommand;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    return undefined;
  }
  if (value.length === 0) return ["npm"];
  if (value.length !== 1) return undefined;

  const command = value[0];
  if (!command) return undefined;
  const commandName = command.split(/[\\/]/).at(-1)?.toLowerCase() || "";
  if (commandName !== "npm" && commandName !== "npm.cmd" && commandName !== "npm.exe") {
    return undefined;
  }
  return [command];
}

function truthyEnvironmentValue(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true" || value?.toLowerCase() === "yes";
}

function npmDestinationExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (spawnErrorCode(error) === "ENOENT") return false;
    throw error;
  }
}

function ensureNpmStageParent(config: NpmPreinstallConfig): string {
  const agentDir = resolve(config.agentDir);
  if (isSymlink(agentDir)) {
    throw new Error(
      `refusing to create npm staging root through symlinked TLH profile path: ${agentDir}`,
    );
  }
  if (existsSync(agentDir) && !lstatSync(agentDir).isDirectory()) {
    throw new Error(`refusing to use non-directory TLH profile root for npm staging: ${agentDir}`);
  }
  assertProfilePathWithinAgent(config, agentDir, "npm staging root parent");
  if (!existsSync(agentDir)) mkdirSync(agentDir, { recursive: true });
  return agentDir;
}

function markNpmStageIgnoredByCloudSync(
  config: NpmPreinstallConfig,
  stagePath: string,
  io: NpmPreinstallIo,
): void {
  const attributes =
    process.platform === "darwin"
      ? ["com.dropbox.ignored", "com.apple.fileprovider.ignore#P"]
      : process.platform === "linux"
        ? ["user.com.dropbox.ignored"]
        : [];
  if (attributes.length === 0) return;

  const command = process.platform === "darwin" ? "xattr" : "setfattr";
  for (const attribute of attributes) {
    try {
      spawnSync(
        command,
        process.platform === "darwin"
          ? ["-w", attribute, "1", stagePath]
          : ["-n", attribute, "-v", "1", stagePath],
        { env: io.inheritedCommandEnv(), stdio: "ignore" },
      );
    } catch {
      // Cloud-sync metadata is an optional parity improvement. npm installation
      // remains safe when xattr/setfattr is unavailable or rejects the path.
    }
  }
}

function assertNpmStageDirectory(
  config: NpmPreinstallConfig,
  stagePath: string,
  phase: string,
): void {
  const stats = lstatSync(stagePath);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`npm staging root is not a regular directory ${phase}: ${stagePath}`);
  }
  assertProfilePathWithinAgent(config, stagePath, `npm staging root ${phase}`);
}

function prepareNpmStage(
  config: NpmPreinstallConfig,
  stagePath: string,
  io: NpmPreinstallIo,
): void {
  assertNpmStageDirectory(config, stagePath, "before install");
  markNpmStageIgnoredByCloudSync(config, stagePath, io);
  writeFileSync(join(stagePath, ".gitignore"), "*\n!.gitignore\n", {
    encoding: "utf8",
    flag: "wx",
  });
  writeFileSync(
    join(stagePath, "package.json"),
    JSON.stringify({ name: "pi-extensions", private: true }, null, 2),
    { encoding: "utf8", flag: "wx" },
  );
}

function cleanupNpmStage(
  config: NpmPreinstallConfig,
  stagePath: string | undefined,
  io: NpmPreinstallIo,
): void {
  if (!stagePath) return;
  try {
    const stats = lstatSync(stagePath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      unlinkSync(stagePath);
      return;
    }
    assertProfilePathWithinAgent(config, stagePath, "npm staging cleanup");
    rmSync(stagePath, { recursive: true, force: true });
  } catch (error) {
    if (spawnErrorCode(error) === "ENOENT") return;
    io.warn(`could not clean npm staging root ${stagePath}: ${String(error)}`);
  }
}

function promoteNpmStage(stagePath: string, npmRoot: string, io: NpmPreinstallIo): boolean {
  if (npmDestinationExists(npmRoot)) {
    io.warn(
      `npm pre-install destination appeared during staging; leaving the existing npm root untouched: ${npmRoot}`,
    );
    return false;
  }

  try {
    renameSync(stagePath, npmRoot);
    return true;
  } catch (error) {
    const destinationAppeared = (() => {
      try {
        return npmDestinationExists(npmRoot);
      } catch {
        return false;
      }
    })();
    const code = spawnErrorCode(error);
    if (destinationAppeared || code === "EEXIST" || code === "ENOTEMPTY" || code === "EISDIR") {
      io.warn(
        `npm pre-install destination appeared during promotion; leaving the existing npm root untouched: ${npmRoot}`,
      );
      return false;
    }
    throw error;
  }
}

/**
 * Pre-install enabled, pinned npm defaults into a fresh staging root and
 * atomically promote that root to the profile's npm project after npm exits
 * successfully. Pi's startup package manager remains the fallback for every
 * skipped, offline, failed, or raced install.
 */
export function preInstallNpmDefaultExtensions(
  config: NpmPreinstallConfig,
  io: NpmPreinstallIo,
): boolean {
  if (config.noSettings) {
    io.log("Skipping pinned npm default-extension pre-install (--no-settings).");
    return false;
  }
  if (truthyEnvironmentValue(config.env?.PI_OFFLINE)) {
    io.log("Skipping pinned npm default-extension pre-install (PI_OFFLINE is set).");
    return false;
  }
  if (
    !config.supportFilePaths.DEFAULT_EXTENSIONS_FILE ||
    !existsSync(config.supportFilePaths.DEFAULT_EXTENSIONS_FILE)
  ) {
    if (config.dryRun) {
      io.log("Would pre-install pinned npm default extensions after settings merge.");
    }
    return false;
  }

  const settingsExists = existsSync(config.settingsPath);
  const settings =
    settingsExists || !config.dryRun ? readNpmPreinstallSettings(config, io) : undefined;
  if (settingsExists && !settings) return false;
  if (!settingsExists && !config.dryRun) return false;

  let defaultExtensions;
  try {
    defaultExtensions = readDefaultExtensions(config.supportFilePaths.DEFAULT_EXTENSIONS_FILE);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.warn(`could not read bundled default extensions for npm pre-install: ${message}`);
    return false;
  }

  const disabledIds = settings
    ? disabledDefaultExtensionIds(settings, defaultExtensions)
    : new Set<string>();
  const mcpExtension = defaultExtensions.find(
    (extension) => extension.id === MCP_ADAPTER_CUTOVER_EXTENSION_ID,
  );
  // Evaluate the gate independently of load opt-outs.  A filtered or
  // marker-disabled selection must not allow the pre-install to bypass the
  // held-identity exclusion that protects a cached legacy adapter.  Marker
  // opt-out is still enforced below by the `disabledIds` skip in the loop;
  // filter entries are never rewritten.
  const mcpDecision =
    settings && mcpExtension
      ? evaluateMcpAdapterCutover(settings, mcpExtension, {
          agentDir: config.agentDir,
          homeDir: config.env.HOME || "",
          optedOut: false,
          preserveOptOut: false,
        })
      : undefined;
  const heldMcpIdentities =
    mcpDecision?.action === "hold" ? mcpAdapterPackageIdentities(mcpExtension) : new Set<string>();
  const configuredEntries = settings && Array.isArray(settings.packages) ? settings.packages : [];
  const configuredSources = configuredEntries
    .map(packageSourceOf)
    .filter((source): source is string => typeof source === "string")
    .map((source) => source.trim());
  const configuredIdentities = new Set(
    configuredEntries
      .map(packageIdentity)
      .filter((identity): identity is string => typeof identity === "string"),
  );
  const npmSpecs: string[] = [];
  for (const extension of defaultExtensions) {
    if (disabledIds.has(extension.id)) continue;
    if (extension.id === MCP_ADAPTER_CUTOVER_EXTENSION_ID && heldMcpIdentities.size > 0) {
      io.log(
        "Skipping held MCP adapter pre-install; the existing selection must remain unchanged.",
      );
      continue;
    }
    const spec = npmPinnedSpec(extension.source);
    if (!spec) continue;
    const sourceMatches = configuredSources.some((source) => source === extension.source);
    const identity = packageIdentity(extension.source);
    const dryRunMergeWouldAddDefault =
      config.dryRun && identity !== undefined && !configuredIdentities.has(identity);
    if (!sourceMatches && !dryRunMergeWouldAddDefault) continue;
    npmSpecs.push(spec);
  }

  if (npmSpecs.length === 0) {
    io.verboseLog("No enabled pinned npm default extensions match merged settings.");
    return false;
  }

  const npmCommand = configuredPlainNpmCommand(settings || {});
  if (!npmCommand) {
    io.log(
      "Skipping pinned npm default-extension pre-install because Pi's configured npmCommand is not plain npm.",
    );
    return false;
  }

  const npmRoot = join(config.agentDir, "npm");
  try {
    if (npmDestinationExists(npmRoot)) {
      io.verboseLog(
        `Skipping pinned npm default-extension pre-install because the npm root already exists (left untouched): ${npmRoot}`,
      );
      return false;
    }
  } catch (error) {
    io.warn(
      `could not inspect the npm root safely; skipping pinned npm default-extension pre-install: ${String(error)}`,
    );
    return false;
  }

  const displayStagePath = join(config.agentDir, `${NPM_PREINSTALL_STAGE_PREFIX}<fresh>`);
  const installArgs: CommandArgs = [
    ...npmCommand,
    "install",
    ...npmSpecs,
    "--prefix",
    config.dryRun ? displayStagePath : "<staging-root>",
    "--legacy-peer-deps",
  ];
  io.log(
    `Pre-installing ${npmSpecs.length} pinned npm default extension(s) in a fresh staging root...`,
  );
  if (config.dryRun) {
    io.log(
      `Would create a fresh npm staging root under ${config.agentDir}; existing npm roots are not read or changed.`,
    );
    io.runCommand(installArgs.map((arg) => (arg === "<staging-root>" ? displayStagePath : arg)));
    io.log(`Would atomically promote the successful staging root to ${npmRoot}.`);
    return false;
  }

  let stagePath: string | undefined;
  let promoted = false;
  try {
    const stageParent = ensureNpmStageParent(config);
    stagePath = mkdtempSync(join(stageParent, NPM_PREINSTALL_STAGE_PREFIX));
    assertProfilePathWithinAgent(config, stagePath, "npm staging root");
    prepareNpmStage(config, stagePath, io);
    // Canonicalize the stage path before passing it as --prefix. With a lexical
    // prefix under a symlinked ancestor, npm records package-lock keys relative
    // to the lexical path (e.g. '../../agent/.tlh-npm-defaults-X/node_modules/...').
    // After the stage is renamed to <agentDir>/npm those keys are stale, so later
    // npm operations cannot use the lock and re-resolve caret ranges past pinned versions.
    const canonicalStagePath = realpathSync(stagePath);
    const commandArgs: CommandArgs = [
      ...npmCommand,
      "install",
      ...npmSpecs,
      "--prefix",
      canonicalStagePath,
      "--legacy-peer-deps",
    ];
    io.runCommand(commandArgs);
    assertNpmStageDirectory(config, stagePath, "after npm install");
    if (promoteNpmStage(stagePath, npmRoot, io)) {
      stagePath = undefined;
      promoted = true;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.warn(
      `npm pre-install of pinned default extensions failed: ${message}; Pi will install missing packages on first launch.`,
    );
  } finally {
    cleanupNpmStage(config, stagePath, io);
  }
  return promoted;
}
