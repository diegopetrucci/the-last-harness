// Generated from extensions/subagents/src/runs/background/resume-evidence.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import * as fs from "node:fs";
import * as path from "node:path";
const MAX_ASYNC_RUN_ID_LENGTH = 128;
export function asyncRunIdError(value) {
    if (typeof value !== "string" || value.trim() === "")
        return "id must not be empty.";
    if (value.length > MAX_ASYNC_RUN_ID_LENGTH) {
        return `id must be at most ${MAX_ASYNC_RUN_ID_LENGTH} characters.`;
    }
    if (!isPathFreeRunId(value))
        return "id must be an async run id or prefix, not a path.";
    return undefined;
}
export function isPathFreeRunId(value) {
    return (value !== "." &&
        !hasUnsafeIdentifierCharacters(value) &&
        !path.isAbsolute(value) &&
        !/[\\/]/.test(value) &&
        !value.includes(".."));
}
function hasUnsafeIdentifierCharacters(value) {
    return [...value].some((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029;
    });
}
const MAX_SESSION_PATH_CHARS = 4_096;
export const BUDGET_EXHAUSTION_GUIDANCE = "Budget exhausted: this child instance is permanently expired. Inspect partial output, artifacts, and files before deciding on a fresh dispatch; do not resume or mechanically redispatch the unchanged task.";
export function isRoleBudgetExhausted(value) {
    return (value.timeoutOwner === "role" &&
        (value.timedOut === true || value.terminationReason === "timed_out"));
}
export function normalizeSessionPath(value) {
    return typeof value === "string" && value.length > 0 && value.length <= MAX_SESSION_PATH_CHARS
        ? value
        : undefined;
}
export function hasExistingSessionFile(value) {
    const sessionPath = normalizeSessionPath(value);
    return sessionPath !== undefined && fs.existsSync(sessionPath);
}
export function isValidChildIndex(value, childCount) {
    return (typeof value === "number" &&
        Number.isFinite(value) &&
        Number.isInteger(value) &&
        value >= 0 &&
        value < childCount);
}
export function selectResumeChild(children, childCount, tieBreak = "index") {
    for (const status of ["failed", "paused", "completed"]) {
        let selected;
        for (const child of children) {
            if (child.status !== status || isRoleBudgetExhausted(child))
                continue;
            const { index, sessionPath } = child;
            if (!isValidChildIndex(index, childCount) || (selected && selected.index <= index))
                continue;
            if (!hasExistingSessionFile(sessionPath))
                continue;
            selected = { index, sessionPath, childCount };
            if (tieBreak === "watcher")
                return selected;
        }
        if (selected)
            return selected;
    }
    return undefined;
}
