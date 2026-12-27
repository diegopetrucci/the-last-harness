// Generated from extensions/subagents/src/shared/types.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import * as path from "node:path";
import { resolveTempRootDir } from "../../../shared/subagent-temp-root.js";
import { MAX_PARALLEL_CONCURRENCY, MAX_TOP_LEVEL_PARALLEL_TASKS } from "./parallel-limits.js";
export const OUTPUT_MODES = ["inline", "file-only"];
const PROMPT_VARIANTS = ["normal", "ticket-free"];
export function isSubagentPromptVariant(value) {
    return PROMPT_VARIANTS.some((variant) => value === variant);
}
export function normalizeSubagentPromptVariant(value) {
    return value === "ticket-free" ? "ticket-free" : "normal";
}
export function normalizeSubagentRunMode(value) {
    return value === "parallel" ? "parallel" : "single";
}
export const SUBAGENT_LIFECYCLE_ARTIFACT_VERSION = 1;
export const SUBAGENT_ASYNC_STARTED_EVENT = "subagent:async-started";
export const SUBAGENT_ASYNC_COMPLETE_EVENT = "subagent:async-complete";
export const SUBAGENT_ASYNC_OWNER_COMPLETE_EVENT = "subagent:async-owner-complete";
export const SUBAGENT_CONTROL_EVENT = "subagent:control-event";
export const SUBAGENT_ASYNC_RESTORED_EVENT = "subagent:async-restored";
export const DEFAULT_MAX_OUTPUT = {
    bytes: 200 * 1024,
    lines: 5000,
};
export const DEFAULT_ARTIFACT_CONFIG = {
    mode: "compact",
    enabled: true,
    includeInput: false,
    includeOutput: true,
    includeJsonl: false,
    includeTranscript: false,
    includeChildEventProjections: false,
    includeMetadata: true,
    cleanupDays: 7,
};
export { MAX_TOP_LEVEL_PARALLEL_TASKS };
export { resolveTempRootDir };
export const TEMP_ROOT_DIR = resolveTempRootDir();
export const RESULTS_DIR = path.join(TEMP_ROOT_DIR, "async-subagent-results");
export const ASYNC_DIR = path.join(TEMP_ROOT_DIR, "async-subagent-runs");
export const FINISHED_RUNS_PATH = path.join(TEMP_ROOT_DIR, "async-subagent-finished-runs.json");
export const TEMP_ARTIFACTS_DIR = path.join(TEMP_ROOT_DIR, "artifacts");
export const WIDGET_KEY = "subagent-async";
export const SLASH_TEXT_RESULT_TYPE = "subagent-slash-text-result";
export const POLL_INTERVAL_MS = 250;
export const MAX_WIDGET_JOBS = 4;
export const SUBAGENT_ACTIONS = [
    "list",
    "get",
    "status",
    "interrupt",
    "resume",
    "steer",
    "doctor",
];
function normalizeTopLevelParallelValue(value) {
    const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
    if (!Number.isInteger(parsed) || parsed < 1)
        return undefined;
    return parsed;
}
export function resolveTopLevelParallelMaxTasks(value) {
    const normalized = normalizeTopLevelParallelValue(value);
    return normalized === undefined
        ? MAX_TOP_LEVEL_PARALLEL_TASKS
        : Math.min(normalized, MAX_TOP_LEVEL_PARALLEL_TASKS);
}
export function resolveTopLevelParallelConcurrency(configValue) {
    return normalizeTopLevelParallelValue(configValue) ?? MAX_PARALLEL_CONCURRENCY;
}
export function getAsyncConfigPath(suffix) {
    return path.join(TEMP_ROOT_DIR, `async-cfg-${suffix}.json`);
}
function formatBytes(bytes) {
    if (bytes < 1024)
        return `${bytes}B`;
    if (bytes < 1024 * 1024)
        return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
export function truncateOutput(output, config, artifactPath) {
    const lines = output.split("\n");
    const bytes = Buffer.byteLength(output, "utf-8");
    if (bytes <= config.bytes && lines.length <= config.lines) {
        return { text: output, truncated: false };
    }
    let truncatedLines = lines;
    if (lines.length > config.lines) {
        truncatedLines = lines.slice(0, config.lines);
    }
    let result = truncatedLines.join("\n");
    if (Buffer.byteLength(result, "utf-8") > config.bytes) {
        let low = 0;
        let high = result.length;
        while (low < high) {
            const mid = Math.floor((low + high + 1) / 2);
            if (Buffer.byteLength(result.slice(0, mid), "utf-8") <= config.bytes) {
                low = mid;
            }
            else {
                high = mid - 1;
            }
        }
        result = result.slice(0, low);
    }
    const keptLines = result.split("\n").length;
    const marker = `[TRUNCATED: showing first ${keptLines} of ${lines.length} lines, ${formatBytes(Buffer.byteLength(result))} of ${formatBytes(bytes)}${artifactPath ? ` - full output at ${artifactPath}` : ""}]\n`;
    return {
        text: marker + result,
        truncated: true,
        originalBytes: bytes,
        originalLines: lines.length,
        artifactPath,
    };
}
export const SUPERVISOR_PAUSE_REASONS = ["need_decision", "interview_request"];
export function isSupervisorPauseReason(reason) {
    return SUPERVISOR_PAUSE_REASONS.some((value) => value === reason);
}
