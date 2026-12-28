import type { AwaitedRunResult } from "./awaited-run-owner.ts";
import type { KillFn } from "../../shared/types.ts";
import { isRoleBudgetExhausted } from "./resume-evidence.ts";
import { randomUUID } from "node:crypto";
import {
  appendSubagentTelemetryContinuation,
  continuationTelemetryMetadata,
  normalizeSubagentRunTelemetry,
  type SubagentRunTelemetry,
  type SubagentTelemetryLineage,
  type SubagentTelemetryProvenance,
} from "../../shared/telemetry.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentConfig, AgentScope } from "../../agents/agents.ts";
import { resolveExecutionAgentScope } from "../../agents/agent-scope.ts";
import { getArtifactsDir } from "../../shared/artifacts.ts";
import { UNCHANGED_SUPERVISOR_RESUME_MESSAGE } from "../../shared/pause-messages.ts";
import {
  admitSessionForResume,
  describeSessionRefusal,
  roleBudgetExhaustedMessage,
  type SessionAdmission,
} from "../shared/session-admission.ts";
import { sessionTicketScope, type SessionRecord } from "../shared/session-record.ts";
import { resolveCurrentSessionId } from "../../shared/session-identity.ts";
import type { ModelInfo } from "../../shared/model-info.ts";
import { resolveControlConfig } from "../shared/subagent-control.ts";
import {
  canonicalSubagentModelIdentity,
  modelReferenceFromIdentity,
} from "../shared/model-fallback.ts";
import {
  executeAsyncSingle,
  formatAsyncStartedMessage,
  reserveFreshRun,
} from "../background/async-execution.ts";
import {
  buildRevivedAsyncTask,
  continuationResumeBlock,
  readPersistedResultOwner,
  resolveAsyncResumeTarget,
  resolveAsyncRunLocation,
  resolvePersistedOwner,
} from "../background/async-resume.ts";
import {
  advanceLifecycleContinuation,
  checkPidLiveness,
  lifecycleContinuationForIndex,
  lifecycleGeneration,
  recoverStaleLifecycleContinuationStatus,
  transitionLifecycleStatus,
  withLifecycleContinuation,
  withLifecycleStatusLock,
  writeNormalizedLifecycleStatus,
} from "../shared/lifecycle-state.ts";
import {
  CHILD_MESSAGE_ACCEPTANCE_TIMEOUT_MS,
  childMessageAckPath,
  requestAsyncResume,
  waitForChildMessageAcceptance,
} from "../background/control-channel.ts";
import {
  authorizeAsyncRunOwner,
  isOwnedByCaller,
} from "../background/async-owner-authorization.ts";
import { reconcileAsyncRun } from "../background/stale-run-reconciler.ts";
import { resolveSubagentRunId, type ResolvedSubagentRunId } from "../background/run-id-resolver.ts";
import {
  assessDurableResumeContext,
  formatDurableResumeContextBlock,
  parseContextUsageDiagnostics,
  resolveEffectiveContextWindow,
} from "../../shared/context-diagnostics.ts";
import { readStatus } from "../../shared/utils.ts";
import { isAsyncStatusReadError } from "./async-status-boundary.ts";
import {
  readModelRegistrySnapshot,
  providerFallbackModelsForTarget,
  resolveSingleRunOutputBaseDir,
  unknownAgentMessage,
} from "../shared/run-support.ts";
import {
  type AsyncStatus,
  type Details,
  type ContextUsageDiagnostics,
  type ResolvedArtifactConfig,
  type SubagentModelResolution,
  type SubagentTerminalResult,
  type SubagentState,
  type SubagentToolResult,
  ASYNC_DIR,
  RESULTS_DIR,
} from "../../shared/types.ts";
import { remainingExecutionTimeMs } from "../../agents/execution-ceiling.ts";
import {
  normalizeActiveRuntimeCheckpointAt,
  normalizeActiveRuntimeMs,
} from "../shared/active-runtime.ts";
import type { AuthorizedProjectAgentRun } from "../shared/project-agent-control.ts";
import {
  authorizePersistedProjectAgentRun,
  embeddedControlRestrictionError,
} from "../shared/project-agent-control.ts";
import type { ExecutorDeps, SubagentParamsLike } from "../shared/executor-types.ts";
type AsyncResumeSourceTarget = ReturnType<typeof resolveAsyncResumeTarget> & { source: "async" };
type ResumeSourceTarget = AsyncResumeSourceTarget;

/** Persist telemetry continuation metadata into the source run's status after launch.
 * Holds the lifecycle lock while reading + writing so a concurrent settle cannot race between them.
 * @internal Exported for regression testing only. */
export function persistContinuationTelemetry(
  target: ResumeSourceTarget,
  continuationRunId: string,
): void {
  try {
    const sourceTelemetry =
      target.source === "async" && "telemetry" in target ? target.telemetry : undefined;
    const asyncDir =
      target.source === "async" && "asyncDir" in target ? target.asyncDir : undefined;
    if (!sourceTelemetry || !asyncDir) return;
    // Acquire the lifecycle lock so the read and write are atomic; a concurrent settle
    // cannot land between them and be silently overwritten by this best-effort append.
    withLifecycleStatusLock(asyncDir, (current) => {
      if (!current) return;
      // For paused-source continuations the continuation-launch transition already
      // appends lineage atomically inside its own lock; skip to avoid a redundant
      // write (appendSubagentTelemetryContinuation is idempotent, but a single
      // writer per lifecycle event is cleaner and avoids the extra lock round-trip).
      if (current.state === "paused") return;
      // For revive targets (complete/failed/cancelled) and still-active states,
      // append the continuation lineage now under the lock.
      const baseTelemetry: SubagentRunTelemetry | undefined =
        normalizeSubagentRunTelemetry(current.telemetry) ?? sourceTelemetry;
      const telemetry = appendSubagentTelemetryContinuation(baseTelemetry, {
        sourceStepIndex: "index" in target ? target.index : undefined,
        continuationRunId,
      });
      if (!telemetry) return;
      writeNormalizedLifecycleStatus(asyncDir, { ...current, telemetry });
    });
  } catch {
    // Never block a resume on telemetry persistence.
  }
}

function priorTerminalResultForResume(target: ResumeSourceTarget): {
  priorTerminalResult?: SubagentTerminalResult;
} {
  return target.kind === "revive" && target.terminalResult
    ? { priorTerminalResult: target.terminalResult }
    : {};
}

function resolveTargetTicketId(target: ResumeSourceTarget): string | undefined {
  return target.source === "async" && "ticketId" in target ? target.ticketId : undefined;
}

function formatRevivedAsyncResponse(
  target: ResumeSourceTarget,
  revivedId: string,
  details: Details,
  notice?: string,
): string {
  const privacySafeSupervisorResume =
    target.kind === "revive" &&
    target.state === "paused" &&
    (target.pauseKind === "awaiting_supervisor" || target.pauseKind === "cohort_pause");
  const lines = [
    `Revived ${target.source} subagent from ${target.runId}.`,
    `Revived run: ${revivedId}`,
    `Agent: ${target.agent}`,
    notice ? `Notice: ${notice}` : undefined,
    privacySafeSupervisorResume ? undefined : `Session: ${target.sessionFile}`,
    !privacySafeSupervisorResume && details.asyncDir ? `Async dir: ${details.asyncDir}` : undefined,
    `Status if needed: subagent({ action: "status", id: "${revivedId}" })`,
  ].filter((line): line is string => Boolean(line));
  return formatAsyncStartedMessage(lines.join("\n"));
}

function indexedLifecycleContinuation(
  status: AsyncStatus | null | undefined,
  index = 0,
): ReturnType<typeof lifecycleContinuationForIndex> {
  return lifecycleContinuationForIndex(status, index);
}

function hasReservedContinuation(status: AsyncStatus | null | undefined, index = 0): boolean {
  const continuation = indexedLifecycleContinuation(status, index);
  return Boolean(continuation?.claimToken && continuation.phase === "reserved");
}

function resolveResumeTarget(
  params: SubagentParamsLike,
  state: SubagentState,
  options: {
    asyncRequireSessionFile?: boolean;
    readOnly?: boolean;
    deferPausedContinuationGate?: boolean;
  } = {},
): ResumeSourceTarget {
  return {
    source: "async",
    ...resolveAsyncResumeTarget(
      params,
      { callerKey: state.currentSessionId ?? undefined },
      {
        requireSessionFile: options.asyncRequireSessionFile,
        readOnly: options.readOnly,
        deferPausedContinuationGate: options.deferPausedContinuationGate,
      },
    ),
  };
}

const OWNER_RECOVERY_GUIDANCE =
  "See docs/subagents.md#recovering-ownerless-or-foreign-runs for human-approved recovery.";

function ownerRejectionMessage(runId: string): string {
  return `Async run '${runId}' is owned by another session and cannot be resumed from this session (a missing, malformed or conflicting persisted owner is also rejected). Reopen the original parent session. ${OWNER_RECOVERY_GUIDANCE}`;
}

function ownerRejectionResult(runId: string): SubagentToolResult<Details> {
  return {
    content: [{ type: "text", text: ownerRejectionMessage(runId) }],
    isError: true,
    details: { mode: "management", results: [] },
  };
}

type PausedContinuationClaim = {
  /** Authoritative owner re-read under the lifecycle lock; launch with this value. */
  ownerSessionId: string;
  asyncDir: string;
  claimToken: string;
  rollbackReserved: () => void;
  markSpawned: (pid?: number) => void;
};

function revivedPressureOptions(
  target: ResumeSourceTarget,
  claimedPause: PausedContinuationClaim | undefined,
): Pick<
  Parameters<typeof executeAsyncSingle>[1],
  "contextPressure" | "contextPressureCrossedThresholds"
> {
  return {
    ...(target.kind === "revive" && !claimedPause && "contextPressure" in target
      ? { contextPressure: target.contextPressure }
      : {}),
    ...(target.kind === "revive" && !claimedPause && "contextPressureCrossedThresholds" in target
      ? { contextPressureCrossedThresholds: target.contextPressureCrossedThresholds }
      : {}),
  };
}

/**
 * Re-read ALL owner evidence (the supplied locked status owner and the current
 * result record) and require one consistent owner equal to the caller and to
 * the preflight target. Synchronous, so nothing can interleave in-process.
 */
function revalidateOwnerEvidence(
  target: ResumeSourceTarget,
  callerKey: string,
  statusOwner: unknown,
): void {
  const owner = resolvePersistedOwner(
    statusOwner,
    readPersistedResultOwner(RESULTS_DIR, target.runId),
  );
  if (owner === undefined || owner !== callerKey || owner !== target.ownerSessionId)
    throw new Error(ownerRejectionMessage(target.runId));
}

type ContinuationClaimDecision = PausedContinuationClaim | { blockedMessage: string } | undefined;

function claimPausedAwaitingSupervisorTarget(
  target: ResumeSourceTarget,
  continuationRunId: string,
  callerKey: string,
  effectiveContextWindow?: number,
  options: {
    kill?: KillFn;
    /** Latest context usage from the session record; wins over the lifecycle step's. */
    recordContextUsage?: ContextUsageDiagnostics;
  } = {},
): ContinuationClaimDecision {
  if (target.kind !== "revive") return undefined;
  // Result-only targets have no lifecycle lock; the result record is the only
  // authority, so re-read it synchronously here, immediately before launch.
  if (!("asyncDir" in target) || !target.asyncDir) {
    revalidateOwnerEvidence(target, callerKey, undefined);
    return undefined;
  }
  const asyncDir = target.asyncDir;
  // A result-only target can retain a historical async-dir path even after
  // that lifecycle directory has been removed. Do not recreate it merely
  // to discover that there is no persisted lifecycle state. A paused target is
  // still fail-closed when its lifecycle directory is absent.
  if (!fs.existsSync(asyncDir)) {
    if (target.state === "paused") throw new Error(`Paused run '${target.runId}' was not found.`);
    revalidateOwnerEvidence(target, callerKey, undefined);
    return undefined;
  }
  const decision = withLifecycleStatusLock<
    { claimToken: string } | { blockedMessage: string } | undefined
  >(asyncDir, (persisted) => {
    if (!persisted) {
      if (target.state === "paused") throw new Error(`Paused run '${target.runId}' was not found.`);
      revalidateOwnerEvidence(target, callerKey, undefined);
      return undefined;
    }
    // Revalidate all authoritative owner evidence (locked status + current
    // result) before any reconciliation or claim write.
    revalidateOwnerEvidence(target, callerKey, persisted.sessionId);
    let current = persisted;
    const recovered = recoverStaleLifecycleContinuationStatus(current, asyncDir, target.index, {
      kill: options.kill,
      resultsDir: RESULTS_DIR,
      sessionAdmitted: true,
    });
    if (recovered.recovered) current = recovered.status;
    const currentStep = current.steps?.[target.index];
    if (current.state === "cancelled" || currentStep?.status === "cancelled")
      throw new Error(
        `Paused run '${target.runId}' child ${target.index} was cancelled and cannot be resumed.`,
      );
    const continuation = indexedLifecycleContinuation(current, target.index);
    const continuationBlock = continuationResumeBlock(continuation);
    if (continuationBlock !== undefined) {
      const alreadyClaimed = continuationBlock === "claimed" || continuation?.phase === "reserved";
      throw new Error(
        alreadyClaimed
          ? `Paused run '${target.runId}' child ${target.index} was already claimed for continuation and cannot be resumed again.`
          : `Paused run '${target.runId}' child ${target.index} already launched its continuation and cannot be resumed again.`,
      );
    }
    const latestContextUsage =
      options.recordContextUsage ??
      parseContextUsageDiagnostics(currentStep?.contextUsage) ??
      target.contextUsage;
    const contextAssessment = assessDurableResumeContext(
      latestContextUsage,
      effectiveContextWindow,
    );
    if (contextAssessment.blocked)
      return { blockedMessage: formatDurableResumeContextBlock(contextAssessment) };
    if (
      current.state !== "paused" ||
      !currentStep ||
      (currentStep.status !== "paused" && currentStep.status !== "pausing")
    ) {
      if (hasReservedContinuation(current, target.index))
        throw new Error(
          `Paused run '${target.runId}' child ${target.index} was already claimed for continuation and cannot be resumed again.`,
        );
      if (target.state === "paused")
        throw new Error(
          `Paused run '${target.runId}' child ${target.index} is not paused and cannot be resumed.`,
        );
      return undefined;
    }
    // A paused publication can precede the old runner's child cleanup. The
    // lifecycle lock protects the claim record, not the session JSONL file, so
    // prove every persisted owner has stopped before claiming a continuation.
    // Unknown liveness is fail-closed: a recycled or inaccessible PID must not
    // be allowed to share the source session with the new runner.
    const persistedOwnerPids = [current.pid, current.pause?.ownerPid].filter(
      (pid, index, pids): pid is number =>
        typeof pid === "number" && pid > 0 && pids.indexOf(pid) === index,
    );
    for (const persistedOwnerPid of persistedOwnerPids) {
      const liveness = checkPidLiveness(persistedOwnerPid, options.kill);
      if (liveness !== "dead")
        return {
          blockedMessage: `Paused run '${target.runId}' is still stopping; persisted owner pid ${persistedOwnerPid} is ${liveness}. Retry resume after cleanup completes.`,
        };
    }
    if (hasReservedContinuation(current, target.index))
      throw new Error(
        `Paused run '${target.runId}' child ${target.index} was already claimed for continuation and cannot be resumed again.`,
      );
    const claimToken = `claim-${target.runId}-${target.index}-${Date.now()}`;
    const claimedAt = Date.now();
    const nextStatus: AsyncStatus = {
      ...current,
      pid: undefined,
      lastUpdate: claimedAt,
      pause: current.pause ? { ...current.pause, ownerPid: undefined } : current.pause,
      lifecycle: {
        ...withLifecycleContinuation(current, target.index, {
          phase: "reserved",
          claimToken,
          claimedAt,
          ownerPid: process.pid,
          continuationRunId,
        }),
        generation: lifecycleGeneration(current) + 1,
      },
    };
    writeNormalizedLifecycleStatus(asyncDir, nextStatus);
    return { claimToken };
  });
  if (!decision || "blockedMessage" in decision) return decision;
  return {
    ownerSessionId: callerKey,
    asyncDir,
    claimToken: decision.claimToken,
    rollbackReserved: () => {
      const latest = readStatus(asyncDir);
      if (!latest || latest.state !== "paused") return;
      const latestContinuation = indexedLifecycleContinuation(latest, target.index);
      if (
        latestContinuation?.claimToken !== decision.claimToken ||
        latestContinuation.continuationRunId !== continuationRunId ||
        latestContinuation.phase !== "reserved"
      )
        return;
      transitionLifecycleStatus({
        asyncDir,
        expectedGeneration: lifecycleGeneration(latest),
        mutate: (status) => ({
          ...status,
          lastUpdate: Date.now(),
          lifecycle: withLifecycleContinuation(status, target.index, undefined),
        }),
      });
    },
    markSpawned: (pid) => {
      advanceLifecycleContinuation(
        asyncDir,
        target.index,
        decision.claimToken,
        continuationRunId,
        false,
        undefined,
        pid,
      );
    },
  };
}

function asyncControlOwnedByCurrentSession(state: SubagentState, status: AsyncStatus): boolean {
  return (
    typeof state.currentSessionId === "string" &&
    state.currentSessionId.length > 0 &&
    resolvePersistedOwner(status.sessionId, readPersistedResultOwner(RESULTS_DIR, status.runId)) ===
      state.currentSessionId
  );
}

async function queueLiveAsyncResume(input: {
  target: AsyncResumeSourceTarget & { kind: "live" };
  followUp: string;
  state: SubagentState;
  kill?: KillFn;
}): Promise<SubagentToolResult<Details>> {
  if (!input.target.asyncDir) {
    return {
      content: [
        {
          type: "text",
          text: `Async run '${input.target.runId}' has no live run directory to resume.`,
        },
      ],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }
  const status = reconcileAsyncRun(input.target.asyncDir, {
    kill: input.kill,
    resultsDir: RESULTS_DIR,
  }).status;
  if (!status || status.state !== "running") {
    return {
      content: [
        {
          type: "text",
          text: `Async run '${input.target.runId}' was running when resume began, but its runner or selected child went stale before the live follow-up could be accepted. No durable revival was started.`,
        },
      ],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }
  if (!asyncControlOwnedByCurrentSession(input.state, status)) {
    return {
      content: [
        {
          type: "text",
          text: `Async run '${status.runId}' is owned by another session and cannot be resumed from this session.`,
        },
      ],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }
  const step = status.steps?.[input.target.index];
  if (!step) {
    return {
      content: [
        {
          type: "text",
          text: `Async run '${status.runId}' no longer has child ${input.target.index}. Wait for completion, then retry action='resume' if revival is still needed.`,
        },
      ],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }
  if (step.status !== "running") {
    return {
      content: [
        {
          type: "text",
          text: `Async run '${status.runId}' child ${input.target.index} is ${step.status} and cannot accept a live resume follow-up.`,
        },
      ],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }
  const requestId = randomUUID();
  const requestPath = requestAsyncResume(input.target.asyncDir, {
    id: requestId,
    message: input.followUp,
    targetIndex: input.target.index,
    source: "async-resume",
    deliveryDeadlineAt: Date.now() + CHILD_MESSAGE_ACCEPTANCE_TIMEOUT_MS,
  });
  const acceptance = await waitForChildMessageAcceptance({
    asyncDir: input.target.asyncDir,
    requestId,
    isRunnerAlive: () => {
      if (typeof status.pid !== "number" || status.pid <= 0) return false;
      try {
        (input.kill ?? process.kill)(status.pid, 0);
        return true;
      } catch {
        return false;
      }
    },
  });
  const ack =
    acceptance.outcome === "acknowledged" && acceptance.acceptance.type === "resume"
      ? acceptance.acceptance
      : undefined;
  if (ack?.status !== "accepted" || !ack.acceptedIndexes.includes(input.target.index)) {
    try {
      fs.rmSync(requestPath, { force: true });
    } catch {
      /* Best effort request cleanup after failed acceptance. */
    }
    const lateAckPath = childMessageAckPath(input.target.asyncDir, requestId);
    try {
      fs.rmSync(lateAckPath, { force: true });
    } catch {
      /* Best effort immediate ack cleanup. */
    }
    const lateAckCleanup = setTimeout(() => {
      try {
        fs.rmSync(lateAckPath, { force: true });
      } catch {
        /* Best effort cleanup for an acknowledgement racing the timeout. */
      }
    }, 2_500);
    lateAckCleanup.unref?.();
    const reason =
      acceptance.outcome === "runner_gone"
        ? "the runner disappeared before acknowledgement"
        : "no matching acknowledgement was received";
    const outcome =
      ack?.status === "rejected"
        ? `was not accepted: ${ack.reason ?? ack.rejected?.[0]?.reason ?? "the target child rejected it"}.`
        : `delivery is unknown because ${reason}. It may already be queued. Check the child session before retrying.`;
    return {
      content: [
        {
          type: "text",
          text: `Live resume follow-up for async run '${status.runId}' child ${input.target.index} ${outcome}`,
        },
      ],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }
  const tracked = input.state.asyncJobs.get(status.runId);
  if (tracked) tracked.updatedAt = Date.now();
  return {
    content: [
      {
        type: "text",
        text: `Resume follow-up accepted for live async run ${status.runId} child ${input.target.index} and queued in its native inbox.`,
      },
    ],
    details: { mode: "management", results: [] },
  };
}

function explicitResumeModel(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed !== "inherit" ? trimmed : undefined;
}

export function buildResumeModelResolution(
  target: ResumeSourceTarget,
  requestedModel: string | undefined,
): SubagentModelResolution | undefined {
  const persisted = target.kind === "revive" ? target.modelResolution : undefined;
  const persistedEffective =
    target.kind === "revive" ? (target.modelIdentity ?? persisted?.resumed) : undefined;
  const persistedOriginal =
    target.kind === "revive" ? (persisted?.original ?? persistedEffective) : undefined;
  const explicit = explicitResumeModel(requestedModel);
  if (explicit) {
    const explicitIdentity = canonicalSubagentModelIdentity(explicit);
    const reference = persistedEffective ?? persistedOriginal;
    return {
      kind: "override",
      ...(reference ? { original: reference } : {}),
      ...(explicitIdentity ? { resumed: explicitIdentity } : {}),
      reason: [
        persisted?.reason,
        reference
          ? `Caller explicitly overrode persisted selection ${reference.provider}/${reference.model}${reference.thinking ? `:${reference.thinking}` : ""} with '${explicit}'.`
          : `Caller explicitly selected '${explicit}' for the resumed child.`,
      ]
        .filter(Boolean)
        .join(" "),
    };
  }
  if (!persistedEffective) return undefined;
  const restoration = `Restored persisted child selection ${persistedEffective.provider}/${persistedEffective.model}${persistedEffective.thinking ? `:${persistedEffective.thinking}` : ""} instead of the current parent model.`;
  return persisted?.kind === "fallback"
    ? {
        ...persisted,
        ...(persistedOriginal ? { original: persistedOriginal } : {}),
        resumed: persistedEffective,
        reason: [persisted.reason, restoration].join(" "),
      }
    : {
        kind: "restored",
        original: persistedOriginal!,
        resumed: persistedEffective,
        reason: [persisted?.reason, restoration].filter(Boolean).join(" "),
      };
}
function resumeControlTarget(target: {
  runId: string;
  agent: string;
  cwd?: string;
  childProjectAgent?: unknown;
  childIdentityConflict?: boolean;
}): {
  runId: string;
  agent: string;
  cwd?: string;
  projectAgent?: unknown;
  conflict?: boolean;
} {
  return {
    runId: target.runId,
    agent: target.agent,
    cwd: target.cwd,
    projectAgent: target.childProjectAgent,
    conflict: target.childIdentityConflict === true,
  };
}

async function resolveResumeActionTarget(input: {
  params: SubagentParamsLike;
  requestedId: string | undefined;
  requestedFollowUp: string;
  ctx: ExtensionContext;
  deps: ExecutorDeps;
  requestCwd: string;
  parentSessionFile: string | null;
  callerKey: string | undefined;
}): Promise<ResumeSourceTarget | SubagentToolResult<Details>> {
  let target: ResumeSourceTarget;
  try {
    const resolved: ResolvedSubagentRunId | undefined = input.requestedId
      ? resolveSubagentRunId(input.requestedId, {
          state: input.deps.state,
          callerKey: input.callerKey,
        })
      : undefined;
    if (resolved?.kind === "async" || input.params.dir) {
      const preResolutionDir =
        resolved?.kind === "async"
          ? resolved.location.asyncDir
          : input.params.dir
            ? path.resolve(input.params.dir)
            : null;
      const preResolutionStatus = preResolutionDir ? readStatus(preResolutionDir) : undefined;
      // Gate every resolved target (exact id, prefix, dir, result-only) before the
      // resolver can reconcile a stale run or raise any state-detail error. Owner
      // evidence is status AND result, read without mutating anything. A target
      // that resolves to nothing on disk falls through to the resolver's not-found.
      const gateLocations = [
        resolveAsyncRunLocation(input.params, ASYNC_DIR, RESULTS_DIR, input.callerKey),
        ...(resolved?.kind === "async" ? [resolved.location] : []),
      ];
      for (const location of gateLocations) {
        const present =
          (location.asyncDir !== null && fs.existsSync(location.asyncDir)) ||
          (location.resultPath !== null && fs.existsSync(location.resultPath));
        if (!present) continue;
        const authorization = authorizeAsyncRunOwner({
          callerKey: input.callerKey,
          ...(location.asyncDir ? { asyncDir: location.asyncDir } : {}),
          ...(location.resultPath ? { resultPath: location.resultPath } : {}),
          ...(location.resolvedId ? { runId: location.resolvedId } : {}),
          resultsDir: RESULTS_DIR,
        });
        if (authorization.outcome !== "owned")
          return ownerRejectionResult(authorization.runId ?? location.resolvedId ?? "unknown");
      }
      const hadLiveResumeIntent = Boolean(
        input.requestedFollowUp && preResolutionStatus?.state === "running",
      );
      const asyncTarget: AsyncResumeSourceTarget = {
        source: "async",
        ...resolveAsyncResumeTarget(
          input.params,
          { kill: input.deps.kill, resultsDir: RESULTS_DIR, callerKey: input.callerKey },
          {
            requireSessionFile: true,
            // Do not reconcile or repair a live lifecycle record until the
            // selected child has passed the host control policy gate below.
            readOnly: true,
            deferPausedContinuationGate: true,
          },
        ),
      };
      if (hadLiveResumeIntent && asyncTarget.kind !== "live") {
        return {
          content: [
            {
              type: "text",
              text: `Async run '${asyncTarget.runId}' was running when resume began, but its runner or selected child went stale before the live follow-up could be accepted. No durable revival was started.`,
            },
          ],
          isError: true,
          details: { mode: "management", results: [] },
        };
      }
      if (asyncTarget.kind === "live") {
        if (!input.requestedFollowUp)
          return {
            content: [{ type: "text", text: "action='resume' requires message." }],
            isError: true,
            details: { mode: "management", results: [] },
          };
        const restriction = await embeddedControlRestrictionError({
          action: "resume",
          targets: [resumeControlTarget(asyncTarget)],
          ctx: input.ctx,
          deps: input.deps,
        });
        if (restriction) {
          return {
            content: [{ type: "text", text: restriction }],
            isError: true,
            details: { mode: "management", results: [] },
          };
        }
        if (asyncTarget.projectAgent !== undefined) {
          try {
            await authorizePersistedProjectAgentRun({
              target: asyncTarget,
              ctx: input.ctx,
              deps: input.deps,
            });
          } catch (error) {
            if (isAsyncStatusReadError(error)) throw error;
            return {
              content: [
                { type: "text", text: error instanceof Error ? error.message : String(error) },
              ],
              isError: true,
              details: { mode: "management", results: [] },
            };
          }
        }
        return queueLiveAsyncResume({
          target: asyncTarget as AsyncResumeSourceTarget & { kind: "live" },
          followUp: input.requestedFollowUp,
          state: input.deps.state,
          kill: input.deps.kill,
        });
      }
      target = asyncTarget;
    } else {
      target = resolveResumeTarget(input.params, input.deps.state, {
        asyncRequireSessionFile: true,
        readOnly: true,
        deferPausedContinuationGate: true,
      });
    }
  } catch (error) {
    if (isAsyncStatusReadError(error)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: "text", text: message }],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }
  return target;
}

type ResumeRuntimePolicyPreflight =
  | {
      kind: "ready";
      activeRuntimeMs: number;
      activeRuntimeCheckpointAt?: number;
    }
  | { kind: "error"; message: string };

function preflightResumeRuntimePolicy(
  target: ResumeSourceTarget,
  agentConfig: AgentConfig,
  record?: SessionRecord,
): ResumeRuntimePolicyPreflight {
  // Completion does not reset a persisted child lineage. Every resumable
  // outcome carries its validated logical runtime evidence; paused wall time
  // never enters the continuation budget. The aggregate lifecycle state remains
  // independent because a parallel cohort may have failed after this selected
  // child completed successfully.
  const normalizedTargetActiveRuntimeMs = normalizeActiveRuntimeMs(target.activeRuntimeMs);
  if (target.activeRuntimeMs !== undefined && normalizedTargetActiveRuntimeMs === undefined) {
    return {
      kind: "error",
      message: "Invalid active runtime evidence; continuation cannot start.",
    };
  }
  const activeRuntimeCheckpointAt = normalizeActiveRuntimeCheckpointAt(
    target.activeRuntimeCheckpointAt,
  );
  if (target.activeRuntimeCheckpointAt !== undefined && activeRuntimeCheckpointAt === undefined) {
    return {
      kind: "error",
      message: "Invalid active runtime checkpoint; continuation cannot start.",
    };
  }
  // The session record is the shared evidence for every run ID on this session
  // file, so an older ID cannot start from a smaller runtime than the lineage spent.
  const activeRuntimeMs = Math.max(
    normalizedTargetActiveRuntimeMs ?? 0,
    record?.activeRuntimeMs ?? 0,
  );
  const roleTimeoutEvidence = isRoleBudgetExhausted(target);
  const remainingAgentTimeMs = remainingExecutionTimeMs(
    agentConfig.maxExecutionTimeMs,
    activeRuntimeMs,
  );
  if (roleTimeoutEvidence || remainingAgentTimeMs === 0) {
    return {
      kind: "error",
      message: roleTimeoutEvidence
        ? `Agent '${target.agent}' has exhausted its maxExecutionTimeMs ceiling; persisted role-timeout evidence permanently retires this instance.`
        : roleBudgetExhaustedMessage(target.agent, activeRuntimeMs),
    };
  }
  return {
    kind: "ready",
    activeRuntimeMs,
    ...(activeRuntimeCheckpointAt !== undefined ? { activeRuntimeCheckpointAt } : {}),
  };
}

type ResumeContextPolicyPreflight =
  | { kind: "ready"; modelContextWindow?: number }
  | { kind: "error"; message: string };

function preflightResumeContextPolicy(
  target: ResumeSourceTarget,
  agentConfig: AgentConfig,
  modelOverride: string | undefined,
  currentModel: { provider: string; id: string } | undefined,
  availableModels: ModelInfo[],
  contextUsage: ContextUsageDiagnostics | undefined = target.kind === "revive"
    ? target.contextUsage
    : undefined,
): ResumeContextPolicyPreflight {
  if (target.kind !== "revive") return { kind: "ready" };
  const selectedModel =
    explicitResumeModel(modelOverride) ??
    (target.modelIdentity ? modelReferenceFromIdentity(target.modelIdentity) : undefined) ??
    agentConfig.model ??
    (currentModel ? `${currentModel.provider}/${currentModel.id}` : undefined);
  const modelContextWindow = resolveEffectiveContextWindow(
    selectedModel,
    availableModels,
    currentModel?.provider,
  );
  const contextAssessment = assessDurableResumeContext(
    contextUsage,
    modelContextWindow ?? contextUsage?.contextWindow,
  );
  if (contextAssessment.blocked) {
    return { kind: "error", message: formatDurableResumeContextBlock(contextAssessment) };
  }
  return { kind: "ready", modelContextWindow };
}

export async function resumeAsyncRun(input: {
  params: SubagentParamsLike;
  requestCwd: string;
  ctx: ExtensionContext;
  deps: ExecutorDeps;
  artifactConfig: ResolvedArtifactConfig;
}): Promise<SubagentToolResult<Details>> {
  const requestedFollowUp = (input.params.message ?? input.params.task ?? "").trim();
  // Capture the session-file-or-id ownership key once for this invocation.
  const callerKey = resolveCurrentSessionId(input.ctx.sessionManager);
  input.deps.state.currentSessionId = callerKey;
  const parentSessionFile = input.ctx.sessionManager.getSessionFile() ?? null;
  let targetResolution: ResumeSourceTarget | SubagentToolResult<Details>;
  try {
    targetResolution = await resolveResumeActionTarget({
      params: input.params,
      requestedId: input.params.id,
      requestedFollowUp,
      ctx: input.ctx,
      deps: input.deps,
      requestCwd: input.requestCwd,
      parentSessionFile,
      callerKey,
    });
  } catch (error) {
    if (isAsyncStatusReadError(error)) {
      return {
        content: [
          {
            type: "text",
            text: "Awaited supervisor lifecycle update failed. The run was stopped safely and marked failed.",
          },
        ],
        isError: true,
        details: { mode: "management", results: [] },
      };
    }
    throw error;
  }
  if ("content" in targetResolution) return targetResolution;
  const target = targetResolution;
  // Durable revival requires a nonempty persisted owner equal to the caller's
  // key, for ordinary and embedded runs alike; this precedes every mutation.
  if (target.kind === "revive" && !isOwnedByCaller(target.ownerSessionId, callerKey))
    return ownerRejectionResult(target.runId);
  const resumeRestriction = await embeddedControlRestrictionError({
    action: "resume",
    targets: [resumeControlTarget(target)],
    ctx: input.ctx,
    deps: input.deps,
  });
  if (resumeRestriction) {
    return {
      content: [{ type: "text", text: resumeRestriction }],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }

  const followUp =
    requestedFollowUp ||
    (target.kind === "revive" &&
    target.state === "paused" &&
    target.pauseKind === "awaiting_supervisor"
      ? UNCHANGED_SUPERVISOR_RESUME_MESSAGE
      : "");
  if (!followUp) {
    return {
      content: [{ type: "text", text: "action='resume' requires message." }],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }

  let persistedProjectAuthorization: AuthorizedProjectAgentRun | undefined;
  const targetProjectIdentity = "projectAgent" in target ? target.projectAgent : undefined;
  if (targetProjectIdentity !== undefined) {
    try {
      persistedProjectAuthorization = await authorizePersistedProjectAgentRun({
        target,
        ctx: input.ctx,
        deps: input.deps,
      });
    } catch (error) {
      if (isAsyncStatusReadError(error)) {
        return {
          content: [
            {
              type: "text",
              text: "Awaited supervisor lifecycle update failed. The run was stopped safely and marked failed.",
            },
          ],
          isError: true,
          details: { mode: "management", results: [] },
        };
      }
      return {
        content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        isError: true,
        details: { mode: "management", results: [] },
      };
    }
  }

  const effectiveCwd =
    persistedProjectAuthorization?.canonicalCwd ?? target.cwd ?? input.requestCwd;
  const scope: AgentScope = resolveExecutionAgentScope(input.params.agentScope);
  const discovered = persistedProjectAuthorization
    ? {
        agents: [persistedProjectAuthorization.agentConfig],
        modelScope: persistedProjectAuthorization.modelScope,
      }
    : input.deps.discoverAgents(effectiveCwd, scope);
  const discoveredAgents = discovered.agents;
  const modelScope = discovered.modelScope;
  const agents = discoveredAgents;
  const agentConfig =
    agents.find((agent) => agent.name === target.agent) ??
    persistedProjectAuthorization?.agentConfig;
  if (!agentConfig) {
    return {
      content: [
        {
          type: "text",
          text: unknownAgentMessage(
            target.agent,
            discovered.agentDiagnostics,
            "Unknown agent for resume",
          ),
        },
      ],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }

  // One live writer per session: classify the shared session record before any
  // claim or spawn. The runner re-checks atomically when it takes the lease.
  let sessionRecord: SessionRecord | undefined;
  if (target.kind === "revive") {
    const admission: SessionAdmission = target.sessionFile
      ? admitSessionForResume(
          target.sessionFile,
          { kill: input.deps.kill },
          sessionTicketScope(resolveTargetTicketId(target), effectiveCwd, process.env.TICKETS_DIR),
        )
      : { ok: false, refusal: { kind: "missing" } };
    if (!admission.ok) {
      return {
        content: [
          {
            type: "text",
            text: `Cannot resume '${target.runId}': ${describeSessionRefusal(admission.refusal)}`,
          },
        ],
        isError: true,
        details: { mode: "management", results: [] },
      };
    }
    sessionRecord = admission.record;
  }
  const recordContextUsage = sessionRecord?.contextUsage?.usage;

  const runtimePolicy = preflightResumeRuntimePolicy(target, agentConfig, sessionRecord);
  if (runtimePolicy.kind === "error") {
    return {
      content: [{ type: "text", text: runtimePolicy.message }],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }
  const { activeRuntimeMs, activeRuntimeCheckpointAt } = runtimePolicy;

  const modelRegistrySnapshot = readModelRegistrySnapshot(input.ctx);
  const { availableModels } = modelRegistrySnapshot;
  const contextPolicy = preflightResumeContextPolicy(
    target,
    agentConfig,
    input.params.model,
    input.ctx.model,
    availableModels,
    recordContextUsage ?? (target.kind === "revive" ? target.contextUsage : undefined),
  );
  if (contextPolicy.kind === "error") {
    return {
      content: [{ type: "text", text: contextPolicy.message }],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }
  const { modelContextWindow } = contextPolicy;

  const reservation = reserveFreshRun();
  try {
    const continuationRunId = reservation.id;
    let claimedPause: PausedContinuationClaim | undefined;
    try {
      const claimDecision = claimPausedAwaitingSupervisorTarget(
        target,
        continuationRunId,
        callerKey,
        modelContextWindow,
        { kill: input.deps.kill, recordContextUsage },
      );
      if (claimDecision && "blockedMessage" in claimDecision) {
        return {
          content: [{ type: "text", text: claimDecision.blockedMessage }],
          isError: true,
          details: { mode: "management", results: [] },
        };
      }
      claimedPause = claimDecision;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: message }],
        isError: true,
        details: { mode: "management", results: [] },
      };
    }

    const runId = continuationRunId;
    const artifactsDir = getArtifactsDir(parentSessionFile);
    const resumeModelResolution = buildResumeModelResolution(target, input.params.model);
    const restoredModelIdentity =
      explicitResumeModel(input.params.model) || target.kind !== "revive"
        ? undefined
        : target.modelIdentity;
    const sourceTelemetry: SubagentRunTelemetry | undefined =
      target.source === "async" && "telemetry" in target
        ? normalizeSubagentRunTelemetry(target.telemetry as SubagentRunTelemetry | undefined)
        : undefined;
    const continuationTelemetry = continuationTelemetryMetadata(
      sourceTelemetry,
      target.runId,
      "index" in target ? target.index : undefined,
    );
    const continuationTelemetryProvenance: SubagentTelemetryProvenance | undefined =
      continuationTelemetry.provenance ?? input.deps.telemetryProvenance;
    const continuationTelemetryLineage: SubagentTelemetryLineage | undefined =
      continuationTelemetry.lineage;
    let spawnedPid: number | undefined;
    let result: AwaitedRunResult;
    try {
      result = (input.deps.executeAsyncSingle ?? executeAsyncSingle)(runId, {
        reservation,
        onSpawned: (pid: number) => {
          spawnedPid = pid;
        },
        agent: target.agent,
        ...(claimedPause
          ? {
              continuationSource: {
                asyncDir: claimedPause.asyncDir,
                runId: target.runId,
                index: target.index,
                claimToken: claimedPause.claimToken,
                ...(persistedProjectAuthorization
                  ? { projectAgent: persistedProjectAuthorization.identity }
                  : {}),
              },
            }
          : {}),
        ...(resolveTargetTicketId(target) ? { ticketId: resolveTargetTicketId(target) } : {}),
        ...(target.source === "async" && "promptVariant" in target
          ? { promptVariant: target.promptVariant }
          : {}),
        task: buildRevivedAsyncTask(target, followUp),
        modelOverride: input.params.model,
        ...(restoredModelIdentity ? { restoredModelIdentity } : {}),
        ...(resumeModelResolution ? { modelResolution: resumeModelResolution } : {}),
        ...(() => {
          const contextUsage =
            recordContextUsage ??
            (target.kind === "revive" && "contextUsage" in target
              ? target.contextUsage
              : undefined);
          return contextUsage ? { contextUsage } : {};
        })(),
        // A same-segment revival restores the latest display projection and the
        // machine deduplication history independently. A claimed pause creates a
        // new continuation segment and intentionally starts with neither.
        ...revivedPressureOptions(target, claimedPause),
        agentConfig,
        projectAgent: persistedProjectAuthorization?.identity,
        ctx: {
          pi: input.deps.pi,
          cwd: persistedProjectAuthorization?.canonicalCwd ?? input.requestCwd,
          currentSessionId: claimedPause?.ownerSessionId ?? callerKey,
          parentSessionId: input.ctx.sessionManager.getSessionId() ?? undefined,
          currentModel: input.ctx.model,
          modelScope,
        },
        cwd: effectiveCwd,
        artifactsDir,
        artifactConfig: input.artifactConfig,
        sessionRoot: input.deps.getSubagentSessionRoot(parentSessionFile),
        sessionFile: target.sessionFile,
        ...priorTerminalResultForResume(target),
        activeRuntimeMs,
        ...(activeRuntimeCheckpointAt !== undefined ? { activeRuntimeCheckpointAt } : {}),
        outputBaseDir: resolveSingleRunOutputBaseDir(artifactsDir, runId),
        controlConfig: resolveControlConfig(input.deps.config.control),
        availableModels,
        providerFallbackModels: providerFallbackModelsForTarget(input.params),
        modelFallbackNotice: input.params.modelFallbackNotice,
        ...(continuationTelemetryProvenance
          ? { telemetryProvenance: continuationTelemetryProvenance }
          : {}),
        ...(continuationTelemetryLineage ? { telemetryLineage: continuationTelemetryLineage } : {}),
      }) as typeof result;
    } catch (error) {
      claimedPause?.rollbackReserved();
      throw error;
    }
    if (result.isError) {
      claimedPause?.rollbackReserved();
      return result;
    }

    const revivedId = result.details.asyncId ?? runId;
    if (claimedPause) claimedPause.markSpawned(spawnedPid);
    else if (result.details.asyncId) persistContinuationTelemetry(target, result.details.asyncId);

    return {
      content: [
        {
          type: "text",
          text: formatRevivedAsyncResponse(target, revivedId, result.details),
        },
      ],
      details: result.details,
    };
  } finally {
    reservation.release();
  }
}
