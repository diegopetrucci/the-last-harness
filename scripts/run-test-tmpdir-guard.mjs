#!/usr/bin/env node
/**
 * Temporary-directory leak guard for npm test / npm run test:verbose.
 *
 * Creates a fresh isolated TMPDIR per run, executes the root Node tests and
 * the imported subagent suites inside it, then fails with the leaked names if
 * any entries remain outside the documented allowlist. The per-run root is
 * removed after every owned process tree exits (and retained for diagnosis if
 * a bounded teardown cannot prove that it is safe to remove).
 *
 * Usage:
 *   node scripts/run-test-tmpdir-guard.mjs [--dot] [--release-suite=root|unit|integration|e2e]
 *
 * Flags:
 *   --dot  Use the dot reporter for root Node tests (npm test default).
 *          Omit for the verbose/spec reporter (npm run test:verbose).
 */

import { spawn as nodeSpawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { constants as osConstants, devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { testConcurrencyArgs } from "./test-concurrency.mjs";

const scriptPath = fileURLToPath(import.meta.url);
export const repoRoot = resolve(dirname(scriptPath), "..");
export const decoyHomeArgs = [
  "--import",
  pathToFileURL(join(repoRoot, "tests/support/decoy-home.mjs")).href,
];

/**
 * Map a signal name to the conventional shell exit code (128 + signal number).
 * Uses os.constants.signals so the numbers are correct on every platform
 * (e.g. SIGUSR1/SIGUSR2/SIGBUS differ between Linux and macOS).
 * Returns 128 for unrecognised signal names.
 *
 * @param {string} signal
 * @returns {number}
 */
export function signalExitCode(signal) {
  const num = osConstants.signals[signal] ?? 0;
  return 128 + num;
}

/** npm executable name — npm.cmd on Windows, npm elsewhere. */
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";

/**
 * POSIX detached children become process-group leaders.  The negative-PID
 * signal below is deliberately limited to POSIX: Windows has no equivalent
 * Node API, so its explicit fallback targets the direct child only.
 */
const supportsOwnedProcessGroups = process.platform !== "win32";
const PROCESS_GROUP_GRACE_MS = 500;
const PROCESS_GROUP_KILL_GRACE_MS = 1000;
const PROCESS_GROUP_DRAIN_MS = 1000;
const PROCESS_GROUP_POLL_MS = 25;

/**
 * Direct-child names inside the per-run TMPDIR root that are created by the
 * test toolchain and are not considered leaks.
 *
 * - "jiti": jiti's transform cache directory. jiti compiles TypeScript test
 *   support files at runtime and stores the results in a directory named
 *   "jiti" directly inside TMPDIR.
 * - "node-compile-cache": Node's module compile cache directory.
 * - "herdr-app-home": the HERDR_APP_HOME pinned by guardEnv for tests.
 * - TEMP_DIR_OWNER_LOG_NAME: the owner log the guard runners point
 *   TEMP_DIR_OWNER_LOG_ENV at (see VALIDATING.md).
 */
export const TEMP_DIR_OWNER_LOG_ENV = "TLH_TEMP_DIR_OWNER_LOG";
export const TEMP_DIR_OWNER_LOG_NAME = "tlh-temp-dir-owners.log";
export const TMPDIR_ALLOWLIST = [
  "jiti", // jiti transform cache
  "node-compile-cache", // Node module compile cache
  "herdr-app-home", // pinned HERDR_APP_HOME for tests (see guardEnv)
  TEMP_DIR_OWNER_LOG_NAME, // temp-dir owner log written by test helpers
];

/**
 * Ambient Pi session-location vars tests must not inherit: an exported
 * PI_CODING_AGENT_SESSION_DIR redirects sessions away from each test's own
 * agent dir. PI_CODING_AGENT_DIR is deliberately not listed; tests pin it
 * themselves. Tests that need these set them explicitly.
 */
export const SCRUBBED_AMBIENT_ENV = [
  "PI_CODING_AGENT_SESSION_DIR",
  "PI_SESSION_FILE",
  "PI_SESSION_ID",
];

/**
 * Read the owner log written by test helpers (one "<basename>\t<test file>"
 * line per created temp dir) into a name -> sorted unique owner files map.
 * A missing or unreadable log yields an empty map.
 *
 * @param {string} root - the per-run TMPDIR root
 * @returns {Map<string, string[]>}
 */
export function readTempDirOwners(root) {
  /** @type {Map<string, Set<string>>} */
  const owners = new Map();
  let text;
  try {
    text = readFileSync(join(root, TEMP_DIR_OWNER_LOG_NAME), "utf8");
  } catch {
    return new Map();
  }
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const name = line.slice(0, tab);
    const file = line.slice(tab + 1).trim();
    if (!file) continue;
    if (!owners.has(name)) owners.set(name, new Set());
    owners.get(name).add(file);
  }
  return new Map([...owners].map(([name, files]) => [name, [...files].sort()]));
}

/**
 * Format leaked names, appending the creating test file(s) when known.
 *
 * @param {readonly string[]} leaks
 * @param {ReadonlyMap<string, readonly string[]>} owners
 * @returns {string} newline-joined, two-space-indented lines
 */
export function formatLeakLines(leaks, owners) {
  return leaks
    .map((name) => {
      const files = owners.get(name);
      return files && files.length > 0 ? `  ${name} (created by ${files.join(", ")})` : `  ${name}`;
    })
    .join("\n");
}

/**
 * Caps for the per-leak path listing printed by both guards. The listing names
 * the paths inside a leaked directory (for example
 * `sessions/async-1/runner.log`), which is what identifies the late writer
 * that recreated an already removed directory. Fixed caps keep the report
 * short and identical across runs.
 */
export const LEAK_LISTING_MAX_ENTRIES = 12;
export const LEAK_LISTING_MAX_DEPTH = 3;

/**
 * @param {string} dir
 * @returns {boolean} whether `dir` can be read and is non-empty
 */
function directoryHasEntries(dir) {
  try {
    return readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/** @typedef {{ maxEntries?: number; maxDepth?: number }} LeakScanOptions */

/**
 * Collect display paths inside one leaked directory, sorted by name and
 * depth-first. Directory entries end with "/". The listing is diagnostic only:
 * read errors (an unreadable or already vanished directory) are ignored
 * instead of failing the run.
 *
 * @param {string} dir - the leaked directory
 * @param {LeakScanOptions} [opts]
 * @returns {{ paths: string[]; truncated: boolean }} paths relative to `dir`,
 *   and whether any entries were omitted by the caps
 */
export function listLeakedPaths(
  dir,
  { maxEntries = LEAK_LISTING_MAX_ENTRIES, maxDepth = LEAK_LISTING_MAX_DEPTH } = {},
) {
  /** @type {string[]} */
  const paths = [];
  let truncated = false;
  /**
   * @param {string} absDir
   * @param {string} prefix
   * @param {number} depth - depth of `absDir`'s entries (1 = direct children)
   */
  const walk = (absDir, prefix, depth) => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (paths.length >= maxEntries) {
        truncated = true;
        return;
      }
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (!entry.isDirectory()) {
        paths.push(rel);
        continue;
      }
      paths.push(`${rel}/`);
      if (depth < maxDepth) walk(join(absDir, entry.name), rel, depth + 1);
      else if (directoryHasEntries(join(absDir, entry.name))) truncated = true;
    }
  };
  walk(dir, "", 1);
  return { paths, truncated };
}

/**
 * Format the complete leak report: one line per leaked directory with its
 * creator(s), followed by an indented bounded listing of the paths inside it.
 *
 * @param {string} root - the per-run TMPDIR root the leaked names are relative to
 * @param {readonly string[]} leaks
 * @param {ReadonlyMap<string, readonly string[]>} owners
 * @param {LeakScanOptions} [opts]
 * @returns {string} newline-joined lines
 */
export function formatLeakReport(root, leaks, owners, opts = {}) {
  return leaks
    .map((name) => {
      const head = formatLeakLines([name], owners);
      const { paths, truncated } = listLeakedPaths(join(root, name), opts);
      const listing = paths.map((rel) => `    ${rel}`);
      if (truncated) {
        const maxEntries = opts.maxEntries ?? LEAK_LISTING_MAX_ENTRIES;
        const maxDepth = opts.maxDepth ?? LEAK_LISTING_MAX_DEPTH;
        listing.push(`    (listing truncated: at most ${maxEntries} paths to depth ${maxDepth})`);
      } else if (listing.length === 0) {
        listing.push("    (empty)");
      }
      return [head, ...listing].join("\n");
    })
    .join("\n");
}

/**
 * List the direct-child names inside `dir` that are absent from the
 * allowlist — these are considered leaked temp entries.
 *
 * @param {string} dir - the per-run TMPDIR root to inspect
 * @param {readonly string[]} [allowlist] - names to skip; defaults to TMPDIR_ALLOWLIST
 * @returns {string[]} leaked entry names (sorted)
 * @throws {Error} when the root cannot be inspected for a reason other than ENOENT
 */
export function findLeaks(dir, allowlist = TMPDIR_ALLOWLIST) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
  const allowSet = new Set(allowlist);
  return entries.filter((name) => !allowSet.has(name)).sort();
}

/**
 * Wrap a ChildProcess in a promise that resolves with {code, signal} on close.
 * The close observer is installed synchronously by the caller, before any
 * cancellation signal can be forwarded to the owned process group.
 *
 * @param {import("node:child_process").ChildProcess} child
 * @returns {Promise<{code: number | null, signal: string | null, error?: Error}>}
 */
function childClose(child) {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.once("close", (code, signal) => settle({ code, signal }));
    child.once("error", (error) =>
      settle({
        code: null,
        signal: null,
        error: error instanceof Error ? error : new Error(String(error)),
      }),
    );
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorCode(error) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

/**
 * Check whether the process group owned by `pid` still exists.  A permission
 * error is treated as present: deleting a TMPDIR that may still be writable
 * is less safe than retaining it for diagnosis.
 *
 * @param {number | null | undefined} pid
 */
function ownedProcessGroupExists(pid) {
  if (!supportsOwnedProcessGroups || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

/**
 * Send a signal to an owned process tree.  POSIX uses the detached child's
 * process group; the Windows fallback is intentionally explicit because
 * Node's portable ChildProcess API only targets the direct child there.
 *
 * @param {{ child: import("node:child_process").ChildProcess; pid: number | null }} owner
 * @param {NodeJS.Signals} signal
 */
function signalOwnedProcess(owner, signal) {
  const { child, pid } = owner;
  if (supportsOwnedProcessGroups && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      // The group may have disappeared between the close check and delivery.
      // For a permission or platform failure, still make the owned leader's
      // direct fallback explicit rather than silently abandoning cleanup.
      if (errorCode(error) !== "ESRCH") {
        try {
          child.kill(signal);
        } catch {
          // Cleanup reports the tree as incomplete if it remains observable.
        }
      }
      return;
    }
  }

  try {
    child.kill(signal);
  } catch {
    // A child that already exited is safely handled by the close/group checks.
  }
}

/**
 * @typedef {{
 *   child: import("node:child_process").ChildProcess;
 *   pid: number | null;
 *   closed: boolean;
 *   closePromise: Promise<{code: number | null; signal: string | null; error?: Error}>;
 *   teardownPromise: Promise<boolean> | null;
 * }} OwnedChild
 */

/**
 * Wait until both the leader's close event and its owned POSIX process group
 * have disappeared.  On Windows the direct-child close event is the explicit
 * fallback boundary.
 *
 * @param {OwnedChild} owner
 * @param {number} timeoutMs
 */
async function waitForOwnedTreeGone(owner, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (owner.closed && !ownedProcessGroupExists(owner.pid)) return true;
    if (Date.now() >= deadline) return false;
    await delay(Math.min(PROCESS_GROUP_POLL_MS, Math.max(1, deadline - Date.now())));
  }
}

/**
 * Send one soft cancellation, then automatically escalate to SIGKILL after a
 * bounded grace period.  The escalation timer is independent of the leader's
 * close event, so a leader that exits while descendants remain cannot prevent
 * group teardown.
 *
 * @param {OwnedChild} owner
 * @param {NodeJS.Signals} initialSignal
 */
async function teardownOwnedTree(owner, initialSignal) {
  signalOwnedProcess(owner, initialSignal);
  await delay(PROCESS_GROUP_GRACE_MS);
  if (!(owner.closed && !ownedProcessGroupExists(owner.pid))) {
    signalOwnedProcess(owner, "SIGKILL");
  }
  return waitForOwnedTreeGone(owner, PROCESS_GROUP_KILL_GRACE_MS);
}

/**
 * Run the root Node tests and imported subagent suites inside an isolated
 * TMPDIR, report leaked entries, then remove the per-run root only after every
 * owned process tree has gone away.
 *
 * The child exit code is preserved: a test failure still returns non-zero even
 * when there are no leaks. Leaks add an additional non-zero exit if tests
 * otherwise passed. SIGINT/SIGTERM/SIGHUP are returned as 130/143/129, respectively.
 *
 * @param {{
 *   dot?: boolean;
 *   testGlob?: string;
 *   testFiles?: readonly string[];
 *   skipSubagentSuites?: boolean;
 *   subagentSuites?: readonly string[];
 *   env?: Record<string, string | undefined>;
 *   spawn?: typeof nodeSpawn;
 * }} [opts]
 * @returns {Promise<number>} exit code
 */
export async function runWithTmpdirGuard({
  dot = false,
  testGlob = "tests/**/*.test.mjs",
  testFiles,
  skipSubagentSuites = false,
  subagentSuites = ["unit", "integration", "e2e"],
  env = process.env,
  spawn = nodeSpawn,
} = {}) {
  let concurrencyArgs;
  try {
    concurrencyArgs = testConcurrencyArgs({ env });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const root = mkdtempSync(join(tmpdir(), "tlh-test-run-"));
  // Pin HERDR_APP_HOME inside the per-run root so no test can reach the real
  // ~/.config/herdr-app through an inherited environment.
  const guardEnv = {
    ...env,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    HERDR_APP_HOME: join(root, "herdr-app-home"),
    // Disposable Git repositories must not invoke a contributor's hooks or signing tools.
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    [TEMP_DIR_OWNER_LOG_ENV]: join(root, TEMP_DIR_OWNER_LOG_NAME),
  };
  // Ambient subagent-child markers (e.g. PI_SUBAGENT_CHILD) must not leak into
  // tests; tests that need child mode set these explicitly.
  for (const key of SCRUBBED_AMBIENT_ENV) delete guardEnv[key];
  for (const key of Object.keys(guardEnv)) {
    if (key.startsWith("PI_SUBAGENT_") || key.startsWith("PI_SUBAGENTS_")) delete guardEnv[key];
  }

  let pendingSignal = /** @type {string | null} */ (null);
  /** @type {OwnedChild | null} */
  let currentOwner = null;
  let treeCleanupComplete = true;

  const requestTeardown = (owner, signal) => {
    if (owner.teardownPromise === null) {
      owner.teardownPromise = teardownOwnedTree(owner, signal);
    }
    return owner.teardownPromise;
  };

  const onSignal = (signal) => {
    if (pendingSignal === null) pendingSignal = signal;
    const owner = currentOwner;
    if (owner !== null) {
      if (owner.teardownPromise === null) requestTeardown(owner, signal);
      else signalOwnedProcess(owner, "SIGKILL");
    }
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  const onSighup = () => onSignal("SIGHUP");

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  if (supportsOwnedProcessGroups) process.on("SIGHUP", onSighup);

  /**
   * Spawn one owned suite command and keep ownership until its whole tree is
   * gone, including the case where the leader closes before its descendants.
   *
   * @param {string} command
   * @param {string[]} args
   */
  const runChild = async (command, args) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: repoRoot,
        env: guardEnv,
        stdio: "inherit",
        ...(supportsOwnedProcessGroups ? { detached: true } : {}),
        // npm.cmd on Windows is a CMD batch script and requires shell:true.
        ...(process.platform === "win32" ? { shell: true } : {}),
      });
    } catch (error) {
      process.stderr.write(
        `[tlh] could not spawn ${command}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return { code: 1, signal: null, treeGone: true };
    }

    // Install the close observer before publishing ownership.  A signal can
    // be delivered as soon as the next event-loop turn begins.
    const closePromise = childClose(child);
    const owner = {
      child,
      pid: Number.isInteger(child.pid) ? child.pid : null,
      closed: false,
      closePromise,
      teardownPromise: /** @type {Promise<boolean> | null} */ (null),
    };
    currentOwner = owner;

    const result = await closePromise;
    owner.closed = true;

    if (owner.teardownPromise === null) {
      const drained = await waitForOwnedTreeGone(owner, PROCESS_GROUP_DRAIN_MS);
      if (!drained) requestTeardown(owner, "SIGTERM");
    }
    const treeGone = owner.teardownPromise === null ? true : await owner.teardownPromise;
    if (!treeGone) treeCleanupComplete = false;
    if (currentOwner === owner) currentOwner = null;

    return {
      code: result.error ? 1 : (result.code ?? 1),
      signal: result.signal,
      treeGone,
    };
  };

  let exitCode = 0;
  try {
    // 1. Root Node tests. An explicit empty list runs none: bare `node --test`
    // would discover everything.
    if (!pendingSignal && testFiles?.length !== 0) {
      const reporterArgs = dot ? ["--test-reporter=dot"] : [];
      const result = await runChild(process.execPath, [
        ...decoyHomeArgs,
        "--test",
        ...reporterArgs,
        ...concurrencyArgs,
        ...(testFiles ?? [testGlob]),
      ]);
      exitCode = result.signal != null ? signalExitCode(result.signal) : result.code;
    }

    // 2. Imported subagent suites.  Spawn each npm script separately instead
    // of nesting an npm compound shell, preserving ordering and fail-fast
    // semantics while keeping each suite in its own owned process group.
    for (const suite of skipSubagentSuites ? [] : subagentSuites) {
      if (exitCode !== 0 || pendingSignal || !treeCleanupComplete) break;
      const result = await runChild(npmCommand, ["run", `test:subagents:${suite}`]);
      exitCode = result.signal != null ? signalExitCode(result.signal) : result.code;
    }
  } catch (error) {
    process.stderr.write(
      `[tlh] test runner failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    exitCode = exitCode === 0 ? 1 : exitCode;
  } finally {
    // A teardown promise normally settles before runChild returns.  Keep the
    // final guard here for unexpected errors so TMPDIR is never removed while
    // an owned writer may still be alive.
    if (currentOwner !== null) {
      const owner = currentOwner;
      if (owner.teardownPromise === null) {
        requestTeardown(owner, pendingSignal ?? "SIGTERM");
      }
      if (!(await owner.teardownPromise)) treeCleanupComplete = false;
      currentOwner = null;
    }

    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    if (supportsOwnedProcessGroups) process.off("SIGHUP", onSighup);
    // Report leaks before removal so the names are visible even on failure.
    let leaks = [];
    try {
      leaks = findLeaks(root);
    } catch (error) {
      process.stderr.write(
        `[tlh] could not inspect temp-dir root ${root}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      if (exitCode === 0) exitCode = 1;
    }
    if (leaks.length > 0) {
      process.stderr.write(
        `[tlh] temp-dir leaks detected under ${root}:\n${formatLeakReport(root, leaks, readTempDirOwners(root))}\n`,
      );
      if (exitCode === 0) exitCode = 1;
    }
    if (treeCleanupComplete) {
      rmSync(root, { recursive: true, force: true });
    } else {
      process.stderr.write(`[tlh] retaining ${root}; an owned process tree did not exit\n`);
      if (exitCode === 0) exitCode = 1;
    }
  }

  // After cleanup, honour any recorded signal with the conventional exit code.
  if (pendingSignal !== null) return signalExitCode(pendingSignal);
  return exitCode;
}

/**
 * @param {string[]} [argv]
 * @param {Parameters<typeof runWithTmpdirGuard>[0]} [opts]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2), opts = {}) {
  const dot = argv.includes("--dot");
  // Release jobs split at suite boundaries to keep the full TAP minimums.
  const selectors = argv.filter((arg) => arg.startsWith("--release-suite"));
  if (selectors.length === 0) return runWithTmpdirGuard({ dot, ...opts });
  const suite = /^--release-suite=(root|unit|integration|e2e)$/.exec(selectors[0])?.[1];
  if (selectors.length !== 1 || !suite) {
    process.stderr.write("Expected one --release-suite=root|unit|integration|e2e\n");
    return 2;
  }
  return runWithTmpdirGuard({
    dot,
    ...opts,
    ...(suite === "root"
      ? { skipSubagentSuites: true }
      : { testFiles: [], subagentSuites: [suite] }),
  });
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  process.exitCode = await main();
}
