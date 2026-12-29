/**
 * tlh-install-runtime — staged npm-ci runtime provisioning for the TLH private Pi runtime.
 *
 * Replaces the old `npm install -g --prefix` approach with a lockfile-pinned staged swap:
 *   1. Copy config/pi-runtime/{package.json,package-lock.json} into a staging dir.
 *   2. Run `npm ci --ignore-scripts --no-audit --no-fund` there.
 *   3. Validate the staged bin before the swap.
 *   4. Atomically swap: rename old lib aside, rename staging → lib, (re)create bin/pi symlink.
 *   5. Revalidate bin/pi, then remove the old lib.
 *   6. On failure, restore the previous runtime unless another writer replaced it.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { hostname as osHostname } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import process from "node:process";

// ---------------------------------------------------------------------------
// Exported constants (used by uninstall and stale-dir cleanup)
// ---------------------------------------------------------------------------

// Ownership marker file written into the runtime prefix by TLH on every
// successful provision/repair/reuse.  Authoritative ownership carrier; written
// ONLY under a pristine/empty prefix (origin='created') or provenance-gated
// migration (origin='migrated').  Uninstall tooling must check this file before
// removing the runtime prefix.
//
// Marker contract (for uninstall.sh and tooling to mirror):
//   File   : <runtime>/.tlh-runtime-owned
//   Format : JSON { schemaVersion, packageName, runtimeAbsPath, origin }
//   schemaVersion  : 1
//   packageName    : "@earendil-works/pi-coding-agent"
//   runtimeAbsPath : realpath of the runtime prefix at write time
//   origin         : "created" (prefix was pristine/empty)
//                  | "migrated" (provenance-gated: piInstalledByTlh=true in install-state)
export const RUNTIME_MARKER_FILENAME = ".tlh-runtime-owned";
export const RUNTIME_MARKER_SCHEMA_VERSION = 1;
export const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
export function runtimeDirForAgent(agentDir: string): string {
  return join(dirname(agentDir), "runtime");
}

export function runtimePiPath(prefix: string): string {
  return join(prefix, "bin", "pi");
}

export function runtimePiPathForAgent(agentDir: string): string {
  return runtimePiPath(runtimeDirForAgent(agentDir));
}

export type RuntimeMarkerOrigin = "created" | "migrated";

interface RuntimeMarker {
  origin: RuntimeMarkerOrigin;
  packageName: string;
  runtimeAbsPath: string;
}

/** Installer and doctor require a valid marker bound to this exact private runtime.
 * Uninstall additionally requires the installer's exact serialization before deleting files. */
export function readRuntimeMarker(prefix: string): RuntimeMarker | null {
  const markerFile = join(prefix, RUNTIME_MARKER_FILENAME);
  try {
    if (!lstatSync(prefix).isDirectory() || !lstatSync(markerFile).isFile()) return null;
    const data = JSON.parse(readFileSync(markerFile, "utf8"));
    if (typeof data !== "object" || data === null) return null;
    if (data.schemaVersion !== RUNTIME_MARKER_SCHEMA_VERSION) return null;
    if (data.packageName !== PI_PACKAGE_NAME) return null;
    if (data.origin !== "created" && data.origin !== "migrated") return null;
    if (data.runtimeAbsPath !== realpathSync(prefix)) return null;
    return data;
  } catch {
    return null;
  }
}

/** Prefix for staging dirs created inside the runtime prefix. */
export const RUNTIME_STAGING_DIR_PREFIX = ".tlh-runtime-staging-";
/** Prefix for previous-lib backup dirs created during a staged swap. */
export const RUNTIME_PREVIOUS_DIR_PREFIX = ".tlh-runtime-previous-";
/** Prefix for failed-swap dirs left for manual recovery. */
export const RUNTIME_FAILED_DIR_PREFIX = ".tlh-runtime-failed-";

/** Relative symlink target from <runtime>/bin/pi → <runtime>/lib/node_modules/…/cli.js */
export const PI_BIN_SYMLINK_TARGET =
  "../lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js";
/** Lock dir name created atomically inside the runtime prefix during install/update. */
export const RUNTIME_INSTALL_LOCK_NAME = ".tlh-runtime-install.lock";
/** Reclaim mutex dir name used to serialize stale-lock reclamation (sibling of the lock). */
export const RUNTIME_INSTALL_LOCK_RECLAIM_NAME = ".tlh-runtime-install.lock.reclaim";

// Relative symlink target from <staging>/bin/pi → <staging>/node_modules/…/cli.js
const PI_STAGED_BIN_SYMLINK_TARGET =
  "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js";

// <chunks> relative to lib/: the bundle chunks dir next to the Pi CLI.
const PI_CHUNKS_PATH = join(dirname(PI_BIN_SYMLINK_TARGET.slice("../lib/".length)), "chunks");
// Larger compiled caches are not carried over to a replacement runtime.
const JITI_CACHE_COPY_LIMIT_BYTES = 50 * 1024 * 1024;
const JITI_LOCK_ENTRY = "node_modules/@earendil-works/pi-coding-agent/node_modules/jiti";

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

export interface RuntimeProvisionConfig {
  /** Runtime prefix path (<agentDir>/../runtime). */
  prefix: string;
  /** Absolute path to the shipped package.json (e.g. config/pi-runtime/package.json
   *  when running from local repo, or config.supportFilePaths.PI_RUNTIME_PACKAGE_JSON
   *  when fetched to tmpDir with a tempPath name). */
  shippedPackageJsonPath: string;
  /** Absolute path to the shipped package-lock.json. */
  shippedLockPath: string;
  /** Expected Pi version (PINNED_PI_VERSION). */
  pinnedVersion: string;
  /** Whether to only log planned actions without writing anything. */
  dryRun: boolean;
  /** Ownership origin from assertRuntimePrefixOwnedOrEmpty. */
  origin: "created" | "migrated";
}

export interface RuntimeProvisionIo {
  log: (message: string) => void;
  verboseLog: (message: string) => void;
  /** Print a planned command (used in dry-run and verbose paths). */
  printCommand: (args: Iterable<unknown>) => void;
  /**
   * Run a command (throws on failure; only prints in dry-run —
   * the caller is responsible for the dry-run guard).
   */
  runCommand: (args: readonly string[], options?: { cwd?: string }) => void;
  /**
   * Validate the pi binary at the given path reports the pinned version.
   * Throws with an actionable message if the version does not match or the
   * binary is unrunnable.  Must NOT be called in dry-run.
   */
  checkVersion: (piCommand: string, sourceDescription: string) => void;
}

export interface RuntimeProvisionResult {
  /** true = npm ci was run (fresh install or version/lock mismatch); false = reused. */
  installed: boolean;
}

// ---------------------------------------------------------------------------
// Exported helpers
// ---------------------------------------------------------------------------

/**
 * True when <prefix>/bin/pi resolves (realpath) to the CLI inside the current
 * <prefix>/lib.  Compares resolved destinations, not link text, so equivalent
 * absolute links stay valid.  Regular files, dangling links, and links to other
 * locations return false.
 */
export function piBinResolvesToCurrentRuntimeCli(prefix: string): boolean {
  try {
    const expected = realpathSync(
      join(prefix, "lib", PI_BIN_SYMLINK_TARGET.slice("../lib/".length)),
    );
    return realpathSync(runtimePiPath(prefix)) === expected;
  } catch {
    return false;
  }
}

/**
 * Folder under `libDir` where Pi's extension loader (jiti) keeps compiled files.
 * jiti only uses it when <chunks>/node_modules exists; otherwise it falls back
 * to $TMPDIR/jiti, which the OS clears.
 */
export function jitiCacheDir(libDir: string): string {
  return join(libDir, PI_CHUNKS_PATH, "node_modules", ".cache", "jiti");
}

export function runtimeLockMatches(runtimeLockPath: string, shippedLockPath: string): boolean {
  return readFileSync(runtimeLockPath).equals(readFileSync(shippedLockPath));
}

export function installedRuntimeLockPath(prefix: string): string {
  return join(prefix, "lib", "package-lock.json");
}

/**
 * Compare the runtime's lib/package-lock.json byte-for-byte with the shipped lock.
 * Returns false when either file is missing, unreadable, or differs.
 */
export function runtimeLockIsIdentical(prefix: string, shippedLockPath: string): boolean {
  const runtimeLockPath = installedRuntimeLockPath(prefix);
  if (!existsSync(runtimeLockPath) || !existsSync(shippedLockPath)) return false;
  try {
    return runtimeLockMatches(runtimeLockPath, shippedLockPath);
  } catch {
    return false;
  }
}

/**
 * Return absolute paths of all stale runtime entries under `prefix`:
 *   - Top-level dirs matching staging/previous/failed prefixes.
 *   - Files under `<prefix>/bin/` matching the previous-bin-pi backup pattern.
 * Tolerant of a missing or unreadable `prefix` or `bin/` — returns [] in those cases.
 */
export function listStaleRuntimeEntries(prefix: string): string[] {
  const result: string[] = [];
  try {
    for (const e of readdirSync(prefix)) {
      if (
        e.startsWith(RUNTIME_STAGING_DIR_PREFIX) ||
        e.startsWith(RUNTIME_PREVIOUS_DIR_PREFIX) ||
        e.startsWith(RUNTIME_FAILED_DIR_PREFIX)
      ) {
        result.push(join(prefix, e));
      }
    }
  } catch {
    // prefix missing or unreadable — nothing to list
  }
  const binDir = join(prefix, "bin");
  try {
    for (const e of readdirSync(binDir)) {
      if (e.startsWith(RUNTIME_PREVIOUS_DIR_PREFIX) && e.endsWith("-bin-pi")) {
        result.push(join(binDir, e));
      }
    }
  } catch {
    // bin/ missing or unreadable — nothing to list
  }
  return result;
}

/**
 * Remove stale staging/previous dirs left by previously crashed runs.
 * Safe to call only when the prefix is TLH-owned (caller verified).
 */
export function cleanupStaleRuntimeDirs(
  prefix: string,
  keep: (entry: string) => boolean = () => false,
): void {
  for (const entry of listStaleRuntimeEntries(prefix)) {
    if (keep(entry)) continue;
    try {
      // Dirs use recursive; files use force-only. recursive+force covers both.
      rmSync(entry, { recursive: true, force: true });
    } catch (error) {
      // After Ctrl+C, npm still tidies up its staging dir for some seconds.
      // Nothing else uses that dir, so leave the rest to the next cleanup.
      if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Install lock helpers
// ---------------------------------------------------------------------------

/**
 * Snapshot of the lock owner.json fields captured when the lock was first
 * observed as stale.  Passed to reclaimStaleLock so it can re-verify that
 * the lock has not changed between observation and reclamation.
 *
 * - Non-null: a parseable owner with pid, hostname, and optional token (token
 *   is absent for locks written by older versions of the installer).
 * - null: missing or malformed owner.json that was also old enough to be stale.
 */
export type ObservedLockOwner = { pid: number; hostname: string; token?: string } | null;

/**
 * Try to determine whether a process with `pid` is alive on this host.
 * Returns true on EPERM (process exists but we can't signal it) and for any
 * unexpected error (fail-closed: assume alive).
 * Returns false only on ESRCH (no such process).
 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
    return true; // EPERM or unexpected — treat as alive
  }
}

/**
 * Parse owner.json inside `lockDir` and return the owner fields when valid.
 * Returns null on any I/O error, JSON parse error, or missing required fields
 * (pid: number, hostname: string).  The optional token field is included when
 * present and string-typed.
 */
function readLockOwner(lockDir: string): ObservedLockOwner {
  try {
    const raw = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as unknown;
    if (
      typeof raw === "object" &&
      raw !== null &&
      typeof (raw as Record<string, unknown>).pid === "number" &&
      typeof (raw as Record<string, unknown>).hostname === "string"
    ) {
      const r = raw as Record<string, unknown>;
      return {
        pid: r.pid as number,
        hostname: r.hostname as string,
        ...(typeof r.token === "string" ? { token: r.token } : {}),
      };
    }
  } catch {
    // missing, unreadable, or malformed owner.json
  }
  return null;
}

/**
 * Read the existing lock and return the observed owner if the lock appears
 * stale.  Throws with an actionable message if the lock is actively held
 * (live pid, different host, or recent malformed owner.json).
 *
 * Returns null when owner.json is missing/malformed AND old enough (> 10 min).
 * Returns an owner object when the lock has a dead pid on this host.
 */
function readStaleLockOwner(lockDir: string): ObservedLockOwner {
  const owner = readLockOwner(lockDir);

  if (owner === null) {
    // Malformed / missing owner.json: stale only if lock dir mtime > 10 minutes.
    let lockMtimeMs = 0;
    try {
      lockMtimeMs = statSync(lockDir).mtimeMs;
    } catch {
      // unreadable — treat as stale
    }
    const ageMs = Date.now() - lockMtimeMs;
    if (ageMs > 10 * 60 * 1000) {
      return null; // stale, missing/malformed owner
    }
    throw new Error(
      `Another TLH install or update may be using this prefix ` +
        `(lock at ${lockDir} has missing or malformed owner.json and is less than 10 minutes old). ` +
        `Wait for it to finish; if none is running, remove ${lockDir} and rerun.`,
    );
  }

  if (owner.hostname === osHostname() && !isPidAlive(owner.pid)) {
    return owner; // stale: same host, dead pid
  }

  // Live process (same host) or different host or EPERM → refuse.
  throw new Error(
    `Another TLH install or update is using this prefix ` +
      `(pid ${owner.pid} on host ${owner.hostname}). ` +
      `Wait for it to finish; if none is running, remove ${lockDir} and rerun.`,
  );
}

/**
 * Reclaim a stale install lock under a short-lived reclaim mutex dir so that
 * two concurrent processes that both observed the same stale lock cannot both
 * delete it.
 *
 * The reclaim mutex dir (`<lockDir>.reclaim`) is created atomically:
 *   - EEXIST → another reclaimer is active; throws an actionable message and
 *     does NOT remove the reclaim dir (we did not create it).
 *   - Any other error → rethrown.
 *
 * While holding the mutex, re-reads owner.json and removes the lock only when
 * it is still in exactly the same stale state that was observed:
 *   - observedOwner non-null (dead-pid case): current token, pid, and hostname
 *     must all match the observed values (token match is skipped for old locks
 *     that have no token field, falling back to pid+hostname).
 *   - observedOwner null (missing/malformed case): owner.json must still be
 *     missing/malformed AND the lock dir mtime must still be > 10 minutes old.
 *
 * Always removes the reclaim dir in finally — but only if this call created it.
 */
export function reclaimStaleLock(
  lockDir: string,
  observedOwner: ObservedLockOwner,
  log: (msg: string) => void,
): void {
  const reclaimDir = join(dirname(lockDir), RUNTIME_INSTALL_LOCK_RECLAIM_NAME);
  let reclaimCreated = false;
  try {
    try {
      mkdirSync(reclaimDir); // throws EEXIST if another reclaimer holds the mutex
      reclaimCreated = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(
          `Another TLH install or update is using this prefix ` +
            `(reclaim mutex at ${reclaimDir} is already held). ` +
            `If none is running, remove ${lockDir} and ${reclaimDir} and rerun.`,
        );
      }
      throw e;
    }

    // Re-read the lock state to verify it has not changed since observation.
    if (observedOwner === null) {
      // Missing/malformed case: verify still missing/malformed and still old.
      const currentOwner = readLockOwner(lockDir);
      if (currentOwner !== null) {
        // Lock was re-acquired with a valid owner while we waited — do not remove.
        return;
      }
      let lockMtimeMs = 0;
      try {
        lockMtimeMs = statSync(lockDir).mtimeMs;
      } catch {
        return; // lock gone; nothing to remove
      }
      if (Date.now() - lockMtimeMs <= 10 * 60 * 1000) {
        // Lock has been refreshed or is a new lock — do not remove.
        return;
      }
      log(
        `TLH installer: reclaiming stale lock with missing/malformed owner at ${lockDir} ` +
          `(age ${Math.round((Date.now() - lockMtimeMs) / 1000)}s)`,
      );
      rmSync(lockDir, { recursive: true, force: true });
    } else {
      // Dead-pid case: verify the lock still holds the same observed owner.
      // readLockOwner returns null on any read/parse error or malformed JSON,
      // covering both "lock gone" and "now malformed" — neither removes.
      const currentOwner = readLockOwner(lockDir);
      if (currentOwner === null) {
        return; // lock gone or now malformed — do not touch
      }
      // Token-aware match: if the observed owner had a token, require an exact
      // token match; otherwise fall back to pid+hostname (old-format lock).
      const tokenMatch =
        observedOwner.token !== undefined
          ? currentOwner.token === observedOwner.token
          : currentOwner.pid === observedOwner.pid &&
            currentOwner.hostname === observedOwner.hostname;
      if (!tokenMatch) {
        // The lock has been replaced by a new owner — do not remove.
        return;
      }
      log(
        `TLH installer: reclaiming stale lock at ${lockDir} ` +
          `(pid ${observedOwner.pid} on ${observedOwner.hostname} is no longer running)`,
      );
      rmSync(lockDir, { recursive: true, force: true });
    }
  } finally {
    if (reclaimCreated) {
      try {
        rmSync(reclaimDir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
  }
}

/**
 * Atomically acquire the per-runtime install lock at `lockDir`.  Retries once
 * after reclaiming a confirmed-stale lock.  Throws with an actionable message
 * if the lock is actively held.
 *
 * Returns the token written into owner.json; callers must pass it to
 * releaseInstallLock so that only the true owner can release the lock.
 */
export function acquireInstallLock(lockDir: string, log: (msg: string) => void): string {
  const token = randomUUID();
  const ownerJson = JSON.stringify({
    pid: process.pid,
    hostname: osHostname(),
    startedAt: new Date().toISOString(),
    token,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    let dirCreated = false;
    try {
      mkdirSync(lockDir); // EEXIST = already held; no recursive — parent must exist
      dirCreated = true;
      writeFileSync(join(lockDir, "owner.json"), ownerJson);
      return token; // acquired
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        // Non-EEXIST: if mkdirSync succeeded but writeFileSync failed, the lock
        // dir is ownerless and would block installs for 10 minutes — remove it.
        if (dirCreated) {
          try {
            rmSync(lockDir, { recursive: true, force: true });
          } catch {
            // best-effort
          }
        }
        throw e;
      }
      // EEXIST on the retry: throw actionable message instead of the raw EEXIST
      // error (another process reclaimed and re-acquired the lock between attempts).
      if (attempt === 1) {
        throw new Error(
          `Another TLH install or update is using this prefix ` +
            `(lock at ${lockDir} reappeared after reclaiming a stale lock). ` +
            `Wait for it to finish; if none is running, remove ${lockDir} and rerun.`,
        );
      }
    }
    // First EEXIST: observe the stale state then reclaim under the mutex.
    const observedOwner = readStaleLockOwner(lockDir); // throws if actively held
    reclaimStaleLock(lockDir, observedOwner, log);
  }
  // Unreachable: the loop always returns or throws before exhaustion.
  /* c8 ignore next */
  throw new Error("Unexpected: acquireInstallLock loop exhausted");
}

/**
 * Release the per-runtime install lock only when its owner.json token matches
 * the token returned by acquireInstallLock.  Safe to call even when the lock
 * does not exist; does nothing if a different owner holds the lock.
 */
export function releaseInstallLock(lockDir: string, token: string): void {
  const owner = readLockOwner(lockDir);
  if (owner !== null && owner.token === token) {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Returns true when the path exists OR is a (possibly dangling) symlink.
 * lstatSync does not throw on dangling symlinks, unlike existsSync.
 */
function pathExistsOrIsSymlink(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * The npm package name used in the shipped package.json / package-lock.json.
 * package.json/package-lock.json in lib/ are only TLH-owned when their "name"
 * field matches this constant.
 */
const TLH_RUNTIME_MANIFEST_NAME = "tlh-pi-runtime";

/**
 * Check whether lib/ contains only TLH-owned content.  Fails closed on any
 * read/parse error so we never accidentally grant access to an unknown prefix.
 *
 * Allowed set:
 *   lib/ top-level ⊆ {node_modules, package.json, package-lock.json}
 *     where package.json/package-lock.json are only allowed when
 *     package.json["name"] === TLH_RUNTIME_MANIFEST_NAME.
 *   lib/node_modules/ top-level ⊆ {.bin, .package-lock.json, @earendil-works}
 *   lib/node_modules/@earendil-works/ ⊆ {pi-coding-agent}
 */
function isTlhOnlyLib(libDir: string): { ok: true } | { ok: false; foreignEntries: string[] } {
  // ── lib/ top-level ───────────────────────────────────────────────────────
  let libEntries: string[];
  try {
    libEntries = readdirSync(libDir);
  } catch {
    return { ok: false, foreignEntries: ["<unreadable lib dir>"] }; // fail closed
  }

  // Check package.json name before accepting it as TLH-owned.
  let packageJsonName: string | undefined;
  if (libEntries.includes("package.json")) {
    try {
      const raw = JSON.parse(readFileSync(join(libDir, "package.json"), "utf8")) as {
        name?: unknown;
      };
      packageJsonName = typeof raw.name === "string" ? raw.name : undefined;
    } catch {
      return { ok: false, foreignEntries: ["<unreadable lib/package.json>"] }; // fail closed
    }
  }

  const ALLOWED_LIB_TOPLEVEL = new Set(["node_modules", "package.json", "package-lock.json"]);
  const libForeign = libEntries.filter((e) => {
    if (!ALLOWED_LIB_TOPLEVEL.has(e)) return true; // unexpected entry
    if (e === "package.json" || e === "package-lock.json") {
      // Only allowed when the package.json has the expected name.
      if (packageJsonName !== TLH_RUNTIME_MANIFEST_NAME) return true;
    }
    return false;
  });
  if (libForeign.length > 0) return { ok: false, foreignEntries: libForeign };

  // ── lib/node_modules/ top-level ──────────────────────────────────────────
  const nmDir = join(libDir, "node_modules");
  if (!existsSync(nmDir)) return { ok: true };
  let nmEntries: string[];
  try {
    nmEntries = readdirSync(nmDir);
  } catch {
    return { ok: false, foreignEntries: ["<unreadable lib/node_modules>"] }; // fail closed
  }
  const ALLOWED_NM_TOPLEVEL = new Set([".bin", ".package-lock.json", "@earendil-works"]);
  const nmForeign = nmEntries.filter((e) => !ALLOWED_NM_TOPLEVEL.has(e));
  if (nmForeign.length > 0) return { ok: false, foreignEntries: nmForeign };

  // ── lib/node_modules/@earendil-works/ ────────────────────────────────────
  const ewDir = join(nmDir, "@earendil-works");
  if (!existsSync(ewDir)) return { ok: true };
  let ewEntries: string[];
  try {
    ewEntries = readdirSync(ewDir);
  } catch {
    return { ok: false, foreignEntries: ["<unreadable lib/node_modules/@earendil-works>"] }; // fail closed
  }
  const ALLOWED_EW = new Set(["pi-coding-agent"]);
  const ewForeign = ewEntries.filter((e) => !ALLOWED_EW.has(e));
  if (ewForeign.length > 0)
    return { ok: false, foreignEntries: ewForeign.map((e) => `@earendil-works/${e}`) };

  return { ok: true };
}

function statCreatedPiLink(piBin: string): Stats {
  try {
    return lstatSync(piBin);
  } catch (error) {
    // Retry a transient read once. Never infer ownership from the link target alone.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EIO" && code !== "EINTR" && code !== "ESTALE") throw error;
    return lstatSync(piBin);
  }
}

function rollbackLib(libDir: string, previousDir: string | null, stagedFd: number): boolean {
  let failedDir: string | undefined;
  try {
    const staged = fstatSync(stagedFd, { bigint: true });
    const isStaged = (entry: typeof staged) => entry.dev === staged.dev && entry.ino === staged.ino;
    const current = lstatSync(libDir, { bigint: true, throwIfNoEntry: false });
    if (current) {
      if (!isStaged(current)) return false;
      failedDir = join(dirname(libDir), `${RUNTIME_FAILED_DIR_PREFIX}${randomUUID()}`);
      renameSync(libDir, failedDir);
      // Another writer may have replaced lib between the identity check and rename.
      if (!isStaged(lstatSync(failedDir, { bigint: true }))) {
        renameSync(failedDir, libDir);
        return false;
      }
    }
    if (lstatSync(libDir, { throwIfNoEntry: false })) return false;
    if (previousDir) renameSync(previousDir, libDir);
  } catch {
    return false;
  }
  if (failedDir) {
    try {
      rmSync(failedDir, { recursive: true, force: true });
    } catch {
      // Stale-runtime cleanup retries this after the next install.
    }
  }
  return true;
}

function rollbackPiBin(
  piBin: string,
  prevPiBin: string | null,
  createdPiBin: Stats | undefined,
  libRestored: boolean,
): string | null {
  // A failed rename leaves the original in place. If another entry appeared
  // during setup or validation, keep the backup for manual recovery.
  try {
    const current = lstatSync(piBin, { throwIfNoEntry: false });
    if (current) {
      if (
        !createdPiBin ||
        !current.isSymbolicLink() ||
        current.dev !== createdPiBin.dev ||
        current.ino !== createdPiBin.ino ||
        readlinkSync(piBin) !== PI_BIN_SYMLINK_TARGET
      )
        return prevPiBin;
      unlinkSync(piBin);
    }
    // The old launcher may point into a lib directory we no longer own.
    if (!libRestored) return prevPiBin;
    if (prevPiBin) renameSync(prevPiBin, piBin);
    return null;
  } catch {
    return prevPiBin;
  }
}

/**
 * Find the newest previous-lib backup in the prefix (for interrupted-swap
 * recovery).  Returns the absolute path of the newest dir that starts with
 * RUNTIME_PREVIOUS_DIR_PREFIX and does NOT end with "-bin-pi" (those are
 * bin/pi backups, not lib backups).  Returns null if none found.
 */
function findNewestPreviousDir(prefix: string): string | null {
  if (!existsSync(prefix)) return null;
  let entries: string[];
  try {
    entries = readdirSync(prefix);
  } catch {
    return null;
  }
  const prevEntries = entries.filter(
    (e) => e.startsWith(RUNTIME_PREVIOUS_DIR_PREFIX) && !e.endsWith("-bin-pi"),
  );
  if (prevEntries.length === 0) return null;
  // Pick the newest by mtime (last modification time).
  let newestPath: string | null = null;
  let newestMtime = -1;
  for (const e of prevEntries) {
    const p = join(prefix, e);
    try {
      const entry = lstatSync(p);
      if (entry.isDirectory() && entry.mtimeMs > newestMtime) {
        newestMtime = entry.mtimeMs;
        newestPath = p;
      }
    } catch {
      // skip unreadable entries
    }
  }
  return newestPath;
}

/** True for a TLH-created runtime whose lib is complete but whose bin/pi is absent. */
function canRecreatePiBin(
  prefix: string,
  shippedLockPath: string,
  origin: RuntimeMarkerOrigin,
): boolean {
  return (
    origin === "created" &&
    !pathExistsOrIsSymlink(runtimePiPath(prefix)) &&
    runtimeLockIsIdentical(prefix, shippedLockPath) &&
    existsSync(join(prefix, "lib", PI_BIN_SYMLINK_TARGET.slice("../lib/".length)))
  );
}

// ---------------------------------------------------------------------------
// Compiled extension (jiti) cache
// ---------------------------------------------------------------------------

/**
 * lstat every part of the path from `libDir` down to its jiti cache folder.
 * Returns the first missing part, or null when the folder exists.  Throws on a
 * symlink (dangling included) or non-directory, so nothing is read or written
 * through a link that leaves the runtime.
 */
function findMissingJitiCachePart(libDir: string): string | null {
  let current = libDir;
  for (const part of ["", ...jitiCacheDir("").split(sep)]) {
    current = join(current, part);
    let st;
    try {
      st = lstatSync(current);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return current;
      throw e;
    }
    if (st.isSymbolicLink()) throw new Error(`${current} is a symlink`);
    if (!st.isDirectory()) throw new Error(`${current} is not a directory`);
  }
  return null;
}

/** Create the jiti cache folder under `libDir` if missing; never creates <chunks>. */
function createJitiCacheDir(libDir: string): void {
  const missing = findMissingJitiCachePart(libDir);
  if (missing === null) return;
  const chunksDir = join(libDir, PI_CHUNKS_PATH);
  if (missing.length <= chunksDir.length) throw new Error(`${chunksDir} is missing`);
  mkdirSync(jitiCacheDir(libDir), { recursive: true });
}

function readJitiVersion(libDir: string): string | undefined {
  try {
    const lock = JSON.parse(readFileSync(join(libDir, "package-lock.json"), "utf8")) as {
      packages?: Record<string, { version?: unknown }>;
    };
    const version = lock.packages?.[JITI_LOCK_ENTRY]?.version;
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Copy compiled files from the current runtime's cache into the staged one.
 * The current lib is only read; non-regular entries are skipped.
 */
function copyJitiCache(libDir: string, stagingDir: string, io: RuntimeProvisionIo): void {
  if (findMissingJitiCachePart(libDir) !== null) return; // no current lib or cache
  // jiti's cache key carries only its own CACHE_VERSION, which stayed "9" across
  // releases whose compiler code differs, so compare the package versions.
  const version = readJitiVersion(libDir);
  if (version === undefined || version !== readJitiVersion(stagingDir)) {
    io.verboseLog("Not copying compiled extension files: jiti version differs or is unknown.");
    return;
  }
  const source = jitiCacheDir(libDir);
  const names = readdirSync(source, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const totalBytes = names.reduce((sum, name) => sum + lstatSync(join(source, name)).size, 0);
  if (totalBytes > JITI_CACHE_COPY_LIMIT_BYTES) {
    io.verboseLog("Not copying compiled extension files: the current cache is over 50 MB.");
    return;
  }
  for (const name of names) {
    copyFileSync(join(source, name), join(jitiCacheDir(stagingDir), name));
  }
}

/** Run a cache step; a failure only warns so it never fails or rolls back the install. */
function tryJitiCacheStep(io: RuntimeProvisionIo, step: () => void): void {
  try {
    step();
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    io.log(`Warning: could not set up the compiled extension cache: ${reason}. Continuing.`);
  }
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

/**
 * Provision the private Pi runtime from the TLH lockfile via staged swap.
 *
 * Reuse condition: piBin exists AND version matches pinned AND lib/package-lock.json
 * is byte-identical to the shipped lock.  If either differs, reinstall.
 *
 * For origin=migrated with foreign lib content: fail with an actionable message
 * without touching anything (ownership stays marker/provenance-based).
 */
export function provisionPiRuntime(
  config: RuntimeProvisionConfig,
  io: RuntimeProvisionIo,
): RuntimeProvisionResult {
  const { prefix, shippedPackageJsonPath, shippedLockPath, pinnedVersion, dryRun, origin } = config;
  const piBin = runtimePiPath(prefix);
  const piBinDir = join(prefix, "bin");
  const libDir = join(prefix, "lib");

  // ── Symlink safety (before any read or mutation) ────────────────────────
  // If bin/ or lib/ is a symlink (even dangling), refuse immediately so we
  // never read into or rename through an external directory.  This guard must
  // run before recovery, reuse-check, and every other branch.
  for (const [childName, childDir] of [
    ["bin", piBinDir],
    ["lib", libDir],
  ] as const) {
    let _symlinkSt;
    try {
      _symlinkSt = lstatSync(childDir);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue; // dir absent — not a symlink; safe to proceed
      throw e; // fail closed on any unexpected lstat error
    }
    if (_symlinkSt.isSymbolicLink()) {
      throw new Error(
        `TLH installer: ${prefix}/${childName} is a symlink. ` +
          `TLH will not mutate a symlinked child directory (dangling or otherwise). ` +
          `Remove or replace the symlink and rerun the installer.`,
      );
    }
  }

  // ── Acquire per-runtime install lock (skip in dry-run; prefix may not exist yet) ──
  // Held from here through the completed swap / rollback / reuse cleanup;
  // released in finally only when this process created the lock.
  const lockDir = join(prefix, RUNTIME_INSTALL_LOCK_NAME);
  let lockAcquired = false;
  let lockToken: string | null = null;
  let stagedFd: number | undefined;
  if (!dryRun) {
    mkdirSync(prefix, { recursive: true }); // ensure prefix exists before lock dir
    lockToken = acquireInstallLock(lockDir, io.log);
    lockAcquired = true;
  }

  try {
    // lock-guarded block — released in finally

    // ── Interrupted-swap recovery (before reuse check) ────────────────────────
    // Safety net for a crashed swap: if lib is absent but a previous-lib backup
    // exists inside the prefix, restore the newest backup so the reuse check can
    // find a working runtime.  Also restores the paired bin/pi backup (named
    // RUNTIME_PREVIOUS_DIR_PREFIX + <name> + "-bin-pi" inside piBinDir) when
    // bin/pi is absent.  Basename-based matching is safe because TLH-namespaced
    // dot-dirs are the only entries with this prefix inside a marker-owned prefix.
    // Real run: restores the dirs; dry-run: logs the planned recovery only.
    if (!existsSync(libDir)) {
      const newestPrev = findNewestPreviousDir(prefix);
      if (newestPrev !== null) {
        if (dryRun) {
          io.verboseLog(`[dry-run] Would recover interrupted swap: ${newestPrev} → ${libDir}`);
        } else {
          io.verboseLog(`Recovering from interrupted swap: ${newestPrev} → ${libDir}`);
          let libRestored = false;
          let pairedPiBin: string | null = null;
          try {
            renameSync(newestPrev, libDir);
            libRestored = true;
            // Restore paired bin/pi backup if bin/pi is absent.
            if (!pathExistsOrIsSymlink(piBin)) {
              const candidate = join(piBinDir, `${basename(newestPrev)}-bin-pi`);
              if (pathExistsOrIsSymlink(candidate)) {
                pairedPiBin = candidate;
                mkdirSync(piBinDir, { recursive: true });
                renameSync(candidate, piBin);
                pairedPiBin = null;
              }
            }
          } catch (recoveryError) {
            // Continue so the reuse check and a fresh install can run, but report
            // the failure; the backups are kept until a replacement runtime is
            // staged and swapped in successfully.
            const reason =
              recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
            const surviving = libRestored
              ? `The runtime was restored to ${libDir}, but the bin/pi backup remains at ${pairedPiBin}; ` +
                `restore it to ${piBin} manually if needed.`
              : `The runtime backup remains at ${newestPrev}; ` +
                `restore it to ${libDir} manually if the fresh install fails.`;
            io.log(
              `Warning: could not fully recover interrupted runtime swap: ${reason}. ` +
                `${surviving} TLH keeps backups until a replacement runtime is installed.`,
            );
          }
        }
      }
    }

    // ── Missing bin/pi, intact runtime ───────────────────────────────────────
    // A crash after the lib swap leaves a complete lib without a launcher.
    // Recreate the link so the reuse check can validate it without npm.
    let recreatedPiBin: Stats | undefined;
    if (canRecreatePiBin(prefix, shippedLockPath, origin)) {
      if (dryRun) {
        io.verboseLog(
          `[dry-run] Would recreate ${piBin} and reuse the runtime, removing stale backups, ` +
            `if its version check passes; otherwise reinstall from the lockfile.`,
        );
        io.printCommand(["ln", "-s", PI_BIN_SYMLINK_TARGET, piBin]);
        return { installed: false };
      }
      mkdirSync(piBinDir, { recursive: true });
      symlinkSync(PI_BIN_SYMLINK_TARGET, piBin);
      recreatedPiBin = statCreatedPiLink(piBin);
    }

    // ── Reuse check ──────────────────────────────────────────────────────────
    if (existsSync(piBin)) {
      let versionOk = false;
      try {
        io.checkVersion(piBin, `TLH private runtime at ${piBin}`);
        versionOk = true;
      } catch (versionError) {
        io.verboseLog(
          `TLH private Pi runtime needs repair: ${versionError instanceof Error ? versionError.message : String(versionError)}`,
        );
        // Remove only a link created above, then reinstall as if it never existed.
        if (recreatedPiBin) rollbackPiBin(piBin, null, recreatedPiBin, true);
      }
      const lockOk = runtimeLockIsIdentical(prefix, shippedLockPath);
      // bin/pi must resolve to the current lib's CLI; an interrupted swap can
      // leave a same-version regular-file bin/pi.  Only a TLH-created runtime is
      // repaired; migrated/shared prefixes keep today's reuse (warn only) so
      // foreign executables are never replaced.
      let binOk = true;
      if (versionOk && lockOk && !piBinResolvesToCurrentRuntimeCli(prefix)) {
        if (origin === "created") {
          binOk = false;
          io.verboseLog(
            `TLH private Pi runtime bin/pi does not resolve to the current runtime CLI — repairing: ${piBin}`,
          );
        } else {
          io.log(
            `Warning: ${piBin} does not resolve to the TLH runtime CLI in ${libDir}; ` +
              `leaving the existing migrated runtime unchanged.`,
          );
        }
      }
      if (versionOk && lockOk && binOk) {
        io.verboseLog(`TLH private Pi runtime is valid: ${piBin}`);
        // A migrated runtime whose bin/pi points elsewhere is not written to.
        if (piBinResolvesToCurrentRuntimeCli(prefix)) {
          if (!dryRun) {
            tryJitiCacheStep(io, () => createJitiCacheDir(libDir));
          } else if (!existsSync(jitiCacheDir(libDir))) {
            io.verboseLog(`[dry-run] Would create ${jitiCacheDir(libDir)}`);
          }
        }
        if (!dryRun) {
          // Clean up any stale staging/previous/failed dirs and bin/pi backups left
          // by a previously crashed install so they are not retained indefinitely on
          // the reuse path.
          cleanupStaleRuntimeDirs(prefix);
        } else {
          // dry-run: log what would be removed without mutating.
          for (const entry of listStaleRuntimeEntries(prefix)) {
            io.verboseLog(`[dry-run] Would remove stale runtime entry: ${entry}`);
          }
        }
        return { installed: false }; // lock released in finally
      }
      if (versionOk && !lockOk) {
        io.verboseLog(
          `TLH private Pi runtime lock mismatch — reinstalling from lockfile: ${piBin}`,
        );
      }
      io.log(`Pinning local Pi runtime to ${pinnedVersion}...`);
      io.verboseLog(
        `${versionOk ? "Refreshing" : "Repairing"} TLH private Pi runtime to pinned ${pinnedVersion} at ${prefix} (per-user, no sudo)...`,
      );
    } else {
      io.log(`Pinning local Pi runtime to ${pinnedVersion}...`);
      io.verboseLog(`Installing TLH private Pi runtime to ${prefix} (per-user, no sudo)...`);
    }

    // ── migrated origin: guard against foreign lib content ───────────────────
    // Refusal only — never grants ownership (marker/provenance-based).
    if (origin === "migrated" && existsSync(libDir)) {
      const check = isTlhOnlyLib(libDir);
      if (!check.ok) {
        throw new Error(
          `Runtime prefix ${prefix} contains entries TLH does not own: ` +
            `${check.foreignEntries.join(", ")}. ` +
            `TLH left the prefix unchanged. ` +
            `Move or remove those entries first — for npm packages: ` +
            `\`npm uninstall -g --prefix "${prefix}" <package>\` — ` +
            `then rerun the installer, or use a dedicated profile directory ` +
            `(e.g. ~/.the-last-harness/agent) and rerun.`,
        );
      }
    }

    // ── Dry-run: log planned actions and return ───────────────────────────────
    if (dryRun) {
      const stagingDir = join(prefix, `${RUNTIME_STAGING_DIR_PREFIX}${process.pid}`);
      io.verboseLog(`[dry-run] Would create staging dir: ${stagingDir}`);
      io.printCommand(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
      io.verboseLog(`[dry-run] Would create ${jitiCacheDir(libDir)}`);
      io.verboseLog(`[dry-run] Would swap ${stagingDir} → ${libDir}`);
      io.printCommand(["ln", "-sf", PI_BIN_SYMLINK_TARGET, runtimePiPath(prefix)]);
      return { installed: true };
    }

    // ── Validate shipped support files are present (real run only) ───────────
    if (!shippedPackageJsonPath || !existsSync(shippedPackageJsonPath)) {
      throw new Error(
        `TLH installer: shipped package.json not found at ${
          shippedPackageJsonPath || "(empty path)"
        }. Re-run the installer or check that config/pi-runtime/package.json is present.`,
      );
    }
    if (!shippedLockPath || !existsSync(shippedLockPath)) {
      throw new Error(
        `TLH installer: shipped package-lock.json not found at ${
          shippedLockPath || "(empty path)"
        }. Re-run the installer or check that config/pi-runtime/package-lock.json is present.`,
      );
    }

    // ── Stale dir cleanup (TLH-owned prefix, real run only) ──────────────────
    // Only disposable staging/failed dirs are removed now; previous-runtime and
    // bin/pi backups may be the only recoverable copy, so they are kept until the
    // replacement runtime has been swapped in and validated.
    const isRecoverableBackup = (entry: string): boolean => {
      const name = basename(entry);
      return name.startsWith(RUNTIME_PREVIOUS_DIR_PREFIX);
    };
    cleanupStaleRuntimeDirs(prefix, isRecoverableBackup);

    // ── Create staging dir and copy shipped manifest ──────────────────────────
    mkdirSync(prefix, { recursive: true });
    const stagingDir = join(prefix, `${RUNTIME_STAGING_DIR_PREFIX}${process.pid}`);
    mkdirSync(stagingDir, { recursive: true });
    cpSync(shippedPackageJsonPath, join(stagingDir, "package.json"));
    cpSync(shippedLockPath, join(stagingDir, "package-lock.json"));

    // ── npm ci in staging dir ─────────────────────────────────────────────────
    try {
      io.runCommand(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
        cwd: stagingDir,
      });
    } catch (npmError) {
      rmSync(stagingDir, { recursive: true, force: true });
      throw npmError;
    }

    // ── Pre-swap validation ───────────────────────────────────────────────────
    // Create a temporary bin/pi symlink inside the staging dir so it can be
    // validated via the same mechanism used for the real bin/pi.
    const stagedBinDir = join(stagingDir, "bin");
    const stagedPiBin = join(stagedBinDir, "pi");
    mkdirSync(stagedBinDir, { recursive: true });
    symlinkSync(PI_STAGED_BIN_SYMLINK_TARGET, stagedPiBin);
    try {
      io.checkVersion(stagedPiBin, `staged TLH private runtime at ${stagingDir}`);
    } catch (stagedValidationError) {
      rmSync(stagingDir, { recursive: true, force: true });
      throw stagedValidationError;
    }
    // Remove the temporary staged bin dir before the swap so it does not end up
    // as <runtime>/lib/bin after the rename.
    rmSync(stagedBinDir, { recursive: true, force: true });

    // ── Compiled extension cache (before the swap) ────────────────────────────
    // The full path must exist when lib is swapped in: jiti creates the folder
    // only once per instance, so a running Pi that finds it missing during an
    // open window fails with ENOENT on the next new file.
    tryJitiCacheStep(io, () => {
      createJitiCacheDir(stagingDir);
      copyJitiCache(libDir, stagingDir, io);
    });

    // ── Swap: lib → previous, staging → lib ──────────────────────────────────
    // Pick a collision-free backup name: a same-pid leftover (pid reuse) may be
    // the only recoverable copy, so never overwrite or delete it.  Consumers
    // match backups by prefix only, and the paired bin/pi backup derives its name
    // from the chosen one.
    let previousName = `${RUNTIME_PREVIOUS_DIR_PREFIX}${process.pid}`;
    for (let n = 1; ; n++) {
      if (
        !pathExistsOrIsSymlink(join(prefix, previousName)) &&
        !pathExistsOrIsSymlink(join(piBinDir, `${previousName}-bin-pi`))
      ) {
        break;
      }
      previousName = `${RUNTIME_PREVIOUS_DIR_PREFIX}${process.pid}-${n}`;
    }
    const previousDir = join(prefix, previousName);
    let renamedLibToPrevious = false;
    try {
      // Keep the inode alive across validation, even if lib is removed and recreated.
      stagedFd = openSync(
        stagingDir,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      if (existsSync(libDir)) {
        renameSync(libDir, previousDir);
        renamedLibToPrevious = true;
      }
      renameSync(stagingDir, libDir);
    } catch (swapError) {
      if (renamedLibToPrevious) {
        try {
          renameSync(previousDir, libDir);
        } catch {
          // best-effort
        }
      }
      rmSync(stagingDir, { recursive: true, force: true });
      throw swapError;
    }

    // ── (Re)create bin/pi symlink ─────────────────────────────────────────────
    // Rename the previous bin/pi aside instead of deleting it so it can be
    // restored byte-identically on rollback (whether it was a regular file or a
    // symlink).  The backup name uses RUNTIME_PREVIOUS_DIR_PREFIX so that the
    // stale-cleanup and uninstall patterns already cover it.
    // mkdirSync, rename-aside, and symlinkSync are all inside the rollback-
    // protected block so any failure there also triggers lib restore.
    let prevPiBin: string | null = null;
    let createdPiBin: Stats | undefined;
    try {
      mkdirSync(piBinDir, { recursive: true });
      if (pathExistsOrIsSymlink(piBin)) {
        const backup = join(piBinDir, `${previousName}-bin-pi`);
        renameSync(piBin, backup);
        prevPiBin = backup;
      }
      symlinkSync(PI_BIN_SYMLINK_TARGET, piBin);
      createdPiBin = statCreatedPiLink(piBin);
      io.checkVersion(piBin, `freshly installed TLH private runtime at ${piBin}`);
    } catch (error) {
      const backup = renamedLibToPrevious ? previousDir : null;
      const libRestored = rollbackLib(libDir, backup, stagedFd);
      const retained = rollbackPiBin(piBin, prevPiBin, createdPiBin, libRestored);
      if (!libRestored || retained) {
        const reason = error instanceof Error ? error.message : String(error);
        const messages = [reason];
        if (!libRestored) {
          messages.push(`Could not safely roll back ${libDir}.`);
          if (backup) messages.push(`The previous lib remains at ${backup} for manual recovery.`);
        }
        if (retained)
          messages.push(`The previous bin/pi remains at ${retained} for manual recovery.`);
        throw new Error(messages.join(" "), { cause: error });
      }
      throw error;
    }

    // ── Remove backups now that the new runtime is validated ────────────────────
    // Includes older recoverable backups kept earlier (e.g. after a failed recovery).
    if (renamedLibToPrevious && existsSync(previousDir)) {
      rmSync(previousDir, { recursive: true, force: true });
    }
    // Remove bin/pi backup only after post-swap validation succeeds.
    if (prevPiBin) {
      try {
        unlinkSync(prevPiBin);
      } catch {
        // best-effort
      }
    }

    cleanupStaleRuntimeDirs(prefix);

    return { installed: true };
  } finally {
    try {
      if (stagedFd !== undefined) closeSync(stagedFd);
    } finally {
      if (lockAcquired && lockToken !== null) releaseInstallLock(lockDir, lockToken);
    }
  }
}
