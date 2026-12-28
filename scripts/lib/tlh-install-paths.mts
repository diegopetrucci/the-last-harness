import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  renameSync,
  rmSync,
  rmdirSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

export interface InstallerPathConfig {
  agentDir: string;
  binDir?: string;
  wrapperPath?: string;
  wrapperName?: string;
  updateTrack?: string;
  settingsPath?: string;
}

/** Settings paths after the installer has resolved the profile. */
export type InstallerSettingsPaths = Required<
  Pick<InstallerPathConfig, "agentDir" | "settingsPath">
> & {
  homeDir: string;
  supportFilePaths: Record<string, string>;
};

export interface InstallerPathOptions {
  homeDir?: string;
  alreadyNormalized?: boolean;
  validUpdateTracks?: readonly string[];
}

export const DEFAULT_VALID_UPDATE_TRACKS = Object.freeze([
  "latest-release",
  "pinned-tag",
  "ref",
  "custom",
] as const);

export type UpdateTrack = (typeof DEFAULT_VALID_UPDATE_TRACKS)[number];

export function isValidUpdateTrack(value: string | undefined): value is UpdateTrack {
  return DEFAULT_VALID_UPDATE_TRACKS.some((track) => track === value);
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}

export const RUNTIME_COMPILE_CACHE = "node-compile-cache";
export const DEFAULT_WRAPPER_MARKER = "Managed by The Last Harness installer";

export function readManagedWrapperFile(path: string): string | undefined {
  try {
    // Never open FIFOs/devices (or symlinks to them): reading could block forever.
    if (!statSync(path).isFile()) return undefined;
    const source = readFileSync(path, "utf8");
    const line = source.split(/\r?\n/, 3)[2];
    return line === `# ${DEFAULT_WRAPPER_MARKER}` ? source : undefined;
  } catch {
    return undefined;
  }
}

export function isManagedWrapperFile(path: string): boolean {
  return readManagedWrapperFile(path) !== undefined;
}

export function stripTrailingSlashes(path: string): string {
  let result = String(path);
  while (result !== sep && result.endsWith(sep)) {
    result = result.slice(0, -1);
  }
  return result;
}

export function realpathForCompare(path: string): string {
  const resolved = resolve(path);
  if (existsSync(resolved)) return realpathSync.native(resolved);
  const parent = dirname(resolved);
  if (parent === resolved) return resolved;
  return join(realpathForCompare(parent), basename(resolved));
}

export function pathWithinOrEqual(root: string, child: string): boolean {
  const normalizedRoot = stripTrailingSlashes(root);
  const normalizedChild = stripTrailingSlashes(child);
  if (normalizedRoot === sep) return normalizedChild.startsWith(sep);
  return (
    normalizedChild === normalizedRoot || normalizedChild.startsWith(`${normalizedRoot}${sep}`)
  );
}

export function pathIsProtectedPiConfig(
  path: string,
  { homeDir = homedir(), alreadyNormalized = false }: InstallerPathOptions = {},
): boolean {
  const normalizedPath = alreadyNormalized ? stripTrailingSlashes(path) : realpathForCompare(path);
  const normalPiRoot = realpathForCompare(join(homeDir, ".pi"));
  const normalPiAgentRoot = realpathForCompare(join(homeDir, ".pi", "agent"));
  return (
    pathWithinOrEqual(normalPiRoot, normalizedPath) ||
    pathWithinOrEqual(normalPiAgentRoot, normalizedPath)
  );
}

export function validateInstallerTargets(
  config: InstallerPathConfig,
  {
    homeDir = homedir(),
    validUpdateTracks = DEFAULT_VALID_UPDATE_TRACKS,
  }: InstallerPathOptions = {},
): void {
  if (!config.wrapperName || !/^[A-Za-z0-9._-]+$/.test(config.wrapperName)) {
    throw new Error(
      "--wrapper-name must be a simple command name containing only letters, numbers, dot, underscore, or dash",
    );
  }
  if (!config.updateTrack || !validUpdateTracks.includes(config.updateTrack)) {
    throw new Error(`--track must be one of: ${validUpdateTracks.join(", ")}`);
  }
  if (!config.binDir || !config.wrapperPath) {
    throw new Error("installer target validation requires binDir and wrapperPath");
  }

  const normalizedAgent = realpathForCompare(config.agentDir);
  const normalizedBin = realpathForCompare(config.binDir);
  const normalizedWrapper = realpathForCompare(config.wrapperPath);
  if (pathIsProtectedPiConfig(normalizedAgent, { homeDir, alreadyNormalized: true })) {
    throw new Error(
      `refusing to place The Last Harness agent dir under normal Pi config root: ${config.agentDir}`,
    );
  }
  if (pathIsProtectedPiConfig(normalizedBin, { homeDir, alreadyNormalized: true })) {
    throw new Error(
      `refusing to place The Last Harness wrapper dir under normal Pi config root: ${config.binDir}`,
    );
  }
  if (pathIsProtectedPiConfig(normalizedWrapper, { homeDir, alreadyNormalized: true })) {
    throw new Error(
      `refusing to place The Last Harness wrapper under normal Pi config root: ${config.wrapperPath}`,
    );
  }
}

export function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

export function validateProfileRelativePath(
  relativePath: string,
  label = "TLH profile path",
): void {
  if (!relativePath || relativePath.startsWith("/") || relativePath.endsWith("/")) {
    throw new Error(`refusing unsafe ${label}: ${relativePath}`);
  }
  for (const component of relativePath.split("/")) {
    if (!component || component === "." || component === "..") {
      throw new Error(`refusing unsafe ${label}: ${relativePath}`);
    }
  }
}

export function assertProfilePathWithinAgent(
  config: InstallerPathConfig,
  path: string,
  label = "TLH profile path",
  { homeDir = homedir() }: InstallerPathOptions = {},
): void {
  const normalizedAgent = realpathForCompare(config.agentDir);
  const normalizedPath = realpathForCompare(path);
  if (!pathWithinOrEqual(normalizedAgent, normalizedPath)) {
    throw new Error(`refusing to write ${label} outside the isolated TLH profile: ${path}`);
  }
  if (pathIsProtectedPiConfig(normalizedPath, { homeDir, alreadyNormalized: true })) {
    throw new Error(`refusing to write ${label} under normal Pi config root: ${path}`);
  }
}

export function ensureSafeProfileDir(
  config: InstallerPathConfig,
  relativePath: string,
  label = "TLH profile directory",
  options: InstallerPathOptions = {},
): string {
  validateProfileRelativePath(relativePath, label);
  if (isSymlink(config.agentDir)) {
    throw new Error(
      `refusing to write ${label} through symlinked TLH profile path: ${config.agentDir}`,
    );
  }
  const root = realpathForCompare(config.agentDir);
  assertProfilePathWithinAgent(config, root, label, options);
  if (existsSync(root) && !lstatSync(root).isDirectory()) {
    throw new Error(
      `refusing to use non-directory TLH profile root for ${label}: ${config.agentDir}`,
    );
  }
  if (!existsSync(root)) mkdirSync(root, { recursive: true });

  let cursor = root;
  for (const component of relativePath.split("/")) {
    cursor = join(cursor, component);
    if (isSymlink(cursor)) {
      throw new Error(`refusing to write ${label} through symlinked TLH profile path: ${cursor}`);
    }
    if (existsSync(cursor) && !lstatSync(cursor).isDirectory()) {
      throw new Error(`refusing to use non-directory TLH profile path for ${label}: ${cursor}`);
    }
    if (!existsSync(cursor)) mkdirSync(cursor);
    assertProfilePathWithinAgent(config, cursor, label, options);
  }
  return cursor;
}

export function safeProfileFileTarget(
  config: InstallerPathConfig,
  relativePath: string,
  label = "TLH profile file",
  options: InstallerPathOptions = {},
): string {
  validateProfileRelativePath(relativePath, label);
  const parentSeparatorIndex = relativePath.lastIndexOf("/");
  if (parentSeparatorIndex < 1 || parentSeparatorIndex === relativePath.length - 1) {
    throw new Error(`refusing unsafe ${label}: ${relativePath}`);
  }
  const parentRelative = relativePath.slice(0, parentSeparatorIndex);
  const base = basename(relativePath);
  const parent = ensureSafeProfileDir(config, parentRelative, `${label} parent directory`, options);
  const target = join(parent, base);
  if (isSymlink(target)) {
    throw new Error(`refusing to replace symlinked ${label}: ${target}`);
  }
  if (existsSync(target) && !lstatSync(target).isFile()) {
    throw new Error(`refusing to replace non-file ${label}: ${target}`);
  }
  assertProfilePathWithinAgent(config, target, label, options);
  return target;
}

export function copySafeProfileFile(
  config: InstallerPathConfig,
  source: string,
  relativePath: string,
  label = "TLH profile file",
  options: InstallerPathOptions = {},
): void {
  const target = safeProfileFileTarget(config, relativePath, label, options);
  const tempDir = mkdtempSync(join(dirname(target), `.${basename(target)}.tmp.`));
  const tempTarget = join(tempDir, basename(target));
  try {
    copyFileSync(source, tempTarget);
    renameSync(tempTarget, target);
  } catch (error) {
    rmSync(tempTarget, { force: true });
    throw error;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function assertSafeSettingsTarget(
  config: InstallerPathConfig,
  options: InstallerPathOptions = {},
): void {
  if (!config.settingsPath) {
    throw new Error("installer settings target validation requires settingsPath");
  }
  const settingsDir = dirname(config.settingsPath);
  const settingsBase = basename(config.settingsPath);
  assertProfilePathWithinAgent(config, settingsDir, "Pi settings directory", options);
  if (isSymlink(config.settingsPath)) {
    throw new Error(
      `refusing to let Pi write through symlinked isolated settings file: ${config.settingsPath}`,
    );
  }
  if (existsSync(config.settingsPath) && !lstatSync(config.settingsPath).isFile()) {
    throw new Error(
      `refusing to let Pi replace non-file isolated settings path: ${config.settingsPath}`,
    );
  }
  assertProfilePathWithinAgent(config, config.settingsPath, "Pi settings file", options);
  if (existsSync(config.settingsPath) && lstatSync(config.settingsPath).nlink !== 1) {
    throw new Error(
      `refusing to let Pi mutate hard-linked isolated settings file: ${config.settingsPath}`,
    );
  }
  if (settingsBase !== "settings.json") {
    throw new Error(`unexpected Pi settings filename: ${config.settingsPath}`);
  }
}

export interface ProfileOperation {
  beginProfileWrites(): void;
  release(): void;
}

function listProcesses(): { pid: number; group: number; state: string }[] {
  // Slim containers have no ps.
  const lines = existsSync("/proc/self/stat")
    ? readdirSync("/proc").map((entry) => {
        try {
          const stat = readFileSync(join("/proc", entry, "stat"), "utf8");
          return stat.replace(/^(\d+) \(.*\) (\S) \d+ (\d+) .*$/s, "$1 $3 $2");
        } catch {
          return ""; // Not a process, or it exited in the meantime.
        }
      })
    : spawnSync("/bin/ps", ["-A", "-o", "pid,pgid,stat"], { encoding: "utf8" }).stdout?.split("\n");
  return (lines ?? []).flatMap((line) => {
    const [, pid, group, state] = /^\s*(\d+)\s+(\d+)\s+(\S)/.exec(line) ?? [];
    return state ? [{ pid: Number(pid), group: Number(group), state }] : [];
  });
}

// Takes a process ID, or a negated process group ID as kill() does. Only the
// kernel sees a whole group at once: a process can hand over to a new one while
// the list is read. But the kernel also counts processes that exited and were
// never collected, which a container without an init keeps forever. Every
// handover there leaves one more of them, so two equal lists rule it out.
function hasExited(target: number): boolean {
  try {
    process.kill(target, 0);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ESRCH") return true;
  }
  const list = () =>
    listProcesses().filter(({ pid, group }) => (target > 0 ? pid === target : group === -target));
  const [members, again] = [list(), list()];
  return (
    members.length > 0 &&
    members.every(({ state }) => state === "Z") &&
    isDeepStrictEqual(members, again)
  );
}

// Shared with uninstall.sh. Neither operation may erase the other one's
// lock, even when removing the whole runtime or replacing an agent tree.
export function acquireProfileOperation(agentDir: string): ProfileOperation {
  const root = dirname(resolve(agentDir));
  if (pathIsProtectedPiConfig(root) || pathIsProtectedPiConfig(agentDir))
    throw new Error("Cannot lock normal Pi config");
  mkdirSync(root, { recursive: true });
  const lock = join(root, ".tlh-profile-operation.lock");
  const host = Buffer.from(hostname()).toString("hex");
  // Children stay in this group when their parent exits. 0 means unknown.
  const group = listProcesses().find(({ pid }) => pid === process.pid)?.group ?? 0;
  const token = [host, process.pid, group, randomUUID()].join("-");
  let owner = join(lock, "staging-" + token);
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (!isErrnoException(error) || error.code !== "EEXIST") throw error;
    if (!recoverProfileOperation(lock, host))
      throw new Error(
        "Another TLH install, update or uninstall may be running. Check " +
          lock +
          " before retrying.",
      );
    mkdirSync(lock, { mode: 0o700 });
  }
  try {
    mkdirSync(owner);
  } catch (error) {
    rmdirSync(lock);
    throw error;
  }
  return {
    beginProfileWrites() {
      // A child writing the shared profile can outlive its parent. Switch
      // before spawning so that a crash leaves a token that waits for it.
      const writer = join(lock, "writer-" + token);
      renameSync(owner, writer);
      owner = writer;
    },
    release() {
      rmdirSync(owner);
      rmdirSync(lock);
    },
  };
}

// An interrupted operation on this host can be reclaimed: in staging once its
// process is gone, as a writer once its whole process group is. An uninstaller,
// unknown marker or unreadable process list always blocks. Only the contender
// that removes this exact unique owner name may remove the empty parent.
// uninstall.sh follows these rules too, but always waits for the group.
function recoverProfileOperation(lock: string, host: string): boolean {
  if (!lstatSync(lock).isDirectory()) return false;
  const entries = readdirSync(lock);
  if (entries.length !== 1) return false;
  const token = entries[0]!;
  // Group 1 is excluded because kill(-1) means every process.
  const match =
    /^(staging|writer)-([a-f0-9]+)-([1-9][0-9]*)-([2-9]|[1-9][0-9]+)-[a-f0-9-]{36}$/.exec(token);
  if (!match || match[2] !== host) return false;
  if (!hasExited(match[1] === "staging" ? Number(match[3]) : -Number(match[4]))) return false;
  rmdirSync(join(lock, token));
  rmdirSync(lock);
  return true;
}
