// Generated from extensions/subagents/src/runs/background/finished-runs.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicJson } from "../../shared/atomic-json.js";
import { readRawAttributionStatus } from "../../shared/utils.js";
import { ROOT_STATES } from "./async-status-boundary.js";
const LIST_FORMAT = `1:${[...ROOT_STATES].join(",")}`;
const MIN_UNCHANGED_MS = 5_000;
function readList(listPath) {
    const list = readRawAttributionStatus(listPath);
    const runs = list?.format === LIST_FORMAT ? list.runs : undefined;
    return new Map(typeof runs === "object" && runs !== null ? Object.entries(runs) : []);
}
export function openFinishedRuns(listPath, asyncDirRoot, scanStartedAt) {
    const listed = readList(listPath);
    const finished = new Map();
    const candidates = new Map();
    let added = false;
    return {
        isUnchanged(entry) {
            let stat;
            try {
                stat = fs.lstatSync(path.join(asyncDirRoot, entry, "status.json"), {
                    throwIfNoEntry: false,
                });
            }
            catch {
                return false;
            }
            if (!stat?.isFile())
                return false;
            const identity = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
            if (listed.get(entry) === identity) {
                finished.set(entry, identity);
                return true;
            }
            if (scanStartedAt - Math.max(stat.mtimeMs, stat.ctimeMs) >= MIN_UNCHANGED_MS)
                candidates.set(entry, identity);
            return false;
        },
        remember(entry) {
            const identity = candidates.get(entry);
            if (identity === undefined)
                return;
            finished.set(entry, identity);
            added = true;
        },
        save() {
            if (!added && finished.size === listed.size)
                return;
            try {
                writeAtomicJson(listPath, { format: LIST_FORMAT, runs: Object.fromEntries(finished) });
            }
            catch {
            }
        },
    };
}
