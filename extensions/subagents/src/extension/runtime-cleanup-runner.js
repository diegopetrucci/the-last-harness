// Generated from extensions/subagents/src/extension/runtime-cleanup-runner.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupRuntimeDirs } from "./runtime-cleanup.js";
import { acquireDirectoryLock, LifecycleLockExhaustedError, } from "../runs/shared/lifecycle-state.js";
import { writeAtomicJson } from "../shared/atomic-json.js";
import { RUNTIME_CLEANUP_MARKER_NAME, CLEANUP_MARKER_FRESH_WINDOW_MS, } from "./runtime-cleanup-constants.js";
import { TEMP_ROOT_DIR } from "../shared/types.js";
export function runCleanupRunner(deps = {}) {
    const cleanup = deps.cleanup ?? cleanupRuntimeDirs;
    const markerPath = deps.markerPath ?? path.join(TEMP_ROOT_DIR, RUNTIME_CLEANUP_MARKER_NAME);
    const now = deps.now ?? (() => Date.now());
    const exit = deps.exit ?? ((code) => process.exit(code));
    let release;
    try {
        release = acquireDirectoryLock(markerPath + ".lock", { retryDelaysMs: [] }, () => "Cleanup already running");
    }
    catch (error) {
        if (error instanceof LifecycleLockExhaustedError)
            return;
        throw error;
    }
    let failed = false;
    try {
        try {
            const last = JSON.parse(fs.readFileSync(markerPath, "utf8"))?.completed;
            if (typeof last === "number") {
                const age = now() - last;
                if (age >= 0 && age < CLEANUP_MARKER_FRESH_WINDOW_MS)
                    return;
            }
        }
        catch {
        }
        cleanup();
        try {
            const completed = now();
            writeAtomicJson(markerPath, { completed });
            const ts = new Date(completed);
            fs.utimesSync(markerPath, ts, ts);
        }
        catch {
        }
    }
    catch (error) {
        process.stderr.write(`[pi-subagents] runtime-cleanup-runner: cleanupRuntimeDirs failed: ${error instanceof Error ? error.message : String(error)}\n`);
        failed = true;
    }
    finally {
        release();
    }
    if (failed)
        exit(1);
}
function _realpath(p) {
    try {
        return fs.realpathSync(p);
    }
    catch {
        return path.resolve(p);
    }
}
const _thisFile = fileURLToPath(import.meta.url);
if (_realpath(process.argv[1] ?? "") === _realpath(_thisFile)) {
    runCleanupRunner();
}
