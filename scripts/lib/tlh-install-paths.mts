import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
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

function realpathIfPossible(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** The standalone recovery launcher mirrors this filter. See the parity test in tlh-update.test.mjs. */
export function sanitizedHelperPath(pathValue: string | undefined, agentDir: string): string {
  if (pathValue === undefined) return "";
  const cwd = resolve(process.cwd());
  const cwdRealpath = realpathIfPossible(cwd);
  const managedBin = resolve(agentDir, "bin");
  const managedBinRealpath = realpathIfPossible(managedBin);
  return String(pathValue)
    .split(delimiter)
    .filter((entry) => {
      if (!entry) return false;
      const resolvedEntry = resolve(entry);
      if (resolvedEntry === cwd || resolvedEntry === managedBin) return false;
      const entryRealpath = realpathIfPossible(resolvedEntry);
      if (entryRealpath && cwdRealpath && entryRealpath === cwdRealpath) return false;
      if (entryRealpath && managedBinRealpath && entryRealpath === managedBinRealpath) return false;
      return true;
    })
    .join(delimiter);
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

function listProcesses(): { pid: number; group: number; state: string; name: string }[] {
  // Slim containers have no ps.
  const lines = existsSync("/proc/self/stat")
    ? readdirSync("/proc").map((entry) => {
        try {
          const stat = readFileSync(join("/proc", entry, "stat"), "utf8");
          return stat.replace(/^(\d+) \((.*)\) (\S) \d+ (\d+) .*$/s, "$1 $4 $3 $2");
        } catch {
          return ""; // Not a process, or it exited in the meantime.
        }
      })
    : // ucomm is the executable's name, like comm on Linux; macOS comm is argv[0].
      spawnSync("/bin/ps", ["-A", "-o", "pid,pgid,stat,ucomm"], {
        encoding: "utf8",
      }).stdout?.split("\n");
  return (lines ?? []).flatMap((line) => {
    const [, pid, group, state, name = ""] =
      /^\s*(\d+)\s+(\d+)\s+(\S)\S*(?:\s+(.*?))?\s*$/s.exec(line) ?? [];
    return state ? [{ pid: Number(pid), group: Number(group), state, name }] : [];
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

/** A git process working in a checkout, or why that could not be ruled out. Neither means none. */
export interface GitProcessLookup {
  holder?: { pid: number; name: string };
  unknown?: string;
}

export interface GitLockIo<Config> {
  findGitProcess?: (targetDir: string) => GitProcessLookup;
  log?: (config: Config, message: string) => void;
  warn?: (message: string) => void;
}

// The lock files that stop an update when a killed git command leaves them behind.
const GIT_LOCK_FILES = ["index.lock", "config.lock", "HEAD.lock"];

/** Whether each process works inside the directory. A process that could not be read is left out. */
function processesWithin(directory: string, pids: number[]): Map<number, boolean> {
  const within = new Map<number, boolean>();
  // Slim containers have no lsof.
  if (existsSync("/proc/self/stat")) {
    const identity = (path: string) => {
      const { dev, ino } = statSync(path, { bigint: true });
      return `${dev}:${ino}`;
    };
    const wanted = identity(directory);
    for (const pid of pids) {
      // The text of the cwd link is a path in that process's mount namespace, so compare the
      // directories themselves, from the cwd up to the root, which is its own parent.
      try {
        let path = `/proc/${pid}/cwd`;
        let current = identity(path);
        let below: string | undefined;
        while (current !== wanted && current !== below) {
          below = current;
          path += "/..";
          current = identity(path);
        }
        within.set(pid, current === wanted);
      } catch (error) {
        // An exiting process gives up its cwd before it counts as a zombie, so it works nowhere.
        // stat can get ENOENT from a live one too (FUSE), but that one still has a readable link.
        // Anything else, such as another user's process, stays unread.
        if (!isErrnoException(error) || error.code !== "ENOENT") continue;
        try {
          readlinkSync(`/proc/${pid}/cwd`);
        } catch (linkError) {
          if (isErrnoException(linkError) && linkError.code === "ENOENT") within.set(pid, false);
        }
      }
    }
    return within;
  }
  // lsof exits 1 both when nothing matches and on errors, so only its output counts. In the C
  // locale it escapes every non-ASCII byte as \xNN, whatever the user's locale is. It can hang.
  const { error, stdout } = spawnSync(
    "/usr/sbin/lsof",
    ["-a", "-d", "cwd", "-Fpn", "-p", pids.join()],
    {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      timeout: 10_000,
      killSignal: "SIGKILL",
    },
  );
  if (error) return within;
  const root = realpathForCompare(directory);
  let pid = 0;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (!line.startsWith("n")) continue;
    const bytes = line
      .slice(1)
      .replace(/\\(\\|x[0-9a-f]{2})/g, (_, code: string) =>
        code === "\\" ? code : String.fromCharCode(Number.parseInt(code.slice(1), 16)),
      );
    const path = Buffer.from(bytes, "latin1").toString("utf8");
    // A path that lsof could not report faithfully does not exist under that name.
    if (existsSync(path)) within.set(pid, pathWithinOrEqual(root, realpathForCompare(path)));
  }
  return within;
}

// Linux names a process after the symlink that started it; exe is the file that runs.
function isGitProcess(pid: number, name: string): boolean {
  let executable = name;
  try {
    executable = basename(readlinkSync(`/proc/${pid}/exe`));
  } catch {
    // No /proc, or not ours to read.
  }
  return [name, executable].some((each) => each === "git" || each.startsWith("git-"));
}

function runningGitProcesses(): { pid: number; name: string }[] {
  const processes = listProcesses();
  if (!processes.some(({ pid }) => pid === process.pid)) {
    throw new Error("the process list could not be read");
  }
  return processes.filter(({ pid, name, state }) => state !== "Z" && isGitProcess(pid, name));
}

// Do not judge a lock by its age, or by who has it open: git commit holds index.lock for as long
// as its editor is open, and closes the file meanwhile. git commit's working directory stays in
// the worktree, even when it was started elsewhere with --git-dir and --work-tree. Not detected:
// git in another container or on another host sharing the profile whose processes cannot be seen
// here, the same files reached through a separate network or FUSE mount, commands that never enter
// the worktree, and a renamed copy of git.
function findGitProcessIn(targetDir: string): GitProcessLookup {
  try {
    const candidates = runningGitProcesses();
    if (candidates.length === 0) return {};
    const within = processesWithin(
      targetDir,
      candidates.map(({ pid }) => pid),
    );
    const holder = candidates.find(({ pid }) => within.get(pid));
    if (holder) return { holder };
    const unread = candidates.filter(({ pid }) => !within.has(pid));
    if (unread.length === 0) return {};
    // One that exited in the meantime holds nothing.
    const running = new Set(runningGitProcesses().map(({ pid }) => pid));
    const hidden = unread.find(({ pid }) => running.has(pid));
    return hidden
      ? {
          unknown: `the working directory of process ${hidden.pid} (${hidden.name}) could not be read`,
        }
      : {};
  } catch (error) {
    return { unknown: error instanceof Error ? error.message : String(error) };
  }
}

/** Undefined when there is nothing at the path. Empty for anything but a regular file. */
function lockIdentity(path: string): string | undefined {
  try {
    const stats = lstatSync(path, { bigint: true });
    return stats.isFile() ? `${stats.dev}:${stats.ino}:${stats.mtimeNs}` : "";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Delete the git locks that an interrupted command left in a managed checkout. The caller holds the
 * profile operation lock, so no other TLH install or update owns them. Another git command may, and
 * not every one can be seen (see findGitProcessIn).
 */
export function clearLeftoverGitLocks<Config extends { quiet?: boolean }>(
  config: Config,
  { targetDir, label, gitDir }: { targetDir: string; label: string; gitDir: string },
  io: GitLockIo<Config>,
): void {
  const warn = io.warn ?? ((message: string) => console.error(`warning: ${message}`));
  const keep = (path: string, reason: string) =>
    warn(
      `could not tell whether ${path} is a leftover git lock (${reason}); leaving it in place. To delete it safely, first make sure no git command is running in ${targetDir}`,
    );
  const locks: { path: string; identity: string }[] = [];
  for (const file of GIT_LOCK_FILES) {
    const path = join(gitDir, file);
    const identity = lockIdentity(path);
    if (identity) locks.push({ path, identity });
    else if (identity === "") keep(path, "it is not a regular file");
  }
  if (locks.length === 0) return;

  const { holder, unknown } = (io.findGitProcess ?? findGitProcessIn)(targetDir);
  if (holder) {
    throw new Error(
      `git is still working in ${label}: process ${holder.pid} (${holder.name}), with ${locks.map(({ path }) => path).join(", ")} in place. Let it finish, then rerun; no checkout changes were made`,
    );
  }
  for (const { path, identity } of locks) {
    if (unknown) {
      keep(path, unknown);
      continue;
    }
    const current = lockIdentity(path);
    if (current === undefined) continue;
    if (current !== identity) {
      keep(path, "it changed while being checked");
      continue;
    }
    unlinkSync(path);
    if (!config.quiet) io.log?.(config, `Removed a leftover git lock: ${path}`);
  }
}
