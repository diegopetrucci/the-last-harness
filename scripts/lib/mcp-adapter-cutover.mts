import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  MCPORTER_EXTENSION_ID,
  defaultExtensionPackageFilterDisables,
  defaultExtensionPackageIdentities,
  disabledDefaultExtensionIds,
  npmPackageReference,
  packageIdentity,
  packageSourceOf,
  readDefaultExtensionProvenance,
  readDefaultExtensions,
} from "./default-extensions.mjs";
import {
  criticalGitSourceSpec,
  parseGitSource,
  packageSourceInstallDir,
} from "./tlh-install-package-source.mjs";
import type { DefaultExtensionEntry } from "./default-extensions.mjs";

interface JsonObject {
  [key: string]: unknown;
}

export interface Semver {
  major: number;
  minor: number;
  patch: number;
}

interface InstalledPackageMetadata {
  kind: "found" | "missing" | "invalid";
  version?: Semver;
}

interface MatchedSelection {
  identity: string;
  source: string;
  index: number;
  version?: Semver;
  versionSource?: "declared" | "installed";
  nativeIntent: boolean;
  metadata: InstalledPackageMetadata;
  metadataConflict: boolean;
}

export type McpAdapterCutoverReason =
  | "selected-pre-v5"
  | "selected-version-unresolved"
  | "selected-versions-conflict"
  | "installed-metadata-conflict"
  | "target-version-unresolved";

export type McpAdapterCutoverAction = "not-applicable" | "opted-out" | "fresh" | "native" | "hold";

export interface McpAdapterCutoverDecision {
  action: McpAdapterCutoverAction;
  freeze: boolean;
  reason?: McpAdapterCutoverReason;
  selected: readonly MatchedSelection[];
  targetVersion?: Semver;
}

export interface McpAdapterCutoverOptions {
  agentDir?: string;
  homeDir?: string;
  optedOut?: boolean;
  preserveOptOut?: boolean;
}

export const MCP_ADAPTER_CUTOVER_EXTENSION_ID = MCPORTER_EXTENSION_ID;
export const MCP_ADAPTER_NATIVE_MAJOR = 5;
// Last pre-v5 adapter release. It moved host packages (@earendil-works/*,
// typebox) from dependencies to optional peers, so held profiles on older
// TLH-managed pins are advanced here without crossing the v5 cutover.
export const MCP_ADAPTER_LEGACY_PIN_FLOOR = "2.36.0";

function isPlainObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function parseReleaseVersion(value: unknown): Semver | undefined {
  if (typeof value !== "string") return undefined;
  const match = value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:\+[-0-9A-Za-z.]+)?$/);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function compareVersions(left: Semver, right: Semver): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

interface BoundedNpmSelector {
  lower: Semver;
  upper: Semver;
}

/**
 * Recognize only the small numeric ^/~ selector family whose bounds we can
 * prove without importing a semver range parser into the startup guard.
 */
function parseBoundedNpmSelector(source: string): BoundedNpmSelector | undefined {
  const selector = npmPackageReference(source)?.selector;
  const match = selector?.match(/^([~^])(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
  if (!match) return undefined;
  const operator = match[1];
  const lower = {
    major: Number(match[2]),
    minor: Number(match[3] || 0),
    patch: Number(match[4] || 0),
  };
  let upper: Semver;
  if (operator === "~") {
    upper =
      match[3] === undefined
        ? { major: lower.major + 1, minor: 0, patch: 0 }
        : { major: lower.major, minor: lower.minor + 1, patch: 0 };
  } else if (lower.major > 0) {
    upper = { major: lower.major + 1, minor: 0, patch: 0 };
  } else if (lower.minor > 0) {
    upper = { major: 0, minor: lower.minor + 1, patch: 0 };
  } else {
    upper = { major: 0, minor: 0, patch: lower.patch + 1 };
  }
  return { lower, upper };
}

function versionSatisfiesBoundedNpmSelector(
  version: Semver,
  selector: BoundedNpmSelector,
): boolean {
  return (
    compareVersions(version, selector.lower) >= 0 && compareVersions(version, selector.upper) < 0
  );
}

function exactSourceVersion(source: string): Semver | undefined {
  const npm = npmPackageReference(source);
  if (npm) return parseReleaseVersion(npm.selector);
  const parsed = parseGitSource(source);
  return parsed ? parseReleaseVersion(parsed.ref) : undefined;
}

function hasExplicitUnresolvedVersionSelector(source: string): boolean {
  const npm = npmPackageReference(source);
  return npm ? npm.selector !== undefined : parseGitSource(source)?.ref !== undefined;
}

function hasObviousNativeIntent(source: string): boolean {
  const bounded = parseBoundedNpmSelector(source);
  if (bounded) return bounded.lower.major >= MCP_ADAPTER_NATIVE_MAJOR;

  const ref = parseGitSource(source.trim())?.ref;
  const match = ref?.match(/^tlh-v(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-\d+)?$/);
  if (match === undefined || match === null) return false;
  return Number(match[1]) >= MCP_ADAPTER_NATIVE_MAJOR;
}

function stableTlhTagVersion(source: string): Semver | undefined {
  const ref = parseGitSource(source.trim())?.ref;
  const match = ref?.match(/^tlh-v(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-\d+)?$/);
  if (match === undefined || match === null) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2] || 0),
    patch: Number(match[3] || 0),
  };
}

function pathIsWithin(root: string, target: string): boolean {
  const relativePath = relative(resolve(root), resolve(target));
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function packageNameFromIdentity(identity: string): string | undefined {
  if (!identity.startsWith("npm:")) return undefined;
  const name = identity.slice("npm:".length).trim();
  if (!name || name.includes("\\") || name.includes("\0")) return undefined;
  if (name === "." || name === ".." || name.includes("/../") || name.startsWith("../")) {
    return undefined;
  }
  return name;
}

function metadataPath(
  source: string,
  { agentDir = "", homeDir = "" }: Required<Pick<McpAdapterCutoverOptions, "agentDir" | "homeDir">>,
): { path: string; root: string; expectedName?: string } | undefined {
  const identity = packageIdentity(source);
  if (!identity || !agentDir) return undefined;

  const normalizedAgentDir = resolve(agentDir);
  const npmName = packageNameFromIdentity(identity);
  if (npmName) {
    const root = resolve(normalizedAgentDir, "npm");
    const path = resolve(root, "node_modules", npmName, "package.json");
    if (!pathIsWithin(root, path)) return undefined;
    return { path, root, expectedName: npmName };
  }

  const gitSpec = criticalGitSourceSpec(source, { agentDir: normalizedAgentDir });
  if (gitSpec) {
    const root = resolve(normalizedAgentDir, "git");
    const path = resolve(gitSpec.targetDir, "package.json");
    if (!pathIsWithin(root, path)) return undefined;
    return { path, root };
  }

  const localRoot = packageSourceInstallDir(source, {
    agentDir: normalizedAgentDir,
    homeDir,
  });
  if (!localRoot) return undefined;
  const root = resolve(normalizedAgentDir);
  const path = resolve(localRoot, "package.json");
  if (!pathIsWithin(root, path)) return undefined;
  return { path, root };
}

function readInstalledMetadata(
  source: string,
  options: Required<Pick<McpAdapterCutoverOptions, "agentDir" | "homeDir">>,
): InstalledPackageMetadata {
  const location = metadataPath(source, options);
  if (!location) return { kind: "missing" };

  let linkStatus;
  try {
    linkStatus = lstatSync(location.path);
  } catch (error) {
    return isErrno(error, "ENOENT") ? { kind: "missing" } : { kind: "invalid" };
  }
  if (linkStatus.isSymbolicLink() || !linkStatus.isFile()) return { kind: "invalid" };

  try {
    const realProfile = realpathSync(options.agentDir);
    const realRoot = realpathSync(location.root);
    const realPath = realpathSync(location.path);
    if (!pathIsWithin(realProfile, realRoot) || !pathIsWithin(realRoot, realPath)) {
      return { kind: "invalid" };
    }
    const raw: unknown = JSON.parse(readFileSync(realPath, "utf8"));
    if (!isPlainObject(raw)) return { kind: "invalid" };
    const identity = packageIdentity(source);
    const expectedName = location.expectedName;
    if (expectedName && raw.name !== expectedName) return { kind: "invalid" };
    if (identity?.startsWith("git:") && typeof raw.name !== "string") {
      return { kind: "invalid" };
    }
    const version = parseReleaseVersion(raw.version);
    return version ? { kind: "found", version } : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

export interface McpAdapterNativePinStaleness {
  declared: string;
  installed: string;
}

const formatVersion = (version: Semver): string =>
  `${version.major}.${version.minor}.${version.patch}`;

/**
 * Report whether an exact native npm pin names a newer version than the
 * validated, profile-contained installed metadata (installed is strictly older,
 * including a pre-v5 install). Any other state (missing/invalid metadata, pre-v5
 * pin, equal or newer install, non-exact source) returns undefined.
 */
export function mcpAdapterNativePinStaleness(
  source: string,
  options: Required<Pick<McpAdapterCutoverOptions, "agentDir" | "homeDir">>,
): McpAdapterNativePinStaleness | undefined {
  if (!source.trim().startsWith("npm:")) return undefined;
  const declared = exactSourceVersion(source);
  if (!declared || !isNative(declared)) return undefined;
  const metadata = readInstalledMetadata(source, options);
  if (metadata.kind !== "found" || !metadata.version) return undefined;
  // A pre-v5 install under a native exact pin is stale too (never a downgrade).
  if (compareVersions(metadata.version, declared) >= 0) return undefined;
  return { declared: formatVersion(declared), installed: formatVersion(metadata.version) };
}

/** Folder an npm source's installed metadata is read from (inside <agentDir>/npm). */
export function mcpAdapterInstalledPackageDir(
  source: string,
  options: Required<Pick<McpAdapterCutoverOptions, "agentDir" | "homeDir">>,
): string | undefined {
  if (!packageIdentity(source)?.startsWith("npm:")) return undefined;
  const location = metadataPath(source, options);
  return location && dirname(location.path);
}

/** Validated, profile-contained installed version of an npm source, if readable. */
export function mcpAdapterInstalledExactVersion(
  source: string,
  options: Required<Pick<McpAdapterCutoverOptions, "agentDir" | "homeDir">>,
): string | undefined {
  const metadata = readInstalledMetadata(source, options);
  return metadata.kind === "found" && metadata.version
    ? formatVersion(metadata.version)
    : undefined;
}

function versionsEqual(left: Semver, right: Semver): boolean {
  return compareVersions(left, right) === 0;
}

function selectedPackages(settings: unknown): unknown[] | undefined {
  if (!isPlainObject(settings)) return undefined;
  if (settings.packages === undefined) return [];
  return Array.isArray(settings.packages) ? settings.packages : undefined;
}

function targetVersion(extension: DefaultExtensionEntry): Semver | undefined {
  return exactSourceVersion(extension.source);
}

function selectedVersion(
  source: string,
  options: Required<Pick<McpAdapterCutoverOptions, "agentDir" | "homeDir">>,
): Pick<
  MatchedSelection,
  "version" | "versionSource" | "nativeIntent" | "metadata" | "metadataConflict"
> {
  const declared = exactSourceVersion(source);
  const metadata = readInstalledMetadata(source, options);
  if (declared) {
    const metadataConflict =
      metadata.kind === "found" &&
      metadata.version !== undefined &&
      !versionsEqual(declared, metadata.version);
    return {
      version: declared,
      versionSource: "declared",
      nativeIntent: false,
      metadata,
      metadataConflict,
    };
  }
  if (hasExplicitUnresolvedVersionSelector(source)) {
    const tagVersion = stableTlhTagVersion(source);
    return {
      metadata,
      nativeIntent: hasObviousNativeIntent(source),
      metadataConflict:
        tagVersion !== undefined &&
        metadata.kind === "found" &&
        metadata.version !== undefined &&
        !versionsEqual(tagVersion, metadata.version),
    };
  }
  if (metadata.kind === "found") {
    return {
      version: metadata.version,
      versionSource: "installed",
      nativeIntent: false,
      metadata,
      metadataConflict: false,
    };
  }
  return { metadata, nativeIntent: false, metadataConflict: false };
}

function isNative(version: Semver): boolean {
  return version.major >= MCP_ADAPTER_NATIVE_MAJOR;
}

function hasNativeEvidence(selection: MatchedSelection): boolean {
  if (selection.version !== undefined && isNative(selection.version)) return true;
  if (
    selection.metadata.kind === "found" &&
    selection.metadata.version !== undefined &&
    isNative(selection.metadata.version)
  ) {
    return true;
  }
  return selection.nativeIntent;
}

function isMcpAdapterExtension(
  extension: DefaultExtensionEntry | undefined,
): extension is DefaultExtensionEntry {
  return extension?.id === MCP_ADAPTER_CUTOVER_EXTENSION_ID;
}

/**
 * Classify the selected adapter without consulting MCP config files.  Only
 * identities in the default's source/replacement set are considered; package
 * names that merely contain "mcp" are deliberately ignored.
 */
export function evaluateMcpAdapterCutover(
  settings: unknown,
  extension: DefaultExtensionEntry | undefined,
  options: McpAdapterCutoverOptions = {},
): McpAdapterCutoverDecision {
  const emptySelection: readonly MatchedSelection[] = [];
  if (!isMcpAdapterExtension(extension)) {
    return { action: "not-applicable", freeze: false, selected: emptySelection };
  }
  if (options.optedOut) {
    return {
      action: "opted-out",
      freeze: options.preserveOptOut === true,
      selected: emptySelection,
    };
  }

  const target = targetVersion(extension);
  if (!target) {
    return {
      action: "hold",
      freeze: true,
      reason: "target-version-unresolved",
      selected: emptySelection,
    };
  }

  const packages = selectedPackages(settings);
  if (packages === undefined) {
    return {
      action: "hold",
      freeze: true,
      reason: "selected-version-unresolved",
      selected: emptySelection,
      targetVersion: target,
    };
  }

  const identities = new Set(defaultExtensionPackageIdentities(extension));
  const selections: MatchedSelection[] = [];
  const agentDir = options.agentDir || "";
  const homeDir = options.homeDir || "";
  const metadataOptions = { agentDir, homeDir };
  for (const [index, entry] of packages.entries()) {
    const identity = packageIdentity(entry);
    if (!identity || !identities.has(identity)) continue;
    const source = packageSourceOf(entry);
    if (!source) {
      return {
        action: "hold",
        freeze: true,
        reason: "selected-version-unresolved",
        selected: selections,
        targetVersion: target,
      };
    }
    const versionInfo = selectedVersion(source, metadataOptions);
    selections.push({
      identity,
      source,
      index,
      version: versionInfo.version,
      versionSource: versionInfo.versionSource,
      nativeIntent: versionInfo.nativeIntent,
      metadata: versionInfo.metadata,
      metadataConflict: versionInfo.metadataConflict,
    });
  }

  if (selections.length === 0) {
    return isNative(target)
      ? { action: "fresh", freeze: false, selected: selections, targetVersion: target }
      : { action: "not-applicable", freeze: false, selected: selections, targetVersion: target };
  }

  if (selections.some((selection) => selection.metadataConflict)) {
    return {
      action: "hold",
      freeze: true,
      reason: "installed-metadata-conflict",
      selected: selections,
      targetVersion: target,
    };
  }

  if (
    !isNative(target) &&
    selections.some((selection) => selection.version === undefined) &&
    selections.some(hasNativeEvidence)
  ) {
    return {
      action: "hold",
      freeze: true,
      reason: "selected-version-unresolved",
      selected: selections,
      targetVersion: target,
    };
  }

  if (selections.some((selection) => selection.version === undefined)) {
    return isNative(target)
      ? {
          action: "hold",
          freeze: true,
          reason: "selected-version-unresolved",
          selected: selections,
          targetVersion: target,
        }
      : { action: "not-applicable", freeze: false, selected: selections, targetVersion: target };
  }

  const resolvedSelections = selections.filter(
    (selection): selection is MatchedSelection & { version: Semver } =>
      selection.version !== undefined,
  );
  const versions = resolvedSelections.map((selection) => selection.version);
  const firstVersion = versions[0];
  if (!firstVersion) {
    return {
      action: "hold",
      freeze: true,
      reason: "selected-version-unresolved",
      selected: selections,
      targetVersion: target,
    };
  }
  const hasNativeSelection = versions.some((version) => isNative(version));

  if (!isNative(target)) {
    // An explicit pre-v5 manifest remains compatible with ordinary historical
    // migrations, but it must not downgrade a profile already on native v5+.
    if (!hasNativeSelection) {
      return {
        action: "not-applicable",
        freeze: false,
        selected: selections,
        targetVersion: target,
      };
    }
    if (
      versions.some((version) => !isNative(version)) ||
      versions.some((version) => !versionsEqual(version, firstVersion)) ||
      selections.length > 1
    ) {
      return {
        action: "hold",
        freeze: true,
        reason: "selected-versions-conflict",
        selected: selections,
        targetVersion: target,
      };
    }
    return { action: "native", freeze: true, selected: selections, targetVersion: target };
  }

  if (versions.some((version) => !isNative(version))) {
    return {
      action: "hold",
      freeze: true,
      reason: "selected-pre-v5",
      selected: selections,
      targetVersion: target,
    };
  }

  if (versions.some((version) => !versionsEqual(version, firstVersion))) {
    return {
      action: "hold",
      freeze: true,
      reason: "selected-versions-conflict",
      selected: selections,
      targetVersion: target,
    };
  }

  // Multiple identities are conservatively held even when their metadata says
  // v5+: a duplicate canonical/replacement selection needs an explicit policy
  // decision before dedupe can discard one of the entries.
  if (selections.length > 1) {
    return {
      action: "hold",
      freeze: true,
      reason: "selected-versions-conflict",
      selected: selections,
      targetVersion: target,
    };
  }

  return {
    action: "native",
    // A newer native pin is never implicitly downgraded to the packaged target.
    freeze: compareVersions(firstVersion, target) > 0,
    selected: selections,
    targetVersion: target,
  };
}

export function mcpAdapterCutoverNotice(decision: McpAdapterCutoverDecision): string | undefined {
  if (decision.action === "fresh") {
    return "MCP adapter: no selected mcporter; selecting v5 is a fresh component choice and does not assert project safety.";
  }
  if (decision.action !== "hold" || !decision.reason) return undefined;
  const reason =
    decision.reason === "selected-pre-v5"
      ? "selected adapter is pre-v5"
      : decision.reason === "selected-version-unresolved"
        ? "selected adapter version is unresolved"
        : decision.reason === "selected-versions-conflict"
          ? "selected adapter versions conflict"
          : decision.reason === "installed-metadata-conflict"
            ? "installed adapter metadata conflicts"
            : "target adapter version is unresolved";
  return `MCP adapter cutover held for mcporter: ${reason}.`;
}

function startupSelectionIsSafe(selection: MatchedSelection): boolean {
  if (selection.metadata.kind === "invalid") return false;

  const declared = exactSourceVersion(selection.source);
  const stableTag = stableTlhTagVersion(selection.source);
  const knownVersion = declared || stableTag;
  // A native exact source is only safe when the cache cannot silently supply a
  // conflicting legacy package to the SDK's existing-path fast path. Exact
  // legacy pins remain safe because they intentionally roll back to legacy.
  if (selection.metadataConflict && knownVersion && isNative(knownVersion)) return false;
  if (knownVersion) return true;

  const bounded = parseBoundedNpmSelector(selection.source);
  if (bounded) {
    return (
      selection.metadata.kind === "found" &&
      selection.metadata.version !== undefined &&
      versionSatisfiesBoundedNpmSelector(selection.metadata.version, bounded)
    );
  }

  if (!hasExplicitUnresolvedVersionSelector(selection.source)) {
    return selection.metadata.kind === "found" && selection.metadata.version !== undefined;
  }

  // The SDK does not fetch an existing user/project git checkout during
  // resource resolution. A verified warm checkout is therefore safe at either
  // version; unknown npm selectors still stay held.
  if (parseGitSource(selection.source)?.ref !== undefined) {
    return selection.metadata.kind === "found" && selection.metadata.version !== undefined;
  }
  return false;
}

/**
 * Return a sanitized cold-start refusal when the selected adapter could cause
 * the upstream package manager to resolve an unsafe or unknown version.
 */
export function mcpAdapterStartupGuardNotice(
  decision: McpAdapterCutoverDecision,
): string | undefined {
  if (decision.selected.some((selection) => !startupSelectionIsSafe(selection))) {
    return "MCP adapter launch held: the selected adapter version is not safely resolved for this profile or project; run `tlh update` or pin the adapter before retrying.";
  }
  return undefined;
}

class SettingsVerificationError extends Error {
  constructor(label: string, filePath: string) {
    super(
      `MCP adapter launch held: could not verify ${label} at ${filePath} (unreadable, broken link, not a regular file, or invalid settings JSON); repair that file before retrying.`,
    );
  }
}

export function readStartupJson(path: string, label: string): JsonObject {
  let status;
  try {
    status = lstatSync(path);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return {};
    throw new SettingsVerificationError(label, path);
  }
  try {
    if (status.isSymbolicLink()) status = statSync(path);
    if (!status.isFile()) throw new Error("not a regular file");
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isPlainObject(raw)) throw new Error("expected an object");
    if (raw.packages !== undefined && !Array.isArray(raw.packages)) {
      throw new Error("packages must be an array");
    }
    return raw;
  } catch {
    throw new SettingsVerificationError(label, path);
  }
}

function startupGuardArguments(args: readonly string[]): {
  agentDir: string;
  defaultsPath: string;
  cwd: string;
} {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (!flag?.startsWith("--")) throw new Error("invalid startup guard arguments");
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error("invalid startup guard arguments");
    values.set(flag, value);
    index += 1;
  }
  const agentDir = values.get("--agent-dir");
  const defaultsPath = values.get("--defaults");
  const cwd = values.get("--cwd");
  if (!agentDir || !defaultsPath || !cwd) throw new Error("missing startup guard arguments");
  return { agentDir, defaultsPath, cwd };
}

export function effectiveStartupDecisions(
  profileSettings: JsonObject,
  projectSettings: JsonObject,
  extension: DefaultExtensionEntry,
  agentDir: string,
  projectRoot: string,
  homeDir: string,
): McpAdapterCutoverDecision[] {
  const identities = new Set(defaultExtensionPackageIdentities(extension));
  const profilePackages = selectedPackages(profileSettings) || [];
  const projectPackages = selectedPackages(projectSettings) || [];
  const profileByIdentity = new Map<string, unknown>();
  for (const entry of profilePackages) {
    const identity = packageIdentity(entry);
    if (identity !== undefined && identities.has(identity) && !profileByIdentity.has(identity)) {
      profileByIdentity.set(identity, entry);
    }
  }
  const projectByIdentity = new Map<string, unknown>();
  for (const entry of projectPackages) {
    const identity = packageIdentity(entry);
    if (identity !== undefined && identities.has(identity)) {
      projectByIdentity.set(identity, entry);
    }
  }

  const overriddenProfileIdentities = new Set<string>();
  const effectiveProjectPackages: unknown[] = [];
  for (const [identity, entry] of projectByIdentity) {
    const isAutoloadDelta = isPlainObject(entry) && entry.autoload === false;
    if (isAutoloadDelta && profileByIdentity.has(identity)) continue;
    effectiveProjectPackages.push(entry);
    if (!isAutoloadDelta) overriddenProfileIdentities.add(identity);
  }

  const effectiveProfilePackages: unknown[] = [];
  for (const [identity, entry] of profileByIdentity) {
    if (!overriddenProfileIdentities.has(identity)) effectiveProfilePackages.push(entry);
  }
  const profileDecision = evaluateMcpAdapterCutover(
    { packages: effectiveProfilePackages },
    extension,
    { agentDir, homeDir },
  );
  const decisions = [profileDecision];
  if (effectiveProjectPackages.length > 0) {
    decisions.push(
      evaluateMcpAdapterCutover({ packages: effectiveProjectPackages }, extension, {
        agentDir: join(projectRoot, ".pi"),
        homeDir,
      }),
    );
  }
  return decisions;
}

function runStartupGuard(args: readonly string[]): number {
  try {
    const { agentDir, defaultsPath, cwd } = startupGuardArguments(args);
    const extension = readDefaultExtensions(defaultsPath).find(
      (entry) => entry.id === MCP_ADAPTER_CUTOVER_EXTENSION_ID,
    );
    if (!extension) throw new Error("missing MCP adapter default");

    const profileSettingsPath = resolve(agentDir, "settings.json");
    const profileSettings = readStartupJson(profileSettingsPath, "profile settings");
    const projectRoot = resolve(cwd);
    const projectSettingsPath = join(projectRoot, ".pi", "settings.json");
    const projectSettings = readStartupJson(projectSettingsPath, "project settings");
    const decisions = effectiveStartupDecisions(
      profileSettings,
      projectSettings,
      extension,
      agentDir,
      projectRoot,
      process.env.HOME || "",
    );
    const notice = decisions.map(mcpAdapterStartupGuardNotice).find((value) => value !== undefined);
    if (notice) {
      console.error(notice);
      return 1;
    }
    return 0;
  } catch (error) {
    if (error instanceof SettingsVerificationError) {
      console.error(error.message);
    } else {
      console.error(
        "MCP adapter launch held: the selected adapter could not be verified safely; run `tlh update` or pin the adapter before retrying.",
      );
    }
    return 1;
  }
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(process.argv[1]).href === import.meta.url;
  }
}

if (isMainModule() && process.argv[2] === "--startup-guard") {
  process.exitCode = runStartupGuard(process.argv.slice(3));
}

export function mcpAdapterMigrationFrozen(
  extension: DefaultExtensionEntry | undefined,
  decision: McpAdapterCutoverDecision | undefined,
): boolean {
  return extension?.id === MCP_ADAPTER_CUTOVER_EXTENSION_ID && decision?.freeze === true;
}

export function mcpAdapterPackageIdentities(
  extension: DefaultExtensionEntry | undefined,
): ReadonlySet<string> {
  if (!isMcpAdapterExtension(extension)) return new Set();
  return new Set(defaultExtensionPackageIdentities(extension));
}

export function mcpAdapterManagedIdentityPreservation(
  extension: DefaultExtensionEntry | undefined,
  decision: McpAdapterCutoverDecision | undefined,
  previousManagedIdentities: ReadonlySet<string>,
): ReadonlySet<string> {
  if (!mcpAdapterMigrationFrozen(extension, decision)) {
    return previousManagedIdentities;
  }
  const identities = mcpAdapterPackageIdentities(extension);
  const preserved = new Set(previousManagedIdentities);
  for (const identity of identities) {
    if (previousManagedIdentities.has(identity)) preserved.add(identity);
    else preserved.delete(identity);
  }
  return preserved;
}

export function cloneMcpAdapterEntries(
  settings: unknown,
  extension: DefaultExtensionEntry | undefined,
): unknown[] {
  if (!isPlainObject(settings) || !Array.isArray(settings.packages)) return [];
  const identities = mcpAdapterPackageIdentities(extension);
  return settings.packages
    .filter((entry) => {
      const identity = packageIdentity(entry);
      return identity !== undefined && identities.has(identity);
    })
    .map((entry) => cloneJson(entry));
}

export function sameMcpAdapterEntries(
  settings: unknown,
  extension: DefaultExtensionEntry | undefined,
  expected: readonly unknown[],
): boolean {
  return JSON.stringify(cloneMcpAdapterEntries(settings, extension)) === JSON.stringify(expected);
}

/**
 * For a held pre-v5 decision with exactly one plain-string exact npm pin of the
 * manifest identity below the legacy floor, return the replacement source.
 * Ownership (managed provenance / --force) is the caller's decision.
 */
export function mcpAdapterLegacyFloorSource(
  extension: DefaultExtensionEntry | undefined,
  decision: McpAdapterCutoverDecision | undefined,
  settings: unknown,
): { index: number; from: string; to: string; identity: string } | undefined {
  if (!isMcpAdapterExtension(extension)) return undefined;
  if (decision?.action !== "hold" || decision.reason !== "selected-pre-v5") return undefined;
  if (decision.selected.length !== 1) return undefined;
  const selection = decision.selected[0];
  const manifestIdentity = packageIdentity(extension.source);
  if (!selection || !manifestIdentity || selection.identity !== manifestIdentity) return undefined;
  if (!manifestIdentity.startsWith("npm:") || selection.versionSource !== "declared") {
    return undefined;
  }
  const version = selection.version;
  const floor = parseReleaseVersion(MCP_ADAPTER_LEGACY_PIN_FLOOR);
  if (!version || !floor || compareVersions(version, floor) >= 0) return undefined;
  const packages = selectedPackages(settings);
  const entry = packages?.[selection.index];
  // Plain strings only: object entries carry user filters we must not rewrite.
  if (typeof entry !== "string" || entry !== selection.source) return undefined;
  if (exactSourceVersion(entry) === undefined) return undefined;
  return {
    index: selection.index,
    from: entry,
    to: `${manifestIdentity}@${MCP_ADAPTER_LEGACY_PIN_FLOOR}`,
    identity: manifestIdentity,
  };
}

/**
 * True when a metadata-conflict hold is only an older TLH-managed v5+ pin or
 * install that install and full update can bring to the manifest version
 * (gh-1106). Never crosses from pre-v5 to v5 and never downgrades past the
 * manifest.
 */
export function mcpAdapterOlderPinRepairable(
  extension: DefaultExtensionEntry | undefined,
  decision: McpAdapterCutoverDecision | undefined,
  settings: unknown,
): boolean {
  if (!isMcpAdapterExtension(extension)) return false;
  if (decision?.action !== "hold" || decision.reason !== "installed-metadata-conflict") {
    return false;
  }
  const [selection, ...others] = decision.selected;
  const target = decision.targetVersion;
  const manifestIdentity = packageIdentity(extension.source);
  if (!selection || others.length > 0 || !target) return false;
  if (!manifestIdentity?.startsWith("npm:") || selection.identity !== manifestIdentity) {
    return false;
  }
  if (selection.versionSource !== "declared") return false;
  const installed = selection.metadata.kind === "found" ? selection.metadata.version : undefined;
  const repairable = (version: Semver | undefined): boolean =>
    version !== undefined && isNative(version) && compareVersions(version, target) <= 0;
  if (!repairable(selection.version) || !repairable(installed)) return false;
  // Object entries with any other key carry user filters or options.
  const entry = selectedPackages(settings)?.[selection.index];
  if (typeof entry !== "string") {
    if (!isPlainObject(entry) || Object.keys(entry).join() !== "source") return false;
  }
  if (
    disabledDefaultExtensionIds(settings, [extension]).has(extension.id) ||
    defaultExtensionPackageFilterDisables(settings, extension)
  ) {
    return false;
  }
  return readDefaultExtensionProvenance(settings).managedPackageIdentities.has(manifestIdentity);
}

export const MCP_CONFIG_NAME = "mcp.json";
export const MCP_ADAPTER_CONFIG_NAME = "mcp-adapter.json";
