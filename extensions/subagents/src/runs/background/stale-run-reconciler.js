// Generated from extensions/subagents/src/runs/background/stale-run-reconciler.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import * as fs from "node:fs";
import * as path from "node:path";
import { asyncEventsPath } from "../../../../shared/subagent-temp-root.js";
import { RESULTS_DIR } from "../../shared/types.js";
import { readStatus } from "../../shared/utils.js";
import { writeAtomicJson } from "../../shared/atomic-json.js";
import { checkPidLiveness, statusStepIsTerminal, isCompletedLifecycleStepState, isTerminalLifecycleState, lifecycleGeneration, transitionLifecycleStatus, } from "../shared/lifecycle-state.js";
import { terminalResultForStatusStep } from "../../shared/terminal-result.js";
import { boundChildError } from "../shared/child-protocol.js";
import { isAsyncStatusReadError } from "./async-status-boundary.js";
import { finalizeSubagentRunTelemetry, mergeSubagentRunTelemetry, normalizeSubagentRunTelemetry, resolveSubagentTelemetryOutcome, resolveParallelSubagentTelemetryOutcome, } from "../../shared/telemetry.js";
const STALE_MESSAGE_PREFIX = "Async runner process";
const STALE_MESSAGE_SUFFIX = "exited or disappeared before writing a result. Marked run failed by stale-run reconciliation.";
const DEFAULT_STALE_ALIVE_PID_MS = 24 * 60 * 60 * 1000;
const STALE_REPAIR_GUARD_FAILED = Symbol("stale-repair-guard-failed");
function safeStatus(asyncDir, options = {}) {
    try {
        return readStatus(asyncDir, { ...options, cache: false });
    }
    catch (error) {
        if (isAsyncStatusReadError(error))
            throw error;
        return null;
    }
}
function appendRepairEvent(filePath, payload) {
    try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
        fs.appendFileSync(filePath, `${JSON.stringify(payload)}\n`, "utf8");
    }
    catch {
    }
}
const validPid = (value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const staleMessage = (pid) => boundChildError(`${STALE_MESSAGE_PREFIX} ${pid} ${STALE_MESSAGE_SUFFIX}`);
const staleAlivePidMessage = (pid, ageMs) => boundChildError(`Async runner process ${pid} still has a live PID, but status has not updated for ${ageMs}ms. Marked run failed by stale-run reconciliation because PID ownership cannot be verified.`);
const stoppedActivity = {
    activityState: undefined,
    idleEpisodeId: undefined,
    compaction: undefined,
    currentTool: undefined,
    currentToolArgs: undefined,
    currentToolStartedAt: undefined,
    currentPath: undefined,
};
function failedStatus(status, now, message) {
    const steps = status.steps?.map((step) => statusStepIsTerminal(step.status)
        ? step
        : {
            ...step,
            ...stoppedActivity,
            status: "failed",
            endedAt: step.endedAt ?? now,
            durationMs: step.durationMs ??
                (step.startedAt === undefined ? undefined : Math.max(0, now - step.startedAt)),
            exitCode: step.exitCode ?? 1,
            error: message,
            terminationReason: step.terminationReason ?? "process_exit",
            terminalResult: terminalResultForStatusStep(step, "failed"),
        });
    const existingTelemetry = normalizeSubagentRunTelemetry(status.telemetry);
    const repairedTelemetry = existingTelemetry
        ? finalizeSubagentRunTelemetry(existingTelemetry, existingTelemetry.outcome?.state !== undefined &&
            !["queued", "running"].includes(existingTelemetry.outcome.state)
            ? existingTelemetry.outcome
            : { state: "failed", terminationReason: "process_exit" }, now)
        : undefined;
    return {
        ...status,
        resultPublisher: "reconciler",
        ...stoppedActivity,
        state: "failed",
        pid: undefined,
        pause: undefined,
        error: message,
        endedAt: status.endedAt ?? now,
        lastUpdate: now,
        ...(steps ? { steps } : {}),
        ...(repairedTelemetry ? { telemetry: repairedTelemetry } : {}),
    };
}
function resultStep(step, message) {
    const complete = isCompletedLifecycleStepState(step.status);
    return {
        agent: step.agent,
        ...(typeof step.cwd === "string" && step.cwd.length > 0 ? { cwd: step.cwd } : {}),
        output: "",
        success: complete,
        ...(complete ? {} : { error: message }),
        ...(step.promptVariant ? { promptVariant: step.promptVariant } : {}),
        ...(step.projectAgent ? { projectAgent: step.projectAgent } : {}),
        ...(step.ticketId ? { ticketId: step.ticketId } : {}),
        ...(step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
        ...(step.exitSignal ? { exitSignal: step.exitSignal } : {}),
        ...(step.sessionFile ? { sessionFile: step.sessionFile } : {}),
        ...(step.model ? { model: step.model } : {}),
        ...(step.modelIdentity ? { modelIdentity: step.modelIdentity } : {}),
        ...(step.modelResolution ? { modelResolution: step.modelResolution } : {}),
        ...(step.attemptedModels ? { attemptedModels: step.attemptedModels } : {}),
        ...(step.modelAttempts ? { modelAttempts: step.modelAttempts } : {}),
        ...(step.terminationReason ? { terminationReason: step.terminationReason } : {}),
        ...(step.terminalResult ? { terminalResult: step.terminalResult } : {}),
    };
}
function resultArtifact(status, asyncDir, now, message) {
    const steps = status.steps ?? [];
    return {
        id: status.runId || path.basename(asyncDir),
        agent: steps[status.currentStep ?? 0]?.agent ?? steps[0]?.agent ?? "subagent",
        mode: status.mode,
        generation: lifecycleGeneration(status),
        success: false,
        state: status.state,
        summary: message,
        error: message,
        results: steps.map((step) => resultStep(step, message)),
        exitCode: 1,
        timestamp: now,
        durationMs: Math.max(0, now - status.startedAt),
        asyncDir,
        ...(status.sessionId ? { sessionId: status.sessionId } : {}),
        ...(status.projectAgents ? { projectAgents: status.projectAgents } : {}),
        ...(status.telemetry ? { telemetry: status.telemetry } : {}),
    };
}
const protectedLifecycle = (status) => status.state === "pausing" || status.pause?.kind === "awaiting_supervisor";
function commitStaleFailure(asyncDir, observed, resultPath, now, message, guard) {
    let committed;
    try {
        committed = transitionLifecycleStatus({
            asyncDir,
            expectedGeneration: lifecycleGeneration(observed),
            carryMalformedAccounting: true,
            mutate: (current) => {
                if (current.runId !== observed.runId ||
                    current.pid !== observed.pid ||
                    isTerminalLifecycleState(current.state) ||
                    !guard(current))
                    throw STALE_REPAIR_GUARD_FAILED;
                return failedStatus(current, now, message);
            },
        }).status;
        if (committed.state !== "failed")
            throw STALE_REPAIR_GUARD_FAILED;
    }
    catch {
        const latest = safeStatus(asyncDir);
        return {
            status: latest,
            repaired: false,
            resultPath,
            protectedLifecycle: latest ? protectedLifecycle(latest) : protectedLifecycle(observed),
        };
    }
    const artifact = resultArtifact(committed, asyncDir, committed.endedAt ?? now, committed.error ?? message);
    if (!fs.existsSync(resultPath))
        try {
            writeAtomicJson(resultPath, artifact);
        }
        catch {
        }
    appendRepairEvent(asyncEventsPath(asyncDir), {
        type: "subagent.run.repaired_stale",
        ts: now,
        runId: committed.runId,
        pid: observed.pid,
        resultPath,
        message,
    });
    return {
        status: committed,
        repaired: true,
        resultPath,
        message,
        protectedLifecycle: protectedLifecycle(observed),
    };
}
export { checkPidLiveness };
function readResultForRepair(resultPath, expectedId, observed) {
    try {
        if (!fs.existsSync(resultPath))
            return undefined;
        const parsed = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
            return undefined;
        const rec = parsed;
        if (typeof rec.state !== "string")
            return undefined;
        if ([rec.id, rec.runId].some((id) => id !== undefined && id !== expectedId) ||
            (rec.sessionId !== undefined && rec.sessionId !== observed.sessionId) ||
            (rec.mode !== undefined && rec.mode !== observed.mode) ||
            (rec.generation !== undefined && !Number.isSafeInteger(rec.generation)) ||
            (rec.success !== undefined && typeof rec.success !== "boolean") ||
            (rec.results !== undefined && !Array.isArray(rec.results)))
            return undefined;
        return {
            generation: typeof rec.generation === "number" && Number.isSafeInteger(rec.generation)
                ? rec.generation
                : undefined,
            state: rec.state,
            success: typeof rec.success === "boolean" ? rec.success : undefined,
            results: Array.isArray(rec.results)
                ? rec.results
                : undefined,
            telemetry: normalizeSubagentRunTelemetry(rec.telemetry),
        };
    }
    catch {
        return undefined;
    }
}
function repairStatusFromResult(asyncDir, observed, resultPath, now) {
    const expectedRunId = observed.runId || path.basename(asyncDir);
    const repair = readResultForRepair(resultPath, expectedRunId, observed);
    if (!repair)
        return undefined;
    const isComplete = repair.state === "complete" || repair.state === "completed";
    const isFailed = repair.state === "failed";
    if (!isComplete && !isFailed)
        return undefined;
    if (repair.success !== undefined && repair.success !== isComplete)
        return undefined;
    const observedGeneration = lifecycleGeneration(observed);
    if (typeof repair.generation === "number" && repair.generation !== observedGeneration)
        return undefined;
    const observedPid = observed.pid;
    let committed;
    try {
        committed = transitionLifecycleStatus({
            asyncDir,
            expectedGeneration: observedGeneration,
            carryMalformedAccounting: true,
            mutate: (current) => {
                if (isTerminalLifecycleState(current.state))
                    throw STALE_REPAIR_GUARD_FAILED;
                if (current.pid !== observedPid)
                    throw STALE_REPAIR_GUARD_FAILED;
                if (current.runId !== observed.runId ||
                    current.sessionId !== observed.sessionId ||
                    current.mode !== observed.mode)
                    throw STALE_REPAIR_GUARD_FAILED;
                const children = new Map();
                for (const [position, child] of (repair.results ?? []).entries()) {
                    if (!child ||
                        typeof child !== "object" ||
                        typeof child.success !== "boolean" ||
                        (isComplete && !child.success))
                        throw STALE_REPAIR_GUARD_FAILED;
                    const index = child.index === undefined ? position : child.index;
                    if (typeof index !== "number" ||
                        !Number.isSafeInteger(index) ||
                        index < 0 ||
                        !current.steps?.[index] ||
                        children.has(index) ||
                        (child.agent !== undefined && child.agent !== current.steps[index].agent))
                        throw STALE_REPAIR_GUARD_FAILED;
                    children.set(index, child);
                }
                if (!children.size && current.mode === "single" && current.steps?.length === 1)
                    children.set(0, { success: isComplete });
                const mergedTelemetry = mergeSubagentRunTelemetry(repair.telemetry, current.telemetry);
                const isTerminalTelemetryState = (state) => state === "completed" ||
                    state === "failed" ||
                    state === "cancelled" ||
                    state === "paused";
                const resultOutcome = mergedTelemetry?.outcome;
                const runOutcome = resultOutcome && isTerminalTelemetryState(resultOutcome.state)
                    ? resultOutcome
                    : resolveSubagentTelemetryOutcome({
                        state: repair.state,
                        success: isComplete,
                        terminationReason: isFailed ? "process_exit" : undefined,
                    });
                let repairedTelemetry = mergedTelemetry;
                if (repairedTelemetry) {
                    const updatedSteps = repairedTelemetry.steps.map((step) => {
                        if (step.outcome && isTerminalTelemetryState(step.outcome.state))
                            return step;
                        const child = children.get(step.index);
                        if (!child)
                            return { ...step, ...(runOutcome ? { outcome: runOutcome } : {}) };
                        const childOutcome = resolveSubagentTelemetryOutcome({
                            success: child.success === true,
                            terminationReason: typeof child.terminationReason === "string"
                                ? child.terminationReason
                                : isFailed
                                    ? "process_exit"
                                    : undefined,
                        });
                        return { ...step, ...(childOutcome ? { outcome: childOutcome } : {}) };
                    });
                    const aggregateOutcome = updatedSteps.length > 1
                        ? (resolveParallelSubagentTelemetryOutcome(updatedSteps.map((s) => (s.outcome ? { ...s.outcome } : {}))) ?? runOutcome)
                        : runOutcome;
                    repairedTelemetry = {
                        ...repairedTelemetry,
                        steps: updatedSteps,
                        ...(aggregateOutcome ? { outcome: aggregateOutcome } : {}),
                    };
                }
                const repairedSteps = current.steps?.map((step, index) => {
                    const child = children.get(index);
                    if (isCompletedLifecycleStepState(step.status) ||
                        step.status === "failed" ||
                        step.status === "cancelled") {
                        const completed = isCompletedLifecycleStepState(step.status);
                        if ((isComplete && !completed) || (child && child.success !== completed))
                            throw STALE_REPAIR_GUARD_FAILED;
                        return step;
                    }
                    if (!child)
                        throw STALE_REPAIR_GUARD_FAILED;
                    const childSuccess = child.success === true;
                    return {
                        ...step,
                        ...stoppedActivity,
                        status: childSuccess ? "complete" : "failed",
                        endedAt: step.endedAt ?? now,
                        exitCode: childSuccess ? (step.exitCode ?? 0) : (step.exitCode ?? 1),
                        ...(typeof child?.error === "string" ? { error: child.error } : {}),
                        terminationReason: step.terminationReason ?? (childSuccess ? undefined : "process_exit"),
                        terminalResult: terminalResultForStatusStep(step, childSuccess ? "complete" : "failed"),
                    };
                });
                return {
                    ...current,
                    resultPublisher: "reconciler",
                    ...stoppedActivity,
                    state: isComplete ? "complete" : "failed",
                    pid: undefined,
                    error: isFailed ? (current.error ?? "Async run failed.") : undefined,
                    endedAt: current.endedAt ?? now,
                    lastUpdate: now,
                    ...(repairedSteps ? { steps: repairedSteps } : {}),
                    ...(repairedTelemetry ? { telemetry: repairedTelemetry } : {}),
                };
            },
        }).status;
    }
    catch {
        const latest = safeStatus(asyncDir);
        return { status: latest ?? observed, repaired: false, resultPath };
    }
    appendRepairEvent(asyncEventsPath(asyncDir), {
        type: "subagent.run.repaired_stale",
        ts: now,
        runId: committed.runId,
        resultPath,
        message: `Stale run repaired from existing result artifact (state=${committed.state}).`,
    });
    return { status: committed, repaired: true, resultPath };
}
export function reconcileAsyncRun(asyncDir, options = {}) {
    const observed = safeStatus(asyncDir, options.statusRead);
    if (!observed)
        return { status: null, repaired: false };
    const runId = observed.runId || path.basename(asyncDir);
    const resultPath = path.join(options.resultsDir ?? RESULTS_DIR, `${runId}.json`);
    if (isTerminalLifecycleState(observed.state) || !validPid(observed.pid)) {
        if (!isTerminalLifecycleState(observed.state) && !validPid(observed.pid)) {
            const resultRepair = repairStatusFromResult(asyncDir, observed, resultPath, options.now?.() ?? Date.now());
            if (resultRepair)
                return resultRepair;
        }
        return { status: observed, repaired: false, resultPath };
    }
    const pid = observed.pid;
    const liveness = checkPidLiveness(pid, options.kill);
    if (liveness !== "dead" && observed.state !== "running")
        return { status: observed, repaired: false, resultPath };
    const now = options.now?.() ?? Date.now();
    if (liveness !== "dead") {
        const staleAfterMs = options.staleAlivePidMs ?? DEFAULT_STALE_ALIVE_PID_MS;
        const lastUpdate = observed.lastUpdate ?? observed.startedAt;
        const ageMs = now - lastUpdate;
        if (ageMs <= staleAfterMs)
            return { status: observed, repaired: false, resultPath };
        return commitStaleFailure(asyncDir, observed, resultPath, now, staleAlivePidMessage(pid, ageMs), (current) => current.state === "running" &&
            now - (current.lastUpdate ?? current.startedAt) > staleAfterMs);
    }
    return commitStaleFailure(asyncDir, observed, resultPath, now, staleMessage(pid), () => checkPidLiveness(pid, options.kill) === "dead");
}
