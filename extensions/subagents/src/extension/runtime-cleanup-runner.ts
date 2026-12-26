/**
 * Detached runtime-cleanup runner.
 *
 * Spawned by the parent extension registration to perform cleanup without
 * blocking first render. Runs cleanupRuntimeDirs() then refreshes the
 * marker mtime so the throttle window resets. On error, exits non-zero
 * without touching the marker so the next launch retries sooner.
 *
 * This file is executed as a standalone Node process; importing it must have
 * no side effects — the entrypoint guard at the bottom ensures that.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupRuntimeDirs } from "./runtime-cleanup.ts";
import {
  acquireDirectoryLock,
  LifecycleLockExhaustedError,
} from "../runs/shared/lifecycle-state.ts";
import { writeAtomicJson } from "../shared/atomic-json.ts";
import {
  RUNTIME_CLEANUP_MARKER_NAME,
  CLEANUP_MARKER_FRESH_WINDOW_MS,
} from "./runtime-cleanup-constants.ts";
import { TEMP_ROOT_DIR } from "../shared/types.ts";

export interface RuntimeCleanupRunnerDeps {
  cleanup?: () => void;
  markerPath?: string;
  now?: () => number;
  exit?: (code: number) => never;
}

export function runCleanupRunner(deps: RuntimeCleanupRunnerDeps = {}): void {
  const cleanup = deps.cleanup ?? cleanupRuntimeDirs;
  const markerPath = deps.markerPath ?? path.join(TEMP_ROOT_DIR, RUNTIME_CLEANUP_MARKER_NAME);
  const now = deps.now ?? (() => Date.now());
  const exit = deps.exit ?? ((code: number) => process.exit(code) as never);

  let release: () => void;
  try {
    release = acquireDirectoryLock(
      markerPath + ".lock",
      { retryDelaysMs: [] },
      () => "Cleanup already running",
    );
  } catch (error) {
    if (error instanceof LifecycleLockExhaustedError) return;
    throw error;
  }
  let failed = false;
  try {
    try {
      // Schedulers backdate the mtime for their spawn lease. Only a sweep
      // that actually completed can publish the timestamp in the file.
      const last: unknown = JSON.parse(fs.readFileSync(markerPath, "utf8"))?.completed;
      if (typeof last === "number") {
        const age = now() - last;
        if (age >= 0 && age < CLEANUP_MARKER_FRESH_WINDOW_MS) return;
      }
    } catch {
      // First launch or a legacy empty marker.
    }
    cleanup();
    try {
      const completed = now();
      writeAtomicJson(markerPath, { completed });
      const ts = new Date(completed);
      fs.utimesSync(markerPath, ts, ts);
    } catch {
      // A missed throttle update is best effort.
    }
  } catch (error) {
    process.stderr.write(
      `[pi-subagents] runtime-cleanup-runner: cleanupRuntimeDirs failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    failed = true;
  } finally {
    release();
  }
  if (failed) exit(1);
}

// ---------------------------------------------------------------------------
// Entrypoint guard — only run when this file is the process entrypoint.
// Uses fs.realpathSync on both sides so that a symlinked launch path still
// matches the real path returned by fileURLToPath(import.meta.url) in Node
// ESM. Falls back to path.resolve if realpath throws (e.g. path does not
// exist yet on an unusual platform).
// ---------------------------------------------------------------------------
function _realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
const _thisFile = fileURLToPath(import.meta.url);
if (_realpath(process.argv[1] ?? "") === _realpath(_thisFile)) {
  runCleanupRunner();
}
