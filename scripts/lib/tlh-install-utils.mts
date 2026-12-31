import type { InstallerPathOptions } from "./tlh-install-paths.mjs";
import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, release } from "node:os";
import { join, relative } from "node:path";
import process from "node:process";

import {
  isValidUpdateTrack,
  pathIsProtectedPiConfig as pathIsInNormalPiConfig,
} from "./tlh-install-paths.mjs";

export const DEFAULT_REPO = "diegopetrucci/the-last-harness";
export const DEFAULT_GNOSIS_REPO = "skorokithakis/gnosis";
export const DEFAULT_GNOSIS_VERSION = "0.5.5";

export function gnosisInstallSkippedByEnv(env: NodeJS.ProcessEnv | undefined): boolean {
  return ["1", "true", "yes"].includes(env?.TLH_SKIP_GNOSIS_INSTALL?.toLowerCase() ?? "");
}

export function gnosisDefaults(env: NodeJS.ProcessEnv = process.env) {
  return {
    gnosisRepo: env.TLH_GNOSIS_REPO || DEFAULT_GNOSIS_REPO,
    gnosisVersion: env.TLH_GNOSIS_VERSION || DEFAULT_GNOSIS_VERSION,
  };
}

export function isOfficialMainRef(state: {
  repo: string;
  track: string;
  ref: string;
  packageSourceIsDefault: boolean;
}): boolean {
  return (
    state.repo === DEFAULT_REPO &&
    state.track === "ref" &&
    state.ref === "main" &&
    state.packageSourceIsDefault === true
  );
}

export function normalizedCommitSha(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const sha = value.trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
}

/** Install/update track inference accepts historical ref spellings beyond published vX.Y.Z releases. */
export function isPinnedTagRef(ref: string): boolean {
  return /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(ref);
}

export function validateUpdateTarget(repo: string, track: string, ref: string | undefined): void {
  if (!isValidUpdateTrack(track)) throw new Error("Unsupported update track: " + track);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))
    throw new Error("Unsupported GitHub repo value: " + repo);
  if ((track === "ref" || track === "pinned-tag") && !ref?.trim())
    throw new Error("The selected update track requires a ref.");
}

export function pinnedInstallerUrl(repo: string, ref: string): string {
  validateUpdateTarget(repo, "pinned-tag", ref);
  return (
    "https://github.com/" + repo + "/releases/download/" + encodeURIComponent(ref) + "/install.sh"
  );
}

// A release tag need not be semver. Check the same asset the updater will use.
export async function verifyPinnedInstaller(
  repo: string,
  ref: string,
  request: typeof fetch = fetch,
): Promise<void> {
  const url = pinnedInstallerUrl(repo, ref);
  const response = await request(url, { method: "HEAD", signal: AbortSignal.timeout(30000) });
  if (!response.ok)
    throw new Error(
      "Cannot verify pinned release installer (" +
        response.status +
        "): " +
        url +
        ". Use --track ref for branches.",
    );
}

export interface CommandEnvironment {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}
export interface SpawnCaptureOptions extends CommandEnvironment {
  allowFailure?: boolean;
}
export interface RunCommandOptions extends CommandEnvironment {
  displayArgs?: readonly string[];
}

interface JsonReadOptions<T> {
  missingValue?: T;
  emptyValue?: T;
}

interface ReadOptionValueMatch {
  flag: string;
  value: string;
  nextIndex: number;
}

interface ReadOptionValueOptions {
  requireEqualsValue?: boolean;
}

interface TlhPathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  preferTlhAgentDir?: boolean;
}

export function requiredValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index];
  if (!value || value.startsWith("-")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export function assignRequiredEqualsValue(
  target: Record<string, unknown>,
  key: string,
  value: string,
  flag: string,
): void {
  if (!value) throw new Error(`${flag} requires a value`);
  target[key] = value;
}

export function readOptionValue(
  argv: readonly string[],
  index: number,
  flags: string | readonly string[],
  { requireEqualsValue = false }: ReadOptionValueOptions = {},
): ReadOptionValueMatch | undefined {
  const arg = argv[index];
  if (typeof arg !== "string") return undefined;
  for (const flag of Array.isArray(flags) ? flags : [flags]) {
    if (arg === flag) {
      return { flag, value: requiredValue(argv, index + 1, arg), nextIndex: index + 1 };
    }
    const prefix = `${flag}=`;
    if (!arg.startsWith(prefix)) continue;
    const value = arg.slice(prefix.length);
    if (requireEqualsValue && !value) throw new Error(`${flag} requires a value`);
    return { flag, value, nextIndex: index };
  }
  return undefined;
}

export function assignOptionValue(
  target: Record<string, unknown>,
  key: string,
  argv: readonly string[],
  index: number,
  flags: string | readonly string[],
  options: ReadOptionValueOptions = {},
): number | undefined {
  const match = readOptionValue(argv, index, flags, options);
  if (!match) return undefined;
  target[key] = match.value;
  return match.nextIndex;
}

export function expandHomePath(
  path: string | undefined,
  { homeDir = homedir() }: TlhPathOptions = {},
): string | undefined {
  if (typeof path !== "string") return path;
  if (path === "~") return homeDir;
  if (path.startsWith("~/")) return join(homeDir, path.slice(2));
  return path;
}

function firstConfiguredValue(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

export function defaultTlhAgentDir(
  env: NodeJS.ProcessEnv = process.env,
  { homeDir = homedir(), preferTlhAgentDir = false }: TlhPathOptions = {},
): string {
  const configured = preferTlhAgentDir
    ? firstConfiguredValue(env.TLH_AGENT_DIR, env.PI_CODING_AGENT_DIR)
    : firstConfiguredValue(env.PI_CODING_AGENT_DIR, env.TLH_AGENT_DIR);
  return (
    expandHomePath(configured || join(homeDir, ".the-last-harness", "agent"), { homeDir }) ||
    join(homeDir, ".the-last-harness", "agent")
  );
}

export function resolveTlhAgentDir(
  agentDir: string | undefined,
  options: TlhPathOptions = {},
): string {
  return (
    expandHomePath(agentDir || defaultTlhAgentDir(options.env, options), options) ||
    defaultTlhAgentDir(options.env, options)
  );
}

export function defaultTlhSettingsPath({
  agentDir,
  env = process.env,
  homeDir = homedir(),
  preferTlhAgentDir = false,
}: TlhPathOptions & { agentDir?: string } = {}): string {
  return join(resolveTlhAgentDir(agentDir, { env, homeDir, preferTlhAgentDir }), "settings.json");
}

export function defaultTlhKeybindingsPath({
  agentDir,
  env = process.env,
  homeDir = homedir(),
  preferTlhAgentDir = false,
}: TlhPathOptions & { agentDir?: string } = {}): string {
  return join(
    resolveTlhAgentDir(agentDir, { env, homeDir, preferTlhAgentDir }),
    "keybindings.json",
  );
}

export function defaultTlhBinDir(
  env: NodeJS.ProcessEnv = process.env,
  { homeDir = homedir() }: TlhPathOptions = {},
): string {
  return (
    expandHomePath(env.TLH_BIN_DIR || join(homeDir, ".local", "bin"), { homeDir }) ||
    join(homeDir, ".local", "bin")
  );
}

export function readJsonFile<T = unknown>(
  path: string,
  { missingValue, emptyValue = {} as T }: JsonReadOptions<T> = {},
): T {
  if (!existsSync(path)) {
    if (missingValue !== undefined) return missingValue;
    throw new Error(`File does not exist: ${path}`);
  }
  const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  if (!raw.trim()) return emptyValue;
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new Error(invalidJsonMessage(path, raw, error));
  }
}

/**
 * Fixed diagnostic for unparsable JSON. V8 parser messages can quote the input
 * (settings may hold secrets), so only the path and, when derivable, the
 * line/column are reported. The original error is deliberately not attached.
 */
export function invalidJsonMessage(path: string, text: string, error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  let line: number | undefined;
  let column: number | undefined;
  // Only V8's genuine trailing location suffix; the message may quote input earlier.
  const lineColumn = /\(line (\d+) column (\d+)\)$/.exec(message);
  const position = /in JSON at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(message);
  if (lineColumn) {
    line = Number(lineColumn[1]);
    column = Number(lineColumn[2]);
  } else if (position) {
    const before = text.slice(0, Number(position[1]));
    line = before.split("\n").length;
    column = before.length - before.lastIndexOf("\n");
  }
  const where =
    line !== undefined && column !== undefined ? ` (line ${line}, column ${column})` : "";
  return `Invalid JSON in ${path}: file is not valid JSON${where}`;
}

/**
 * Parse Pi's configured package-manager command with the same validation used
 * by installer package cleanup. An absent or empty setting means the default
 * npm command; malformed settings fail closed instead of silently falling
 * back to a different package manager.
 */
export function configuredNpmCommand(settings: unknown): string[] | undefined {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return undefined;
  const value = (settings as Record<string, unknown>).npmCommand;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error("invalid npmCommand in isolated settings: expected an array of strings");
  }
  if (value.length === 0) return undefined;
  if (!value[0]) {
    throw new Error(
      "invalid npmCommand in isolated settings: first entry must be a non-empty command",
    );
  }
  return [...value];
}

export function readConfiguredNpmCommand(settingsPath: string): string[] | undefined {
  if (!settingsPath || !existsSync(settingsPath)) return undefined;
  return configuredNpmCommand(readJsonFile(settingsPath));
}

function throwSymlinkedBackupSource(path: string, label: string): never {
  throw new Error(`refusing to back up symlinked ${label} source: ${path}`);
}

function throwNonRegularBackupSource(path: string, label: string): never {
  throw new Error(`refusing to back up non-regular ${label} source: ${path}`);
}

function validateBackupSourcePathStats(
  stats: { isSymbolicLink(): boolean; isFile(): boolean },
  path: string,
  label: string,
): void {
  if (stats.isSymbolicLink()) throwSymlinkedBackupSource(path, label);
  if (!stats.isFile()) throwNonRegularBackupSource(path, label);
}

function sameBackupSourceIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export function readRegularFileForBackup(
  path: string,
  label: string,
): { content: Buffer; mode: number } {
  const before = lstatSync(path, { bigint: true });
  validateBackupSourcePathStats(before, path, label);
  // A FIFO can replace the file between lstat and open, before we can check the descriptor.
  const openFlags =
    constants.O_RDONLY |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0) |
    (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);
  let fd: number | undefined;
  try {
    try {
      fd = openSync(path, openFlags);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ELOOP")
        throwSymlinkedBackupSource(path, label);
      try {
        validateBackupSourcePathStats(lstatSync(path), path, label);
      } catch (pathError) {
        if ((pathError as NodeJS.ErrnoException)?.code !== "ENOENT") throw pathError;
      }
      throw error;
    }

    const openedStats = fstatSync(fd, { bigint: true });
    if (!openedStats.isFile()) throwNonRegularBackupSource(path, label);

    const pathStats = lstatSync(path, { bigint: true });
    validateBackupSourcePathStats(pathStats, path, label);
    if (
      !sameBackupSourceIdentity(before, openedStats) ||
      !sameBackupSourceIdentity(openedStats, pathStats)
    ) {
      throw new Error(`refusing to back up changed ${label} source during read: ${path}`);
    }

    return {
      content: readFileSync(fd),
      mode: Number(openedStats.mode & 0o777n),
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function shellQuote(value: unknown): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function shellWord(value: unknown): string {
  const text = String(value);
  if (/^[A-Za-z0-9_/:.,@%+=-]+$/.test(text)) return text;
  return shellQuote(text);
}

export function renderShellWords(values: Iterable<unknown>): string {
  return [...values].map(shellWord).join(" ");
}

export function backupTimestampSuffix(
  date = new Date(),
  { includeMilliseconds = true }: { includeMilliseconds?: boolean } = {},
): string {
  const iso = date.toISOString();
  if (includeMilliseconds) return iso.replace(/[:.]/g, "-");
  return iso.replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-");
}

export function backupPathWithTimestamp(
  path: string,
  {
    marker = "",
    date = new Date(),
    includeMilliseconds = true,
  }: {
    marker?: string;
    date?: Date;
    includeMilliseconds?: boolean;
  } = {},
): string {
  const markerText = marker ? `-${marker}` : "";
  return `${path}.backup${markerText}-${backupTimestampSuffix(date, { includeMilliseconds })}`;
}

// ---------------------------------------------------------------------------
// Backup-retention helpers (pure / deterministic)
// ---------------------------------------------------------------------------

function isValidBackupCalendarDate(datePart: string): boolean {
  const year = Number(datePart.slice(0, 4));
  const month = Number(datePart.slice(5, 7));
  const day = Number(datePart.slice(8, 10));
  if (month < 1 || month > 12 || day < 1) return false;

  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthLengths = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= monthLengths[month - 1];
}

/**
 * Parse the ISO-8601-derived timestamp embedded in a backup filename produced
 * by backupPathWithTimestamp. Handles all four naming variants:
 *   <base>.backup-<YYYY-MM-DDTHH-MM-SS-mmmZ>          (no marker, with ms)
 *   <base>.backup-<YYYY-MM-DDTHH-MM-SSZ>              (no marker, no ms)
 *   <base>.backup-<marker>-<YYYY-MM-DDTHH-MM-SS-mmmZ> (marker, with ms)
 *   <base>.backup-<marker>-<YYYY-MM-DDTHH-MM-SSZ>     (marker, no ms)
 *
 * Returns undefined when no recognisable timestamp is found or parsing fails.
 */
export function parseBackupTimestamp(filename: string): Date | undefined {
  // The timestamp always appears at the end of the filename and matches the
  // pattern produced by backupTimestampSuffix: YYYY-MM-DDTHH-MM-SS[-mmmZ|Z].
  const match = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?Z$/.exec(filename);
  if (!match) return undefined;
  const [, datePart, hh, mm, ss, ms] = match;
  if (!isValidBackupCalendarDate(datePart)) return undefined;
  const iso = ms ? `${datePart}T${hh}:${mm}:${ss}.${ms}Z` : `${datePart}T${hh}:${mm}:${ss}Z`;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return date;
}

/**
 * The exact marker strings that TLH produces via backupPathWithTimestamp.
 * Any marker not in this set belongs to a user-created or third-party file
 * and must never be selected for automatic cleanup.
 */
const TLH_BACKUP_MARKERS = new Set(["", "tlh-tickets", "tlh-defaults", "before-install"]);

/** Timestamp suffix pattern produced by backupTimestampSuffix (full-string match). */
const BACKUP_TIMESTAMP_FULL = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z$/;

/**
 * Returns true only when `filename` is an exact TLH-owned backup for `baseName`:
 *   `<baseName>.backup-<timestamp>`               (empty/no marker)
 *   `<baseName>.backup-<knownMarker>-<timestamp>`  (named marker)
 *
 * Ownership requires **both**:
 *   1. The timestamp occupies the exact expected position with the correct shape
 *      (guaranteed by BACKUP_TIMESTAMP_FULL – shape-only regex anchored to the
 *      full suffix so no marker prefix can bleed into the match).
 *   2. The timestamp is semantically valid (i.e. parseBackupTimestamp returns a
 *      Date, ruling out impossible calendar values like month 99).
 *
 * A file with any other marker segment – e.g.
 *   `settings.json.backup-my-personal-copy-2026-07-11T17-01-16-155Z`
 * – returns false and must not be touched by stale-backup cleanup.
 */
export function isTlhOwnedBackupFilename(filename: string, baseName: string): boolean {
  const backupPrefix = `${baseName}.backup-`;
  if (!filename.startsWith(backupPrefix)) return false;
  const rest = filename.slice(backupPrefix.length); // everything after "<baseName>.backup-"

  for (const marker of TLH_BACKUP_MARKERS) {
    const markerPrefix = marker ? `${marker}-` : "";
    if (rest.startsWith(markerPrefix)) {
      const tsPart = rest.slice(markerPrefix.length);
      if (BACKUP_TIMESTAMP_FULL.test(tsPart) && parseBackupTimestamp(filename) !== undefined)
        return true;
    }
  }
  return false;
}

interface SelectExpiredBackupsOptions {
  /** Maximum age in ms before a backup becomes eligible for deletion.
   *  Default: 28 days. */
  maxAgeMs?: number;
  /** Always retain at least this many of the newest backups regardless of age.
   *  Default: 2. */
  keepNewest?: number;
  /** Reference point for age calculation (injectable for determinism). */
  now?: Date;
  /**
   * Per-file mtime fallback (epoch ms) used when the filename timestamp cannot
   * be parsed. Return undefined to treat the file as maximally recent (age = 0).
   */
  mtimeFallback?: (filename: string) => number | undefined;
}

/**
 * Given a list of backup-filename candidates, return the subset that should be
 * deleted according to the retention policy:
 *
 *   1. Sort candidates newest-first by effective timestamp.
 *   2. Always retain the newest `keepNewest` files regardless of age.
 *   3. Of the remaining files, mark those strictly older than `maxAgeMs` for
 *      deletion.
 *
 * This function is pure and performs no filesystem I/O.
 */
export function selectExpiredBackups(
  candidates: readonly string[],
  {
    maxAgeMs = 28 * 24 * 60 * 60 * 1000,
    keepNewest = 2,
    now = new Date(),
    mtimeFallback,
  }: SelectExpiredBackupsOptions = {},
): string[] {
  if (candidates.length === 0) return [];

  const nowMs = now.getTime();

  type Candidate = { filename: string; ts: number };
  const withTimestamps: Candidate[] = candidates.map((filename) => {
    const parsed = parseBackupTimestamp(filename);
    if (parsed !== undefined) return { filename, ts: parsed.getTime() };
    // Fall back to the caller-supplied mtime, or treat as age 0 (very new)
    // so that files with unknown provenance are not accidentally deleted.
    const mtime = mtimeFallback?.(filename);
    return { filename, ts: mtime !== undefined ? mtime : nowMs };
  });

  // Sort newest-first so keepNewest is a simple prefix guard.
  withTimestamps.sort((a, b) => b.ts - a.ts);

  const toDelete: string[] = [];
  for (let i = 0; i < withTimestamps.length; i++) {
    if (i < keepNewest) continue; // unconditionally retained
    const ageMs = nowMs - withTimestamps[i].ts;
    if (ageMs > maxAgeMs) {
      toDelete.push(withTimestamps[i].filename);
    }
  }
  return toDelete;
}

export { pathIsInNormalPiConfig };

export function assertNotInNormalPiConfig(
  path: string,
  message: string | ((path: string) => string),
  options: Pick<InstallerPathOptions, "homeDir" | "alreadyNormalized"> = {},
): void {
  if (!pathIsInNormalPiConfig(path, options)) return;
  throw new Error(typeof message === "function" ? message(path) : message);
}

export function outputLines(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line: string) => line.trim())
    .filter(Boolean);
}

/**
 * Digest of a directory: its mode and the names, modes and contents below it, for this OS release and
 * the ABI of this Node. After an upgrade of either, compiled files may have to be built again. Links
 * count as links: the recursive mode of readdirSync would follow them out of the directory.
 */
export function directoryDigest(root: string): string | undefined {
  const { platform, arch, versions } = process;
  const hash = createHash("sha256").update(`${platform}-${arch}-${release()}-${versions.modules}`);
  try {
    const paths = [root];
    const collect = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        paths.push(path);
        if (entry.isDirectory()) collect(path);
      }
    };
    collect(root);
    for (const path of paths.sort()) {
      const stats = lstatSync(path);
      let content: string | Buffer = "";
      if (stats.isSymbolicLink()) content = readlinkSync(path);
      else if (stats.isFile()) content = readFileSync(path);
      hash.update(`\0${relative(root, path)}\0${stats.mode}\0${content.length}\0`).update(content);
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

// Keep in sync with TLH_MIN_NODE_VERSIONS in install.sh.
// Ordered per-line minimums: every entry except the last is bounded to its own
// major; the last is an open floor.
export const MIN_NODE_VERSIONS = ["24.24.0", "26.15.1"] as const;
export const NODE_REQUIREMENT_TEXT = "Node.js >=24.24.0 <25 or >=26.15.1";

// Trim surrounding whitespace and strip one leading "v". Keep in sync with
// normalize_node_version_stage0 in install.sh.
export function normalizeNodeVersion(version: string | number | undefined): string {
  return String(version ?? "")
    .trim()
    .replace(/^v/, "");
}

// Only exact MAJOR.MINOR.PATCH release versions parse; prereleases and trailing
// text return null.
export function parseNodeVersion(version: string | number | undefined): number[] | null {
  const match = normalizeNodeVersion(version).match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return null;
  return match.slice(1).map((part) => Number.parseInt(part, 10));
}

export function isNodePrereleaseVersion(version: string | number | undefined): boolean {
  return /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/.test(normalizeNodeVersion(version));
}

export function compareVersionTriplets(
  currentVersion: string | number | undefined,
  expectedVersion: string | number | undefined,
): number | null {
  const current = parseNodeVersion(currentVersion);
  const expected = parseNodeVersion(expectedVersion);
  if (!current || !expected) return null;
  for (let index = 0; index < expected.length; index += 1) {
    if (current[index] > expected[index]) return 1;
    if (current[index] < expected[index]) return -1;
  }
  return 0;
}

export function nodeVersionMeetsMinimum(
  currentVersion: string | number | undefined,
  minimumVersions: readonly string[] = MIN_NODE_VERSIONS,
): boolean {
  const current = parseNodeVersion(currentVersion);
  if (!current) return false;
  return minimumVersions.some((minimumVersion, index) => {
    const minimum = parseNodeVersion(minimumVersion);
    if (!minimum) return false;
    const isLast = index === minimumVersions.length - 1;
    if (!isLast && current[0] !== minimum[0]) return false;
    const comparison = compareVersionTriplets(currentVersion, minimumVersion);
    return comparison !== null && comparison >= 0;
  });
}

export function formatNodeVersion(version: string | number | undefined): string {
  const text = normalizeNodeVersion(version);
  return text ? `v${text}` : "unknown";
}

export function assertSupportedNodeRuntime(currentVersion = process.versions.node): void {
  if (!parseNodeVersion(currentVersion) && !isNodePrereleaseVersion(currentVersion)) {
    throw new Error(
      `unable to determine Node.js version; The Last Harness requires ${NODE_REQUIREMENT_TEXT}.`,
    );
  }
  if (!nodeVersionMeetsMinimum(currentVersion)) {
    throw new Error(
      `${NODE_REQUIREMENT_TEXT} is required (found ${formatNodeVersion(currentVersion)}). Install or upgrade Node.js, then rerun the installer.`,
    );
  }
}

const DOWNLOAD_TIMEOUT_MS = 30_000;
export async function fetchHelperAsset(
  userAgent: string,
  url: string,
  options: RequestInit = {},
): Promise<Response> {
  const response = await fetch(url, {
    ...options,
    headers: {
      "User-Agent": userAgent,
      ...options.headers,
    },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }
  return response;
}

export async function downloadHelperAsset(
  userAgent: string,
  url: string,
  path: string,
): Promise<void> {
  const response = await fetchHelperAsset(userAgent, url);
  const content = Buffer.from(await response.arrayBuffer());
  writeFileSync(path, content);
}

export function sha256File(path: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(path));
  return hash.digest("hex");
}
