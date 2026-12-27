// Generated from scripts/lib/tlh-settings-cas.mts by scripts/runtime-typescript.mjs; edit the source, not this file.
/**
 * Settings read-modify-write primitive that cooperates with Pi's settings lock.
 *
 * Pi (FileSettingsStorage.withLock) guards `<settings.json>` with
 * proper-lockfile's `mkdir '<settings.json>.lock'` protocol (stale after 10s,
 * ~10x20ms retries, after which Pi drops its save and records an error). TLH
 * takes the same lock, but only for short synchronous critical sections:
 *
 *   const snapshot = snapshotSettings(path);          // lock, read once, unlock
 *   ...compute next content outside the lock...
 *   commitSettings(path, snapshot, next, { backup }); // lock, compare, write, unlock
 *
 * commit is compare-and-swap on the exact bytes (BOM and formatting included).
 * If the file changed since the snapshot, SettingsConflictError is thrown and
 * NOTHING is written (no backup, no target); callers re-snapshot and retry.
 *
 * Lock safety: TLH only ever removes a lock directory it created itself (and
 * only with rmdir on an empty directory). It never breaks a foreign lock,
 * regardless of age; Pi reaps stale locks itself. On timeout a
 * SettingsLockTimeoutError names the lock path.
 *
 * Known limit: Pi 1.7.0 checks existsSync(path) before locking and does not
 * re-read an absent file after acquiring the lock, so concurrent first
 * creation of settings.json (absent -> present) is not protected against Pi.
 *
 * Outcome typing: every error thrown here is a SettingsWriteError whose
 * `outcome` is "not-written" (definitely nothing replaced the target) or
 * "uncertain" (the target was replaced but a later step failed, e.g. lock
 * release). A successful commit returns a SettingsCommitResult.
 */
import { closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, rmdirSync, unlinkSync, writeSync, } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathIsProtectedPiConfig, realpathForCompare } from "./tlh-install-paths.mjs";
import { backupPathWithTimestamp, backupTimestampSuffix, parseBackupTimestamp, } from "./tlh-install-utils.mjs";
import { writeSafeProfileFile } from "./tlh-safe-profile-write.mjs";
export class SettingsWriteError extends Error {
    outcome;
    backupPath;
    constructor(message, outcome, options = {}) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = new.target.name;
        this.outcome = outcome;
        if (options.backupPath !== undefined)
            this.backupPath = options.backupPath;
    }
}
export class SettingsLockTimeoutError extends SettingsWriteError {
    lockPath;
    constructor(lockPath, timeoutMs) {
        super(`timed out after ${timeoutMs}ms waiting for settings lock ${lockPath}; ` +
            "another process holds it. Retry. If it persists, stop all tlh and Pi processes " +
            "using this profile's settings and only then remove the lock directory manually.", "not-written");
        this.lockPath = lockPath;
    }
}
export class SettingsLockUnexpectedTypeError extends SettingsWriteError {
    lockPath;
    constructor(lockPath, kind) {
        super(`refusing to use settings lock path that is a ${kind}, not a directory: ${lockPath}`, "not-written");
        this.lockPath = lockPath;
    }
}
/** mkdir created the lock but its ownership could not be confirmed; the lock is never removed. */
export class SettingsLockOwnershipUnconfirmedError extends SettingsWriteError {
    lockPath;
    constructor(lockPath, cause) {
        super(`settings lock was created at ${lockPath} but its ownership could not be confirmed: ${errMessage(cause)}. ` +
            "Nothing was written and the lock was not removed. If it persists, stop all tlh and Pi " +
            "processes using this profile's settings and only then remove the lock directory manually.", "not-written", { cause });
        this.lockPath = lockPath;
    }
}
export class SettingsConflictError extends SettingsWriteError {
    path;
    constructor(path) {
        super(`settings changed since they were read; nothing was written: ${path}. Re-read and retry.`, "not-written");
        this.path = path;
    }
}
/**
 * The lock could not be released (lost, replaced, or rmdir failed). Never
 * retried by callers: a lock of ours may still be on disk. Preserves both the
 * release failure and, when present, the operation failure that preceded it.
 */
export class SettingsLockReleaseError extends SettingsWriteError {
    lockPath;
    releaseError;
    operationError;
    constructor(lockPath, releaseError, operationError, outcome) {
        const releaseMessage = releaseError instanceof Error ? releaseError.message : String(releaseError);
        super(`could not release settings lock ${lockPath}: ${releaseMessage}` +
            (operationError === undefined
                ? ""
                : `; earlier failure: ${operationError instanceof Error ? operationError.message : String(operationError)}`) +
            ". The lock state could not be confirmed; if a lock directory remains at that path, " +
            "stop all tlh and Pi processes using this profile's settings before removing it manually.", outcome, {
            cause: releaseError,
            ...(operationError instanceof SettingsWriteError && operationError.backupPath
                ? { backupPath: operationError.backupPath }
                : {}),
        });
        this.lockPath = lockPath;
        this.releaseError = releaseError;
        if (operationError !== undefined)
            this.operationError = operationError;
    }
}
export class SettingsCommitUncertainError extends SettingsWriteError {
    result;
    constructor(result, cause) {
        super(`settings were written to ${result.path} but a later step failed: ${cause instanceof Error ? cause.message : String(cause)}`, "uncertain", { cause, ...(result.backupPath === undefined ? {} : { backupPath: result.backupPath }) });
        this.result = result;
    }
}
const DEFAULT_LOCK_TIMEOUT_MS = 500;
const SLEEP_MIN_MS = 10;
const SLEEP_MAX_MS = 25;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
    Atomics.wait(sleepBuffer, 0, 0, ms);
}
function monotonicMs() {
    return Number(process.hrtime.bigint() / 1000000n);
}
function errCode(error) {
    return typeof error === "object" && error !== null && "code" in error
        ? String(error.code)
        : undefined;
}
function errMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function sameFile(a, b) {
    return a.dev === b.dev && a.ino === b.ino;
}
function lstatOrUndefined(path) {
    try {
        return lstatSync(path);
    }
    catch (error) {
        if (errCode(error) === "ENOENT")
            return undefined;
        throw error;
    }
}
function kindOf(stats) {
    if (stats.isSymbolicLink())
        return "symlink";
    if (stats.isFile())
        return "file";
    return "non-directory";
}
function assertNotProtected(realTarget, homeDir) {
    if (pathIsProtectedPiConfig(realTarget, { homeDir, alreadyNormalized: true })) {
        throw new SettingsWriteError(`refusing to write settings under normal Pi config root: ${realTarget}`, "not-written");
    }
}
/** Validate and bind the settings directory. Creates nothing. Undefined when it does not exist. */
function bindParent(path, homeDir) {
    const parent = dirname(path);
    const stats = lstatOrUndefined(parent);
    if (stats !== undefined && (stats.isSymbolicLink() || !stats.isDirectory())) {
        throw new SettingsWriteError(`refusing to use settings in non-directory or symlinked parent: ${parent}`, "not-written");
    }
    const realParent = realpathForCompare(parent);
    assertNotProtected(join(realParent, basename(path)), homeDir);
    if (stats === undefined)
        return undefined;
    return {
        displayParent: parent,
        realParent,
        identity: { dev: stats.dev, ino: stats.ino },
        homeDir,
    };
}
function assertParentBound(bound) {
    let stats;
    try {
        stats = lstatSync(bound.displayParent);
    }
    catch (error) {
        throw new SettingsWriteError(`settings directory disappeared: ${bound.displayParent}`, "not-written", { cause: error });
    }
    if (stats.isSymbolicLink() || !stats.isDirectory() || !sameFile(stats, bound.identity)) {
        throw new SettingsWriteError(`settings directory was replaced: ${bound.displayParent}`, "not-written");
    }
}
const DEFAULT_LEASE_FENCE_MS = 5000;
function validDuration(name, value, fallback) {
    if (value === undefined)
        return fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new SettingsWriteError(`${name} must be a finite number >= 0, got: ${String(value)}`, "not-written");
    }
    return value;
}
function lockTiming(options) {
    return {
        timeoutMs: validDuration("lockTimeoutMs", options.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS),
        leaseFenceMs: validDuration("leaseFenceMs", options.leaseFenceMs, DEFAULT_LEASE_FENCE_MS),
        now: options.nowMs ?? monotonicMs,
    };
}
function acquireLock(lockPath, bound, timing) {
    const { timeoutMs } = timing;
    const deadline = monotonicMs() + timeoutMs;
    const display = join(bound.displayParent, basename(lockPath));
    for (;;) {
        assertParentBound(bound);
        let mkdirFailedWithExists = false;
        // Read before mkdir so the lease is measured from no later than the lock's mtime.
        const acquiredAtMs = timing.now();
        try {
            mkdirSync(lockPath, { mode: 0o700 });
        }
        catch (error) {
            if (errCode(error) !== "EEXIST")
                throw error;
            mkdirFailedWithExists = true;
        }
        if (!mkdirFailedWithExists) {
            let stats;
            let overLease;
            try {
                stats = lstatSync(lockPath);
                overLease = timing.now() - acquiredAtMs > timing.leaseFenceMs;
            }
            catch (error) {
                // The directory exists but is of unknown ownership: never remove it.
                throw new SettingsLockOwnershipUnconfirmedError(display, error);
            }
            // A stall between mkdir and this lstat could let Pi reap our lock and
            // have this path name Pi's replacement; fail closed and adopt nothing.
            if (overLease) {
                throw new SettingsWriteError(`settings lock identity could not be established within its lease: ${display}`, "not-written");
            }
            if (!stats.isDirectory() || stats.isSymbolicLink()) {
                throw new SettingsLockUnexpectedTypeError(display, kindOf(stats));
            }
            return {
                lockPath,
                bound,
                lockIdentity: { dev: stats.dev, ino: stats.ino },
                acquiredAtMs,
                leaseFenceMs: timing.leaseFenceMs,
                now: timing.now,
            };
        }
        const existing = lstatOrUndefined(lockPath);
        if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
            throw new SettingsLockUnexpectedTypeError(display, kindOf(existing));
        }
        const remaining = deadline - monotonicMs();
        if (remaining <= 0)
            throw new SettingsLockTimeoutError(display, timeoutMs);
        sleepSync(Math.min(remaining, SLEEP_MIN_MS + Math.random() * (SLEEP_MAX_MS - SLEEP_MIN_MS)));
    }
}
/**
 * Lease freshness: monotonic time since the pre-mkdir reading AND the lock
 * directory's wall-clock mtime (Pi's stale rule) must both be inside the fence.
 */
function leaseIsFresh(lock, lockMtimeMs) {
    return (lock.now() - lock.acquiredAtMs <= lock.leaseFenceMs &&
        Date.now() - lockMtimeMs <= lock.leaseFenceMs);
}
/** Ownership AND lease freshness; use at the latest possible point before a mutation. */
function assertLockLive(lock) {
    const stats = assertLockOwned(lock);
    if (!leaseIsFresh(lock, stats.mtimeMs)) {
        throw new SettingsWriteError(`settings lock lease expired (held over ${lock.leaseFenceMs}ms; Pi may reap it): ${lock.lockPath}`, "not-written");
    }
}
function assertLockOwned(lock) {
    let stats;
    try {
        assertParentBound(lock.bound);
        const current = lstatSync(lock.lockPath);
        if (current.isDirectory() &&
            !current.isSymbolicLink() &&
            sameFile(current, lock.lockIdentity)) {
            stats = current;
        }
    }
    catch {
        stats = undefined;
    }
    if (!stats) {
        throw new SettingsWriteError(`settings lock was lost or replaced: ${lock.lockPath}`, "not-written");
    }
    return stats;
}
/**
 * Remove the lock only if still ours AND still fresh. A lock past its lease is
 * left for Pi to reap (never rmdir'd, as it may already be Pi's); the failure is
 * surfaced as the typed release error. rmdir itself refuses a non-empty directory.
 */
function releaseLock(lock) {
    const stats = assertLockOwned(lock);
    if (!leaseIsFresh(lock, stats.mtimeMs)) {
        throw new Error(`settings lock lease expired; left in place for Pi to reap: ${lock.lockPath}`);
    }
    rmdirSync(lock.lockPath);
}
/**
 * Release failures are never suppressed. `outcomeOnReleaseFailure` classifies a
 * release failure that follows a successful or failed operation.
 */
function withLock(lockPath, bound, timing, fn, outcomeOnReleaseFailure = () => "not-written") {
    const lock = acquireLock(lockPath, bound, timing);
    let result;
    try {
        result = fn(lock);
    }
    catch (operationError) {
        try {
            releaseLock(lock);
        }
        catch (releaseError) {
            const outcome = operationError instanceof SettingsWriteError
                ? operationError.outcome
                : outcomeOnReleaseFailure();
            throw new SettingsLockReleaseError(lock.lockPath, releaseError, operationError, outcome);
        }
        throw operationError;
    }
    try {
        releaseLock(lock);
    }
    catch (releaseError) {
        throw new SettingsLockReleaseError(lock.lockPath, releaseError, undefined, outcomeOnReleaseFailure());
    }
    return result;
}
/** lstat first (never open a FIFO/device), then a nonblocking nofollow open validated by fstat. */
function readTarget(target, label, requireWritableSingleLink = false) {
    const pathStats = lstatOrUndefined(target);
    if (pathStats === undefined)
        return { path: target, state: "absent" };
    if (pathStats.isSymbolicLink())
        throw new Error(`refusing to read symlinked ${label} source: ${target}`);
    if (!pathStats.isFile())
        throw new Error(`refusing to read non-regular ${label} source: ${target}`);
    let fd;
    try {
        fd = openSync(target, (requireWritableSingleLink ? constants.O_RDWR : constants.O_RDONLY) |
            (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0) |
            (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0));
    }
    catch (error) {
        if (errCode(error) === "ENOENT")
            return { path: target, state: "absent" };
        if (errCode(error) === "ELOOP") {
            throw new Error(`refusing to read symlinked ${label} source: ${target}`, { cause: error });
        }
        throw error;
    }
    try {
        const stats = fstatSync(fd);
        if (!stats.isFile())
            throw new Error(`refusing to read non-regular ${label} source: ${target}`);
        if (!sameFile(stats, pathStats)) {
            throw new Error(`refusing to read changed ${label} during read: ${target}`);
        }
        if (requireWritableSingleLink && stats.nlink !== 1) {
            throw new Error(`refusing to write ${label} with ${stats.nlink} hard links: ${target}`);
        }
        return {
            path: target,
            state: "present",
            bytes: readFileSync(fd),
            mode: stats.mode & 0o777,
            identity: { dev: stats.dev, ino: stats.ino },
        };
    }
    finally {
        closeSync(fd);
    }
}
/** Text for JSON parsing only: strips one leading BOM. Never use as the CAS token. */
export function settingsSnapshotText(snapshot) {
    if (snapshot.state === "absent")
        return undefined;
    const text = snapshot.bytes.toString("utf8");
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
/** Every failure before the rename is a definite not-written outcome. */
function asNotWritten(what, fn) {
    try {
        return fn();
    }
    catch (error) {
        if (error instanceof SettingsWriteError)
            throw error;
        throw new SettingsWriteError(`${what}: ${errMessage(error)}`, "not-written", { cause: error });
    }
}
export function snapshotSettings(target, options = {}) {
    return asNotWritten("could not read settings", () => {
        const path = resolve(target);
        const bound = bindParent(path, options.homeDir ?? homedir());
        if (bound === undefined)
            return { path, state: "absent" };
        const snapshot = withLock(`${path}.lock`, bound, lockTiming(options), () => readTarget(path, options.label ?? "Pi settings"));
        return snapshot.state === "absent" ? { path, state: "absent" } : { ...snapshot, path };
    });
}
function sameState(current, snapshot) {
    if (current.state === "absent" || snapshot.state === "absent") {
        return current.state === snapshot.state;
    }
    return current.bytes.equals(snapshot.bytes);
}
const MAX_BACKUP_NAME_ATTEMPTS = 10;
/**
 * Collision candidates stay inside TLH's backup naming (timestamp at the end) so
 * retention recognizes them. Later attempts jitter the millisecond so two writers
 * racing for the same name rarely collide again.
 */
function backupCandidate(basePath, attempt) {
    if (attempt === 0)
        return basePath;
    const name = basename(basePath);
    const match = /\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z$/.exec(name);
    const parsed = match ? parseBackupTimestamp(name) : undefined;
    if (match && parsed) {
        const hasMs = /-\d{3}Z$/.test(name);
        const delta = hasMs ? attempt + Math.floor(Math.random() * 900) : attempt * 1000;
        return join(dirname(basePath), name.slice(0, match.index) +
            backupTimestampSuffix(new Date(parsed.getTime() + delta), { includeMilliseconds: hasMs }));
    }
    return `${basePath}-${attempt}`;
}
/**
 * Stage the complete backup in a hidden temp file, then publish it with a
 * no-clobber hard link. No fsync: the lock must not be held across a slow flush.
 */
function publishBackup(basePath, content, mode, assertLive) {
    assertLive();
    const staged = join(dirname(basePath), `.${basename(basePath)}.stage-${process.pid}-${Math.random().toString(36).slice(2)}`);
    let created = false;
    try {
        const fd = openSync(staged, constants.O_WRONLY |
            constants.O_CREAT |
            constants.O_EXCL |
            (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0), mode);
        created = true;
        try {
            // The parent could have been redirected during open. Check before writing any bytes.
            assertLive();
            fchmodSync(fd, mode);
            let offset = 0;
            while (offset < content.length)
                offset += writeSync(fd, content, offset);
        }
        finally {
            closeSync(fd);
        }
        for (let attempt = 0; attempt < MAX_BACKUP_NAME_ATTEMPTS; attempt++) {
            const candidate = backupCandidate(basePath, attempt);
            assertLive();
            try {
                linkSync(staged, candidate);
                return candidate;
            }
            catch (error) {
                if (errCode(error) === "EEXIST")
                    continue;
                throw error;
            }
        }
        throw new Error(`could not find a free settings backup name near: ${basePath}`);
    }
    finally {
        if (created) {
            try {
                unlinkSync(staged);
            }
            catch {
                // Staged temp is hidden and never matches a backup name.
            }
        }
    }
}
export function commitSettings(target, snapshot, content, options = {}) {
    return asNotWritten("settings were not written", () => commitSettingsUnchecked(target, snapshot, content, options));
}
function commitSettingsUnchecked(target, snapshot, content, options) {
    const path = resolve(target);
    const label = options.label ?? "Pi settings";
    const homeDir = options.homeDir ?? homedir();
    if (snapshot.path !== path) {
        throw new SettingsWriteError(`settings snapshot is for ${snapshot.path}, not ${path}`, "not-written");
    }
    const timing = lockTiming(options);
    // Validate (and bind) before ANY mutation, including creating the parent.
    let bound = bindParent(path, homeDir);
    if (bound === undefined) {
        if (snapshot.state === "present")
            throw new SettingsConflictError(path);
        try {
            mkdirSync(dirname(path), { recursive: true });
        }
        catch (error) {
            throw new SettingsWriteError(`could not create settings directory: ${dirname(path)}`, "not-written", { cause: error });
        }
        bound = bindParent(path, homeDir);
        if (bound === undefined) {
            throw new SettingsWriteError(`settings directory disappeared: ${dirname(path)}`, "not-written");
        }
    }
    const parent = dirname(path);
    const opPath = path;
    let backupPath;
    let result;
    try {
        withLock(`${opPath}.lock`, bound, timing, (lock) => {
            try {
                const current = readTarget(opPath, label, options.requireWritableSingleLink);
                if (!sameState(current, snapshot))
                    throw new SettingsConflictError(path);
                if (options.expectedIdentity !== undefined &&
                    (current.state !== "present" || !sameFile(current.identity, options.expectedIdentity))) {
                    throw new SettingsConflictError(path);
                }
                if (options.backup && current.state === "present") {
                    const requested = typeof options.backup === "string"
                        ? resolve(options.backup)
                        : backupPathWithTimestamp(path);
                    if (dirname(requested) !== dirname(path) || basename(requested) === basename(path)) {
                        throw new Error(`settings backup must be a different file in ${dirname(path)}: ${requested}`);
                    }
                    const published = publishBackup(join(parent, basename(requested)), current.bytes, current.mode, () => assertLockLive(lock));
                    backupPath = join(dirname(path), basename(published));
                }
                let stagedIdentity;
                writeSafeProfileFile({ agentDir: parent }, basename(path), content, label, {
                    mode: current.state === "present" ? current.mode : options.createMode,
                    homeDir,
                    // Before any staging file or directory is created.
                    beforeStage: () => assertLockLive(lock),
                    beforeCommit: ({ tempTarget }) => {
                        const staged = lstatSync(tempTarget);
                        stagedIdentity = { dev: staged.dev, ino: staged.ino };
                    },
                    // Latest possible point: after the safe writer's final validation.
                    createOnly: options.protectIndependentEdits && snapshot.state === "absent",
                    beforeRename: () => {
                        assertLockLive(lock);
                        if (options.protectIndependentEdits &&
                            !sameState(readTarget(opPath, label, options.requireWritableSingleLink), snapshot))
                            throw new SettingsConflictError(path);
                    },
                });
                if (stagedIdentity === undefined)
                    throw new Error("staged settings identity unavailable");
                // Past the rename: nothing below may throw.
                result = {
                    status: "committed",
                    path,
                    ...(backupPath === undefined ? {} : { backupPath }),
                    identity: stagedIdentity,
                };
            }
            catch (error) {
                if (error instanceof SettingsWriteError) {
                    // A backup published before a late pre-rename abort is confirmed on disk: report it.
                    if (backupPath !== undefined && error.backupPath === undefined && !result) {
                        throw new SettingsWriteError(error.message, error.outcome, {
                            cause: error,
                            backupPath,
                        });
                    }
                    throw error;
                }
                if (result)
                    throw new SettingsCommitUncertainError(result, error);
                throw new SettingsWriteError(`settings were not written: ${errMessage(error)}`, "not-written", { cause: error, ...(backupPath === undefined ? {} : { backupPath }) });
            }
        }, () => (result ? "uncertain" : "not-written"));
    }
    catch (error) {
        if (result && error instanceof SettingsWriteError && error.outcome === "uncertain") {
            if (error instanceof SettingsCommitUncertainError)
                throw error;
            throw new SettingsCommitUncertainError(result, error);
        }
        throw error;
    }
    if (!result)
        throw new Error("unreachable: commit finished without a result");
    return result;
}
/** Callers re-read and recompute from a fresh snapshot after each conflict. */
export const MAX_CONFLICT_RETRIES = 2;
