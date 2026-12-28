// Generated from extensions/subagents/src/runs/background/async-status-boundary.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { parsePersistedChildLocationSnapshot } from "../../shared/child-location.js";
import { parseContextPressureCrossedThresholds, parseContextPressureProjection, parseContextUsageDiagnostics, parseSubagentTerminationReason, } from "../../shared/context-diagnostics.js";
import { safeTerminalText } from "../../shared/display-text.js";
import { normalizeProjectAgentIdentity } from "../../agents/project-agent-loader.js";
import { normalizeChildProcessCleanup } from "../shared/process-group-cleanup.js";
import { parseSubagentTerminalResult } from "../../shared/terminal-result.js";
import { persistedTicketId } from "../shared/ticket-context.js";
import { isSubagentPromptVariant } from "../../shared/types.js";
function safeStatusReadCause(cause) {
    if (typeof cause !== "object" || cause === null || Array.isArray(cause))
        return undefined;
    const value = cause;
    const safe = {};
    if (typeof value.code === "string")
        safe.code = value.code;
    if (typeof value.path === "string")
        safe.path = value.path;
    if (typeof value.syscall === "string")
        safe.syscall = value.syscall;
    return Object.keys(safe).length > 0 ? safe : undefined;
}
export class AsyncStatusReadError extends Error {
    name = "AsyncStatusReadError";
    asyncDir;
    statusPath;
    failure;
    constructor(input) {
        const cause = input.failure === "unreadable" ? safeStatusReadCause(input.cause) : undefined;
        super(input.message, cause === undefined ? undefined : { cause });
        this.asyncDir = input.asyncDir;
        this.statusPath = input.statusPath;
        this.failure = input.failure;
    }
}
export function isAsyncStatusReadError(error) {
    return error instanceof AsyncStatusReadError;
}
export const MAX_UNREADABLE_STATUS_REPORTS = 20;
export function formatUnreadableStatus(statusPath) {
    return `unreadable status at ${safeTerminalText(statusPath)}`;
}
function isRecordValue(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
const sharedStates = [
    "running",
    "pausing",
    "complete",
    "completed",
    "failed",
    "paused",
    "continued",
    "cancelled",
];
export const ROOT_STATES = new Set(["queued", ...sharedStates]);
const STEP_STATES = new Set(["pending", ...sharedStates]);
function isCompletion(value) {
    return value === "complete" || value === "completed" || value === "continued";
}
export function canonicalLifecycleState(value) {
    if (isCompletion(value))
        return "complete";
    return typeof value === "string" && ROOT_STATES.has(value)
        ? value
        : "failed";
}
export function resolveAsyncResultState(result) {
    if (typeof result.state === "string" && ROOT_STATES.has(result.state))
        return canonicalLifecycleState(result.state);
    if (result.success === true)
        return typeof result.exitCode === "number" && result.exitCode !== 0 ? "failed" : "complete";
    if (result.exitCode === 0 ||
        (typeof result.summary === "string" && result.summary.startsWith("Paused after interrupt.")))
        return "paused";
    return "failed";
}
export function canSuggestResultResume(state) {
    return state === "complete" || state === "failed" || state === "paused";
}
export function canonicalLifecycleStepState(value) {
    if (isCompletion(value))
        return "complete";
    return typeof value === "string" && STEP_STATES.has(value)
        ? value
        : "failed";
}
function invalidStatus(asyncDir, statusPath, message) {
    return new AsyncStatusReadError({
        asyncDir,
        statusPath,
        failure: "invalid",
        message,
    });
}
function finiteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
}
const ACTIVITY_TIMES = ["lastActivityAt", "currentToolStartedAt"];
const ACTIVITY_COUNTS = ["turnCount", "toolCount", "steerCount", "lastSteerAt"];
const TIME_LIMITS = ["timeoutMs", "deadlineAt"];
const ROOT_FINITE_FIELDS = [
    ...ACTIVITY_TIMES,
    ...ACTIVITY_COUNTS,
    "endedAt",
    "lastUpdate",
    ...TIME_LIMITS,
    "currentStep",
    "pendingAppends",
    "pid",
];
const STEP_FINITE_FIELDS = [
    ...ACTIVITY_TIMES,
    "interruptRequestedAt",
    ...ACTIVITY_COUNTS,
    "startedAt",
    "endedAt",
    "durationMs",
    ...TIME_LIMITS,
];
function validateOptionalFiniteFields(asyncDir, statusPath, value, fields, prefix) {
    for (const field of fields) {
        if (value[field] !== undefined && !finiteNumber(value[field]))
            throw invalidStatus(asyncDir, statusPath, `${prefix}${field} must be a finite number.`);
    }
}
export function validateStatusProjection(status, asyncDir, statusPath) {
    const invalid = (message) => invalidStatus(asyncDir, statusPath, message);
    if (status.currentStep !== undefined &&
        (!Number.isSafeInteger(status.currentStep) ||
            status.currentStep < 0 ||
            (status.steps?.length && status.currentStep >= status.steps.length)))
        throw invalid("currentStep is outside the step range.");
    const versioned = status.lifecycleArtifactVersion === 1;
    for (const row of [status, ...(status.steps ?? [])]) {
        if (row.timedOut !== undefined && typeof row.timedOut !== "boolean")
            throw invalid("timedOut must be a boolean.");
        if (versioned &&
            row.startedAt !== undefined &&
            row.endedAt !== undefined &&
            row.endedAt < row.startedAt)
            throw invalid("endedAt precedes startedAt.");
    }
    if (!versioned)
        return;
    if (["complete", "completed", "cancelled", "failed", "paused"].includes(status.state) &&
        status.steps?.some((step) => step.status === "running" || step.status === "pausing"))
        throw invalid("A terminal run cannot have an active step.");
}
function validateCoreStatus(asyncDir, statusPath, value) {
    if (!isRecordValue(value))
        throw invalidStatus(asyncDir, statusPath, "status must be an object.");
    if (value.runId !== undefined && typeof value.runId !== "string")
        throw invalidStatus(asyncDir, statusPath, "runId must be a string.");
    if (value.mode !== undefined &&
        (typeof value.mode !== "string" || !["single", "parallel", "chain"].includes(value.mode))) {
        throw invalidStatus(asyncDir, statusPath, "mode is invalid.");
    }
    if (typeof value.state !== "string")
        throw invalidStatus(asyncDir, statusPath, "state must be a string.");
    if (value.mode !== undefined && !finiteNumber(value.startedAt))
        throw invalidStatus(asyncDir, statusPath, "startedAt must be a finite number.");
    else if (value.startedAt !== undefined && !finiteNumber(value.startedAt))
        throw invalidStatus(asyncDir, statusPath, "startedAt must be a finite number.");
    validateOptionalFiniteFields(asyncDir, statusPath, value, ROOT_FINITE_FIELDS, "");
    if (value.steps !== undefined && !Array.isArray(value.steps))
        throw invalidStatus(asyncDir, statusPath, "steps must be an array.");
    for (const [index, step] of (value.steps ?? []).entries()) {
        if (!isRecordValue(step))
            throw invalidStatus(asyncDir, statusPath, `steps[${index}] must be an object.`);
        if (typeof step.agent !== "string")
            throw invalidStatus(asyncDir, statusPath, `steps[${index}].agent must be a string.`);
        if (Object.hasOwn(step, "promptVariant") && !isSubagentPromptVariant(step.promptVariant))
            throw invalidStatus(asyncDir, statusPath, `steps[${index}].promptVariant must be "normal" or "ticket-free".`);
        validateOptionalFiniteFields(asyncDir, statusPath, step, STEP_FINITE_FIELDS, `steps[${index}].`);
        if (typeof step.status !== "string" || !STEP_STATES.has(step.status))
            throw invalidStatus(asyncDir, statusPath, `steps[${index}].status is invalid.`);
    }
    if (value.sessionId !== undefined && typeof value.sessionId !== "string")
        throw invalidStatus(asyncDir, statusPath, "sessionId must be a string.");
    if (value.awaited !== undefined && typeof value.awaited !== "boolean")
        throw invalidStatus(asyncDir, statusPath, "awaited must be a boolean.");
}
function normalizePersistedActivityState(value) {
    return value === "needs_attention" ? value : undefined;
}
function normalizePersistedCompaction(value) {
    if (!isRecordValue(value))
        return undefined;
    const reason = value.reason;
    return reason === "manual" || reason === "threshold" || reason === "overflow"
        ? { reason }
        : undefined;
}
const normalizeLifecycleState = canonicalLifecycleState;
const normalizeStepState = canonicalLifecycleStepState;
export const CONTINUATION_PHASES = new Set([
    "claimed",
    "reserved",
    "launched",
    "completed",
    "continued",
]);
const DEFAULT_MAX_TOKEN_BYTES = 120;
export const SAFE_LIFECYCLE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
export function boundedToken(value, maxBytes = DEFAULT_MAX_TOKEN_BYTES) {
    if (typeof value !== "string")
        return undefined;
    const token = value.trim();
    return token && Buffer.byteLength(token, "utf8") <= maxBytes && SAFE_LIFECYCLE_TOKEN.test(token)
        ? token
        : undefined;
}
function hasContinuationMetadata(value) {
    if (!isRecordValue(value))
        return false;
    return ((typeof value.phase === "string" && CONTINUATION_PHASES.has(value.phase)) ||
        boundedToken(value.claimToken) !== undefined ||
        boundedToken(value.continuationRunId) !== undefined ||
        ["claimedAt", "ownerPid", "launchedAt", "completedAt", "continuedAt"].some((field) => field === "ownerPid"
            ? typeof value[field] === "number" && Number.isSafeInteger(value[field]) && value[field] > 0
            : typeof value[field] === "number" && Number.isFinite(value[field])));
}
export function continuationKey(value) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
        return String(value);
    if (typeof value !== "string" || !/^\d+$/.test(value))
        return undefined;
    const index = Number(value);
    return Number.isSafeInteger(index) ? String(index) : undefined;
}
function continuationMetadataForIndex(value, index) {
    if (!isRecordValue(value))
        return undefined;
    const expected = String(index);
    const candidate = Object.entries(value).find(([key]) => continuationKey(key) === expected)?.[1];
    return isRecordValue(candidate) ? candidate : undefined;
}
function projectLegacyContinuationMetadata(status, rootWasContinued, continuedIndexes) {
    const source = isRecordValue(status.lifecycle) ? status.lifecycle : {};
    let lifecycle = source;
    let byIndex = isRecordValue(source.continuationsByIndex)
        ? { ...source.continuationsByIndex }
        : undefined;
    if (rootWasContinued &&
        !hasContinuationMetadata(source.continuation) &&
        !hasContinuationMetadata(continuationMetadataForIndex(source.continuationsByIndex, 0))) {
        lifecycle = { ...lifecycle, continuation: { phase: "completed" } };
    }
    for (const index of continuedIndexes) {
        const existing = continuationMetadataForIndex(byIndex, index);
        const rootEquivalent = index === 0 && hasContinuationMetadata(lifecycle.continuation);
        if (existing !== undefined && hasContinuationMetadata(existing))
            continue;
        if (rootEquivalent)
            continue;
        byIndex ??= {};
        byIndex[String(index)] = { phase: "completed" };
    }
    if (byIndex)
        lifecycle = { ...lifecycle, continuationsByIndex: byIndex };
    if (lifecycle !== source)
        status.lifecycle = lifecycle;
}
export function parsePersistedAsyncStatus(value, asyncDir, statusPath) {
    validateCoreStatus(asyncDir, statusPath, value);
    validateStatusProjection(value, asyncDir, statusPath);
    const status = value;
    const rootWasContinued = status.state === "continued";
    const continuedIndexes = (status.steps ?? [])
        .map((step, index) => (step.status === "continued" ? index : undefined))
        .filter((index) => index !== undefined);
    status.state = normalizeLifecycleState(status.state);
    const terminalResult = parseSubagentTerminalResult(status.terminalResult);
    if (Object.hasOwn(status, "terminalResult") && !terminalResult)
        throw invalidStatus(asyncDir, statusPath, "terminalResult is invalid.");
    status.terminalResult = terminalResult;
    status.activityState = normalizePersistedActivityState(status.activityState);
    Reflect.deleteProperty(status, "durableAttentionReasons");
    if (status.lifecycle !== undefined) {
        if (!isRecordValue(status.lifecycle))
            throw invalidStatus(asyncDir, statusPath, "lifecycle must be an object.");
        const generation = status.lifecycle.generation;
        if (generation !== undefined &&
            (!Number.isSafeInteger(generation) || (typeof generation === "number" && generation < 0)))
            throw invalidStatus(asyncDir, statusPath, "lifecycle.generation must be a non-negative integer.");
        if (status.lifecycle.resumeBlockedReason !== undefined &&
            status.lifecycle.resumeBlockedReason !== "supervisor_lifecycle_failure")
            throw invalidStatus(asyncDir, statusPath, "lifecycle.resumeBlockedReason is invalid.");
    }
    projectLegacyContinuationMetadata(status, rootWasContinued, continuedIndexes);
    if (status.processCleanup !== undefined) {
        const processCleanup = normalizeChildProcessCleanup(status.processCleanup);
        if (!processCleanup)
            throw invalidStatus(asyncDir, statusPath, "processCleanup is invalid.");
        status.processCleanup = processCleanup;
    }
    if (status.projectAgents !== undefined) {
        if (!Array.isArray(status.projectAgents))
            throw invalidStatus(asyncDir, statusPath, "projectAgents must be an array.");
        for (const [index, capture] of status.projectAgents.entries()) {
            if (!normalizeProjectAgentIdentity(capture))
                throw invalidStatus(asyncDir, statusPath, `projectAgents[${index}] is invalid.`);
        }
    }
    for (const [index, step] of (status.steps ?? []).entries()) {
        if (step.ticketId !== undefined) {
            const normalizedTicket = persistedTicketId(step.ticketId);
            if (normalizedTicket)
                step.ticketId = normalizedTicket;
            else
                delete step.ticketId;
        }
        step.status = normalizeStepState(step.status);
        step.activityState = normalizePersistedActivityState(step.activityState);
        step.compaction = normalizePersistedCompaction(step.compaction);
        Reflect.deleteProperty(step, "durableAttentionReasons");
        const terminalResult = parseSubagentTerminalResult(step.terminalResult);
        if (Object.hasOwn(step, "terminalResult") && !terminalResult)
            throw invalidStatus(asyncDir, statusPath, `steps[${index}].terminalResult is invalid.`);
        step.terminalResult = terminalResult;
        if (step.projectAgent !== undefined && !normalizeProjectAgentIdentity(step.projectAgent))
            throw invalidStatus(asyncDir, statusPath, `steps[${index}].projectAgent is invalid.`);
        step.contextUsage = parseContextUsageDiagnostics(step.contextUsage);
        step.contextPressure = parseContextPressureProjection(step.contextPressure);
        step.contextPressureCrossedThresholds = parseContextPressureCrossedThresholds(step.contextPressureCrossedThresholds);
        step.terminationReason = parseSubagentTerminationReason(step.terminationReason);
        step.childLocation = parsePersistedChildLocationSnapshot(step.childLocation);
    }
    return status;
}
export function latestTimestamp(...values) {
    const finite = values.filter((value) => value !== undefined && Number.isFinite(value));
    return finite.length ? Math.max(...finite) : undefined;
}
