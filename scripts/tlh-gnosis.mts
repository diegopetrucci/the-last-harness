#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";

import {
  assignOptionValue,
  backupPathWithTimestamp,
  expandHomePath,
  readJsonFile,
  resolveTlhAgentDir,
} from "./lib/tlh-install-utils.mjs";
import {
  commitSettings,
  SettingsConflictError,
  settingsSnapshotText,
  snapshotSettings,
} from "./lib/tlh-settings-cas.mjs";

const VALIDATION_TIMEOUT_MS = 5_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const DEFAULT_GNOSIS_REPO = "skorokithakis/gnosis";
const DEFAULT_GNOSIS_VERSION = "0.5.5";

interface CliArgs extends Record<string, unknown> {
  agentDir?: string;
  settings?: string;
  target?: string;
  gnosisRepo: string;
  gnosisVersion: string;
  command?: string;
  commandArgs: string[];
  dryRun: boolean;
  detail: boolean;
  quiet: boolean;
  help: boolean;
}

interface GnosisPlatform {
  os: "darwin" | "linux";
  arch: "arm64" | "amd64";
}

function usage(): string {
  return `Usage: tlh-gnosis.mjs <command>

Installer-internal helper for managing The Last Harness Gnosis integration.

Commands:
  install-managed      Install managed gn binary into the isolated profile (installer internal)
  configure-install    Ensure a usable gn binary is available for the isolated profile (installer internal)
  validate [path]      Validate a gnosis binary, or print the first valid candidate

Options:
  --agent-dir <dir>    Isolated Pi agent dir (default: ~/.the-last-harness/agent, or PI_CODING_AGENT_DIR)
  --settings <path>    Isolated settings file used to record the managed gn version (default: <agent-dir>/settings.json)
  --target <path>      Managed gn install target (default: <agent-dir>/bin/gn)
  --gnosis-repo <r>    Gnosis GitHub repo, owner/name (default: ${DEFAULT_GNOSIS_REPO})
  --gnosis-version <v> Gnosis version to install (default: ${DEFAULT_GNOSIS_VERSION})
  --detail             Print verbose/dry-run installer details
  --dry-run            Print intended changes without writing
  --quiet              Only print errors
  -h, --help           Show this help
`;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    agentDir: undefined,
    settings: undefined,
    target: undefined,
    gnosisRepo: process.env.TLH_GNOSIS_REPO || DEFAULT_GNOSIS_REPO,
    gnosisVersion: process.env.TLH_GNOSIS_VERSION || DEFAULT_GNOSIS_VERSION,
    command: undefined,
    commandArgs: [],
    dryRun: false,
    detail: false,
    quiet: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      args.help = true;
      continue;
    }
    if (arg === "--dry-run") {
      args.dryRun = true;
      continue;
    }
    if (arg === "--detail") {
      args.detail = true;
      continue;
    }
    if (arg === "--quiet") {
      args.quiet = true;
      continue;
    }
    const agentDirIndex = assignOptionValue(args, "agentDir", argv, index, "--agent-dir");
    if (agentDirIndex !== undefined) {
      index = agentDirIndex;
      continue;
    }
    const settingsIndex = assignOptionValue(args, "settings", argv, index, "--settings");
    if (settingsIndex !== undefined) {
      index = settingsIndex;
      continue;
    }
    const targetIndex = assignOptionValue(args, "target", argv, index, "--target");
    if (targetIndex !== undefined) {
      index = targetIndex;
      continue;
    }
    const repoIndex = assignOptionValue(args, "gnosisRepo", argv, index, "--gnosis-repo");
    if (repoIndex !== undefined) {
      index = repoIndex;
      continue;
    }
    const versionIndex = assignOptionValue(args, "gnosisVersion", argv, index, "--gnosis-version");
    if (versionIndex !== undefined) {
      index = versionIndex;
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

function candidateCommands(agentDir: string): string[] {
  const candidates = [join(agentDir, "bin", "gn"), "gn"];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of candidates) {
    const key = candidate === "gn" ? candidate : resolve(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

function validateGnosisCommand(command: string): boolean {
  for (const args of [
    ["help", "plan"],
    ["help", "review"],
  ] as const) {
    const result = spawnSync(command, args, { stdio: "ignore", timeout: VALIDATION_TIMEOUT_MS });
    if (result.error || result.status !== 0) return false;
  }
  return true;
}

function commandPath(command: string): string | undefined {
  const result = spawnSync("sh", ["-c", 'command -v -- "$1"', "sh", command], { encoding: "utf8" });
  if (result.error || result.status !== 0) return undefined;
  return result.stdout.trim().split(/\r?\n/)[0] || undefined;
}

function normalizeValidCandidate(candidate: string): string {
  if (candidate === "gn") return commandPath("gn") || candidate;
  return candidate;
}

function findValidGnosis(agentDir: string): string | undefined {
  for (const candidate of candidateCommands(agentDir)) {
    if (validateGnosisCommand(candidate)) return normalizeValidCandidate(candidate);
  }
  return undefined;
}

function managedGnosisTargetPath(args: CliArgs, agentDir: string): string {
  const agentRoot = resolve(expandHomePath(agentDir) ?? agentDir);
  return resolve(
    expandHomePath(args.target || join(agentRoot, "bin", "gn")) ?? join(agentRoot, "bin", "gn"),
  );
}

function findValidGnosisForConfigure(args: CliArgs, agentDir: string): string | undefined {
  const managedTarget = validateManagedGnosisTarget(args, agentDir);
  for (const candidate of [managedTarget, "gn"]) {
    if (validateGnosisCommand(candidate)) return normalizeValidCandidate(candidate);
  }
  return undefined;
}

function logStderr(args: CliArgs, message: string): void {
  if (!args.quiet) console.error(message);
}

function warnStderr(message: string): void {
  console.error(`warning: ${message}`);
}

function gnosisPlatform(): GnosisPlatform | undefined {
  let os: GnosisPlatform["os"];
  if (process.platform === "darwin") os = "darwin";
  else if (process.platform === "linux") os = "linux";
  else return undefined;

  let arch: GnosisPlatform["arch"];
  if (process.arch === "arm64") arch = "arm64";
  else if (process.arch === "x64") arch = "amd64";
  else return undefined;

  return { os, arch };
}

function unsupportedGnosisPlatformMessage(): string {
  return `Unsupported platform for managed Gnosis install: ${process.platform}/${process.arch}. Prebuilt gn binaries are only available for darwin/linux on x64/arm64.`;
}

async function fetchWithTimeout(url: string, options: RequestInit = {}): Promise<Response> {
  const response = await fetch(url, {
    ...options,
    headers: {
      "User-Agent": "tlh-gnosis-installer",
      ...options.headers,
    },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }
  return response;
}

async function resolveGnosisVersion(args: CliArgs): Promise<string> {
  if (args.gnosisVersion && args.gnosisVersion !== "latest") {
    return args.gnosisVersion.replace(/^v/, "");
  }

  const response = await fetchWithTimeout(`https://github.com/${args.gnosisRepo}/releases/latest`, {
    method: "HEAD",
    redirect: "follow",
  });
  const latestUrl = response.url || "";
  const version = latestUrl.split("/").pop()?.replace(/^v/, "");
  if (!version || version === "latest") {
    throw new Error("latest release redirect did not include a version");
  }
  return version;
}

async function downloadToFile(url: string, path: string): Promise<void> {
  const response = await fetchWithTimeout(url);
  const content = Buffer.from(await response.arrayBuffer());
  writeFileSync(path, content);
}

async function fetchText(url: string): Promise<string> {
  const response = await fetchWithTimeout(url);
  return response.text();
}

function sha256File(path: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(path));
  return hash.digest("hex");
}

function checksumForAsset(checksumsText: string, assetName: string): string | undefined {
  for (const line of checksumsText.split(/\r?\n/)) {
    const [checksum, filename] = line.trim().split(/\s+/);
    if (!checksum || !filename) continue;
    if (filename.replace(/^\.\//, "") === assetName) return checksum;
  }
  return undefined;
}

function verifyGnosisArchive(checksumsText: string, archivePath: string, assetName: string): void {
  const expected = checksumForAsset(checksumsText, assetName);
  if (!expected) {
    throw new Error(`Gnosis checksums did not include ${assetName}`);
  }
  const actual = sha256File(archivePath);
  if (actual !== expected) {
    throw new Error(`Gnosis checksum verification failed for ${assetName}`);
  }
}

function extractTarGzip(archivePath: string, extractDir: string): void {
  const result = spawnSync("tar", ["-xzf", archivePath, "-C", extractDir], { stdio: "ignore" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("failed to extract Gnosis release archive");
}

function findFileNamed(root: string, name: string): string | undefined {
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    const stats = statSync(path);
    if (stats.isDirectory()) {
      const found = findFileNamed(path, name);
      if (found) return found;
    } else if (stats.isFile() && entry === name) {
      return path;
    }
  }
  return undefined;
}

function resolvedManagedAgentDir(agentDir: string): string {
  return realpathForCompare(resolve(expandHomePath(agentDir) ?? agentDir));
}

function assertManagedGnosisTempPath(
  path: string,
  agentDir: string,
  label: string,
  {
    mustExist = false,
    expectDirectory = false,
    expectFile = false,
  }: { mustExist?: boolean; expectDirectory?: boolean; expectFile?: boolean } = {},
): void {
  const stats = lstatIfExists(path);
  if (!stats) {
    if (mustExist) {
      throw new Error(
        `Refusing to install managed Gnosis because temporary ${label} was not created: ${path}`,
      );
    }
  } else {
    if (stats.isSymbolicLink()) {
      throw new Error(
        `Refusing to install managed Gnosis through symlinked temporary ${label}: ${path}`,
      );
    }
    if (expectDirectory && !stats.isDirectory()) {
      throw new Error(
        `Refusing to install managed Gnosis because temporary ${label} is not a directory: ${path}`,
      );
    }
    if (expectFile && !stats.isFile()) {
      throw new Error(
        `Refusing to install managed Gnosis because temporary ${label} is not a file: ${path}`,
      );
    }
  }

  const resolvedAgentDir = resolvedManagedAgentDir(agentDir);
  const resolvedPath = stats ? realpathSync(path) : realpathForCompare(path);
  if (!isPathInsideOrEqual(resolvedPath, resolvedAgentDir)) {
    throw new Error(
      `Refusing to install managed Gnosis because temporary ${label} resolves outside the isolated tlh profile: ${path} (resolves to ${resolvedPath}; profile: ${resolvedAgentDir})`,
    );
  }
}

function createManagedGnosisTempTarget(
  args: CliArgs,
  agentDir: string,
  target: string,
): { tempDir: string; tempTarget: string } {
  validateManagedGnosisTarget(args, agentDir);
  const targetParent = dirname(target);
  mkdirSync(targetParent, { recursive: true });
  validateManagedGnosisTarget(args, agentDir);

  const tempDir = mkdtempSync(join(targetParent, ".tlh-gnosis-"));
  assertManagedGnosisTempPath(tempDir, agentDir, "install directory", {
    mustExist: true,
    expectDirectory: true,
  });

  const tempTarget = join(tempDir, "gn");
  assertManagedGnosisTempPath(tempTarget, agentDir, "binary", { mustExist: false });
  return { tempDir, tempTarget };
}

function copyFileExclusive(source: string, target: string, mode: number): void {
  let fd: number | undefined;
  try {
    const noFollowFlag = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    fd = openSync(
      target,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollowFlag,
      mode,
    );
    writeFileSync(fd, readFileSync(source));
    fchmodSync(fd, mode);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function installManagedGnosis(
  args: CliArgs,
  agentDir: string,
  resolvedVersion?: string,
): Promise<{ path: string; sha256?: string } | undefined> {
  const target = validateManagedGnosisTarget(args, agentDir);
  const platform = gnosisPlatform();
  if (!platform) throw new Error(unsupportedGnosisPlatformMessage());

  if (args.dryRun) {
    logStderr(args, `Would install Gnosis into isolated profile: ${target}`);
    const versionLabel =
      args.gnosisVersion === "latest"
        ? "latest compatible release"
        : `Gnosis ${args.gnosisVersion.replace(/^v/, "")}`;
    logStderr(args, `Would download ${versionLabel} from https://github.com/${args.gnosisRepo}`);
    return { path: target };
  }

  let version: string;
  try {
    version = resolvedVersion ?? (await resolveGnosisVersion(args));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnStderr(
      `could not resolve latest Gnosis release; install manually from https://github.com/${args.gnosisRepo} (${message})`,
    );
    return undefined;
  }

  const assetName = `gnosis_${version}_${platform.os}_${platform.arch}.tar.gz`;
  const url = `https://github.com/${args.gnosisRepo}/releases/download/v${version}/${assetName}`;
  let downloadTempDir: string | undefined;
  let installTempDir: string | undefined;
  let tempTarget: string | undefined;

  try {
    downloadTempDir = mkdtempSync(join(tmpdir(), "tlh-gnosis-"));
    const archivePath = join(downloadTempDir, "gnosis.tar.gz");
    const extractDir = join(downloadTempDir, "extract");
    mkdirSync(extractDir, { recursive: true });

    logStderr(args, `Installing Gnosis ${version} into isolated profile: ${target}`);
    const checksumsUrl = `https://github.com/${args.gnosisRepo}/releases/download/v${version}/checksums.txt`;
    // Fetch checksums concurrently with the archive; allSettled prevents an unhandled
    // rejection if one request fails while the other is still in flight. Archive errors
    // surface first, matching the previous sequential behavior.
    const [archiveResult, checksumsResult] = await Promise.allSettled([
      downloadToFile(url, archivePath),
      fetchText(checksumsUrl),
    ]);
    if (archiveResult.status === "rejected") throw archiveResult.reason;
    if (checksumsResult.status === "rejected") throw checksumsResult.reason;
    verifyGnosisArchive(checksumsResult.value, archivePath, assetName);
    extractTarGzip(archivePath, extractDir);

    const extracted = findFileNamed(extractDir, "gn");
    if (!extracted) throw new Error("Gnosis release archive did not contain a gn binary");

    ({ tempDir: installTempDir, tempTarget } = createManagedGnosisTempTarget(
      args,
      agentDir,
      target,
    ));
    copyFileExclusive(extracted, tempTarget, 0o755);
    assertManagedGnosisTempPath(tempTarget, agentDir, "binary", {
      mustExist: true,
      expectFile: true,
    });
    if (!validateGnosisCommand(tempTarget)) {
      throw new Error("downloaded Gnosis binary did not validate");
    }

    assertManagedGnosisTempPath(tempTarget, agentDir, "binary", {
      mustExist: true,
      expectFile: true,
    });
    // Hash the staged binary before another installer can replace the shared target.
    const sha256 = sha256File(tempTarget);
    const finalTarget = validateManagedGnosisTarget(args, agentDir);
    renameSync(tempTarget, finalTarget);
    return { path: finalTarget, sha256 };
  } catch (error) {
    if (tempTarget) rmSync(tempTarget, { force: true });
    const message = error instanceof Error ? error.message : String(error);
    warnStderr(message);
    return undefined;
  } finally {
    if (installTempDir) rmSync(installTempDir, { recursive: true, force: true });
    if (downloadTempDir) rmSync(downloadTempDir, { recursive: true, force: true });
  }
}

async function commandInstallManaged(args: CliArgs, agentDir: string): Promise<void> {
  const installed = await installManagedGnosis(args, agentDir);
  if (!installed) {
    process.exitCode = 1;
    return;
  }
  console.log(installed.path);
}

function realpathForCompare(path: string): string {
  // Managed binary install safety checks keep local path resolution to make symlink boundaries explicit.
  const resolved = resolve(path);
  if (existsSync(resolved)) return realpathSync(resolved);
  const parent = dirname(resolved);
  if (parent === resolved) return resolved;
  return join(realpathForCompare(parent), basename(resolved));
}

function isUnderNormalPiConfig(path: string): boolean {
  const normalPiRoot = realpathForCompare(join(homedir(), ".pi"));
  const resolvedPath = realpathForCompare(path);
  return resolvedPath === normalPiRoot || resolvedPath.startsWith(`${normalPiRoot}${sep}`);
}

function assertNotNormalPiPath(path: string, label: string): void {
  if (isUnderNormalPiConfig(path)) {
    throw new Error(
      `Refusing to modify normal Pi config from The Last Harness gnosis command (${label}): ${path}`,
    );
  }
}

function lstatIfExists(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error) {
      const code = error.code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    }
    throw error;
  }
}

function isPathInsideOrEqual(path: string, root: string): boolean {
  const relativePath = relative(root, path);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function assertManagedGnosisAgentDir(agentDir: string): void {
  const stats = lstatIfExists(agentDir);
  if (!stats) return;

  let directoryStats = stats;
  if (stats.isSymbolicLink()) {
    try {
      directoryStats = statSync(agentDir);
    } catch {
      throw new Error(
        `Refusing to install managed Gnosis because agent dir does not resolve to a directory: ${agentDir}`,
      );
    }
  }

  if (!directoryStats.isDirectory()) {
    throw new Error(
      `Refusing to install managed Gnosis because agent dir is not a directory: ${agentDir}`,
    );
  }
}

function assertNoSymlinkedManagedTargetParents(target: string, boundary: string): void {
  const parent = dirname(target);
  if (!isPathInsideOrEqual(parent, boundary)) return;

  const relativeParent = relative(boundary, parent);
  if (!relativeParent) return;

  let current = boundary;
  for (const part of relativeParent.split(sep).filter(Boolean)) {
    current = join(current, part);
    const stats = lstatIfExists(current);
    if (!stats) return;
    if (stats.isSymbolicLink()) {
      throw new Error(
        `Refusing to install managed Gnosis through symlinked target parent component: ${current}`,
      );
    }
    if (!stats.isDirectory()) {
      throw new Error(
        `Refusing to install managed Gnosis because target parent component is not a directory: ${current}`,
      );
    }
  }
}

function validateManagedGnosisTarget(args: CliArgs, agentDir: string): string {
  const agentRoot = resolve(expandHomePath(agentDir) ?? agentDir);
  const target = managedGnosisTargetPath(args, agentDir);

  assertNotNormalPiPath(agentRoot, "agent dir");
  assertNotNormalPiPath(target, "managed gn target");
  if (!isPathInsideOrEqual(target, agentRoot)) {
    throw new Error(
      `Refusing to install managed Gnosis outside the configured tlh profile path: ${target} (profile: ${agentRoot})`,
    );
  }
  assertManagedGnosisAgentDir(agentRoot);

  const targetStats = lstatIfExists(target);
  if (targetStats?.isSymbolicLink()) {
    throw new Error(`Refusing to install managed Gnosis over symlinked target file: ${target}`);
  }
  if (targetStats && !targetStats.isFile()) {
    throw new Error(`Refusing to install managed Gnosis over non-file target: ${target}`);
  }

  const resolvedAgentDir = realpathForCompare(agentRoot);
  assertNoSymlinkedManagedTargetParents(target, agentRoot);
  assertNoSymlinkedManagedTargetParents(target, resolvedAgentDir);

  const resolvedTarget = realpathForCompare(target);
  if (!isPathInsideOrEqual(resolvedTarget, resolvedAgentDir)) {
    throw new Error(
      `Refusing to install managed Gnosis outside the isolated tlh profile: ${target} (resolves to ${resolvedTarget}; profile: ${resolvedAgentDir})`,
    );
  }

  return target;
}

function detailLog(args: CliArgs, message: string): void {
  if (!args.quiet && args.detail) console.error(message);
}

function gnosisInstallSkippedByEnv(): boolean {
  const value = process.env.TLH_SKIP_GNOSIS_INSTALL;
  return value === "1" || value?.toLowerCase() === "true" || value?.toLowerCase() === "yes";
}

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function gnosisSettingsPath(args: CliArgs, agentDir: string): string {
  const settingsPath = resolve(
    expandHomePath(args.settings || join(agentDir, "settings.json")) ??
      join(agentDir, "settings.json"),
  );
  assertNotNormalPiPath(settingsPath, "settings");
  return settingsPath;
}

function readGnosisSettings(settingsPath: string): JsonObject {
  const settings = readJsonFile<unknown>(settingsPath, { missingValue: {} });
  if (!isJsonObject(settings)) {
    throw new Error(`Refusing to update settings because it is not a JSON object: ${settingsPath}`);
  }
  return settings;
}

function canReuseGnosis(settings: JsonObject, target: string, version: string): boolean {
  const tlh = settings.tlh;
  if (!isJsonObject(tlh) || !isJsonObject(tlh.gnosis)) return false;
  const { installedVersion, installedSha256 } = tlh.gnosis;
  return (
    installedVersion === version &&
    typeof installedSha256 === "string" &&
    lstatIfExists(target)?.isFile() === true &&
    sha256File(target) === installedSha256 &&
    validateGnosisCommand(target)
  );
}

const MAX_RECEIPT_CONFLICT_RETRIES = 2;

class GnosisReceiptConflictError extends Error {}

function applyGnosisVersionRecord(
  settingsPath: string,
  settings: JsonObject,
  version: string,
  sha256: string,
): void {
  if (settings.tlh !== undefined && !isJsonObject(settings.tlh)) {
    throw new Error(`Refusing to update settings because "tlh" is not an object: ${settingsPath}`);
  }
  const tlh: JsonObject = isJsonObject(settings.tlh) ? settings.tlh : {};
  if (tlh.gnosis !== undefined && !isJsonObject(tlh.gnosis)) {
    throw new Error(
      `Refusing to update settings because "tlh.gnosis" is not an object: ${settingsPath}`,
    );
  }
  const gnosis: JsonObject = isJsonObject(tlh.gnosis) ? tlh.gnosis : {};
  gnosis.installedVersion = version;
  gnosis.installedSha256 = sha256;
  tlh.gnosis = gnosis;
  settings.tlh = tlh;
}

/**
 * Record the installed version on FRESH settings: snapshot, apply only the
 * receipt, commit with compare-and-swap. Only a settings conflict is retried;
 * the (already completed) binary install is never repeated.
 */
function recordGnosisVersion(settingsPath: string, version: string, sha256: string): void {
  for (let attempt = 0; ; attempt++) {
    const snapshot = snapshotSettings(settingsPath);
    const text = settingsSnapshotText(snapshot);
    let settings: unknown = {};
    if (text !== undefined && text.trim()) {
      try {
        settings = JSON.parse(text);
      } catch {
        throw new Error(
          `Refusing to update settings because it is not valid JSON: ${settingsPath}`,
        );
      }
    }
    if (!isJsonObject(settings)) {
      throw new Error(
        `Refusing to update settings because it is not a JSON object: ${settingsPath}`,
      );
    }
    applyGnosisVersionRecord(settingsPath, settings, version, sha256);
    try {
      commitSettings(settingsPath, snapshot, `${JSON.stringify(settings, null, 2)}\n`, {
        backup:
          snapshot.state === "present"
            ? backupPathWithTimestamp(settingsPath, { marker: "tlh-gnosis" })
            : false,
        label: "settings",
      });
      return;
    } catch (error) {
      if (error instanceof SettingsConflictError) {
        if (attempt < MAX_RECEIPT_CONFLICT_RETRIES) continue;
        throw new GnosisReceiptConflictError(
          `settings kept changing while recording the Gnosis version (gave up after ${
            MAX_RECEIPT_CONFLICT_RETRIES + 1
          } attempts)`,
          { cause: error },
        );
      }
      throw error;
    }
  }
}

async function commandConfigureInstall(args: CliArgs, agentDir: string): Promise<void> {
  if (gnosisInstallSkippedByEnv()) {
    console.log("Gnosis integration: skipped (TLH_SKIP_GNOSIS_INSTALL is set)");
    return;
  }

  const managedTarget = validateManagedGnosisTarget(args, agentDir);
  const settingsPath = gnosisSettingsPath(args, agentDir);
  const settings = readGnosisSettings(settingsPath);

  const fallbackOrFail = (reason: string): void => {
    const fallback = findValidGnosisForConfigure(args, agentDir);
    if (fallback) {
      warnStderr(`${reason}; using existing Gnosis binary: ${fallback}`);
      console.log(`Gnosis integration: ready (${fallback})`);
      return;
    }
    process.stderr.write(
      "error: Gnosis managed install failed; cannot continue without a valid gn binary. Set TLH_SKIP_GNOSIS_INSTALL=1 to skip.\n",
    );
    process.exitCode = 1;
  };

  if (args.dryRun) {
    const requested = args.gnosisVersion.replace(/^v/, "");
    if (args.gnosisVersion !== "latest" && canReuseGnosis(settings, managedTarget, requested)) {
      detailLog(args, `Managed Gnosis ${requested} is already installed: ${managedTarget}`);
      console.log(`Gnosis integration: ready (${managedTarget})`);
      return;
    }
    if (!gnosisPlatform()) {
      const fallback = findValidGnosisForConfigure(args, agentDir);
      if (!fallback) throw new Error(unsupportedGnosisPlatformMessage());
      console.log(`Gnosis integration: ready (${fallback})`);
      return;
    }
    await installManagedGnosis(args, agentDir);
    console.log(`Gnosis integration: ready (${managedTarget})`);
    return;
  }

  // Throws on unsupported platforms; only fall back when a usable gn already exists.
  if (!gnosisPlatform() && !findValidGnosisForConfigure(args, agentDir)) {
    throw new Error(unsupportedGnosisPlatformMessage());
  }

  let version: string;
  try {
    version = await resolveGnosisVersion(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fallbackOrFail(`could not resolve Gnosis release (${message})`);
    return;
  }

  if (canReuseGnosis(settings, managedTarget, version)) {
    detailLog(args, `Managed Gnosis ${version} is already installed: ${managedTarget}`);
    console.log(`Gnosis integration: ready (${managedTarget})`);
    return;
  }

  const installed = gnosisPlatform()
    ? await installManagedGnosis(args, agentDir, version)
    : undefined;
  if (installed?.sha256) {
    try {
      recordGnosisVersion(settingsPath, version, installed.sha256);
    } catch (error) {
      if (error instanceof GnosisReceiptConflictError) {
        warnStderr(
          `managed Gnosis ${version} is installed at ${installed.path}, but the version was not recorded in ${settingsPath}: ${error.message}. ` +
            "Close running tlh sessions and rerun the installer/update: there is no receipt matching this version (an older receipt may exist), so the rerun may download and re-verify this Gnosis release again before recording it.",
        );
        process.exitCode = 1;
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      warnStderr(`could not record managed Gnosis version in settings (${message})`);
      process.exitCode = 1;
      return;
    }
    console.log(`Gnosis integration: ready (${installed.path})`);
    return;
  }

  fallbackOrFail("managed Gnosis install failed");
}

function commandValidate(agentDir: string, commandArgs: readonly string[]): void {
  const candidate = commandArgs[0];
  if (candidate) {
    if (!validateGnosisCommand(candidate)) {
      process.exitCode = 1;
      return;
    }
    console.log(candidate);
    return;
  }

  const valid = findValidGnosis(agentDir);
  if (!valid) {
    process.exitCode = 1;
    return;
  }
  console.log(valid);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.command) {
    console.log(usage());
    return;
  }

  const agentDir = resolve(resolveTlhAgentDir(args.agentDir));

  if (args.command === "validate") {
    commandValidate(agentDir, args.commandArgs);
    return;
  }
  if (args.command === "install-managed") {
    await commandInstallManaged(args, agentDir);
    return;
  }
  if (args.command === "configure-install") {
    await commandConfigureInstall(args, agentDir);
    return;
  }

  throw new Error(`Unknown command: ${args.command}`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`tlh-gnosis: ${message}`);
  process.exit(1);
});
