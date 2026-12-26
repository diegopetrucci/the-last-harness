import type { AsyncStatus, Details, SubagentToolResult } from "../../shared/types.ts";
import { transitionSubagentRunTelemetryLifecycle } from "../../shared/telemetry.ts";
import { readStatus } from "../../shared/utils.ts";
import { continuationResumeBlock } from "./async-resume.ts";
import {
  asyncRunOwnerRejectionMessage,
  authorizeAsyncRunOwner,
  type AsyncRunOwnerAuthorization,
} from "./async-owner-authorization.ts";
import { SUPERVISOR_LIFECYCLE_ERROR_MESSAGE } from "../../shared/pause-messages.ts";
import { ASYNC_SUPERVISOR_LIFECYCLE_ERROR_MESSAGE } from "./cancellation-projection.ts";
import {
  checkPidLiveness,
  remainingLifecyclePause,
  isCompletedLifecycleStepState,
  lifecycleContinuationForIndex,
  lifecycleGeneration,
  recoverStaleLifecycleContinuationClaim,
  transitionLifecycleStatus,
  withLifecycleContinuation,
} from "../shared/lifecycle-state.ts";

function pausedCancellationSummary(status: AsyncStatus, index: number): string | undefined {
  const step = status.steps?.[index];
  if (status.state !== "paused" || !step || (step.status !== "paused" && step.status !== "pausing"))
    return undefined;
  const pause = step.pause ?? (status.steps?.length === 1 ? status.pause : undefined);
  if (pause?.kind === "awaiting_supervisor") return "Cancelled while paused awaiting supervisor.";
  if (pause?.kind === "cohort_pause") return "Cancelled while paused with the cohort.";
  if (step.status === "paused" && step.terminationReason === "paused")
    return "Cancelled after interrupt.";
  return undefined;
}

function hasResumableSiblingStep(
  steps: NonNullable<AsyncStatus["steps"]> | undefined,
  targetIndex: number,
): boolean {
  return (
    steps?.some(
      (step, stepIndex) =>
        stepIndex !== targetIndex &&
        !isCompletedLifecycleStepState(step.status) &&
        step.status !== "cancelled",
    ) ?? false
  );
}

type OwnerRejectionAuthorization = Exclude<AsyncRunOwnerAuthorization, { outcome: "owned" }>;

class OwnerRejection extends Error {
  readonly authorization: OwnerRejectionAuthorization;
  constructor(authorization: OwnerRejectionAuthorization) {
    super("async run owner rejected");
    this.authorization = authorization;
  }
}

function ownerRejectionResult(
  authorization: Exclude<AsyncRunOwnerAuthorization, { outcome: "owned" }>,
  runId: string,
): SubagentToolResult<Details> {
  return {
    content: [
      { type: "text", text: asyncRunOwnerRejectionMessage(authorization, runId, "cancelled") },
    ],
    isError: true,
    details: { mode: "management", results: [] },
  };
}

/**
 * Cancel one paused child without reviving the detached async runner. The
 * caller must own the run; ownership is authorized before any state read,
 * claim recovery or write, and rechecked inside the lifecycle mutation.
 */
export function cancelPersistedPausedAsyncRun(
  asyncDir: string,
  runId: string,
  index: number | undefined,
  callerKey: string | undefined,
): SubagentToolResult<Details> {
  const preAuthorization = authorizeAsyncRunOwner({ callerKey, asyncDir, runId });
  if (preAuthorization.outcome !== "owned") return ownerRejectionResult(preAuthorization, runId);
  try {
    let current = readStatus(asyncDir);
    if (!current) {
      return {
        content: [{ type: "text", text: `Paused awaited run '${runId}' was not found.` }],
        isError: true,
        details: { mode: "management", results: [] },
      };
    }
    if (current.lifecycle?.resumeBlockedReason === "supervisor_lifecycle_failure") {
      return {
        content: [{ type: "text", text: ASYNC_SUPERVISOR_LIFECYCLE_ERROR_MESSAGE }],
        isError: true,
        details: { mode: "management", results: [] },
      };
    }
    const stepCount = current.steps?.length ?? 0;
    const targetIndex = index ?? (stepCount <= 1 ? 0 : undefined);
    if (stepCount > 1 && targetIndex === undefined) {
      return {
        content: [
          {
            type: "text",
            text: `Awaited run '${runId}' has ${stepCount} children. Provide index to cancel one paused child.`,
          },
        ],
        isError: true,
        details: { mode: "management", results: [] },
      };
    }
    if (targetIndex === undefined || targetIndex < 0 || targetIndex >= stepCount) {
      return {
        content: [
          {
            type: "text",
            text: `Awaited run '${runId}' has ${stepCount} children. Index ${targetIndex ?? -1} is out of range.`,
          },
        ],
        isError: true,
        details: { mode: "management", results: [] },
      };
    }
    const recovered = recoverStaleLifecycleContinuationClaim(asyncDir, targetIndex);
    if (recovered.recovered && recovered.status) current = recovered.status;
    const targetStep = current.steps?.[targetIndex];
    if (targetStep?.status === "cancelled") {
      return {
        content: [
          {
            type: "text",
            text: `Awaited run '${runId}' child ${targetIndex} is already cancelled.`,
          },
        ],
        details: { mode: "management", results: [] },
      };
    }
    const continuation = lifecycleContinuationForIndex(current, targetIndex);
    const continuationBlock = continuationResumeBlock(continuation);
    const alreadyClaimed = continuationBlock === "claimed" || continuation?.phase === "reserved";
    if (continuationBlock !== undefined && !alreadyClaimed) {
      return {
        content: [
          {
            type: "text",
            text: `Awaited run '${runId}' already continued into '${lifecycleContinuationForIndex(current, targetIndex)?.continuationRunId ?? current.lifecycle?.continuation?.continuationRunId ?? "unknown"}' and can no longer be cancelled from the paused supervisor lifecycle.`,
          },
        ],
        isError: true,
        details: { mode: "management", results: [] },
      };
    }
    if (alreadyClaimed) {
      return {
        content: [
          {
            type: "text",
            text: `Awaited run '${runId}' child ${targetIndex} is already claimed for continuation and cannot be cancelled through the paused supervisor lifecycle.`,
          },
        ],
        isError: true,
        details: { mode: "management", results: [] },
      };
    }
    if (!pausedCancellationSummary(current, targetIndex)) {
      return {
        content: [
          {
            type: "text",
            text: `Awaited run '${runId}' child ${targetIndex} is not a paused child.`,
          },
        ],
        isError: true,
        details: { mode: "management", results: [] },
      };
    }
    const cancelledAt = Date.now();
    transitionLifecycleStatus({
      asyncDir,
      expectedGeneration: lifecycleGeneration(current),
      mutate: (status) => {
        // Recheck under the lifecycle lock using the status being mutated (no re-read/re-lock).
        const recheck = authorizeAsyncRunOwner({ callerKey, asyncDir, runId, status });
        if (recheck.outcome !== "owned") throw new OwnerRejection(recheck);
        const summary = pausedCancellationSummary(status, targetIndex);
        if (
          !summary ||
          status.lifecycle?.resumeBlockedReason === "supervisor_lifecycle_failure" ||
          continuationResumeBlock(lifecycleContinuationForIndex(status, targetIndex))
        )
          throw new Error("Paused child is no longer available for cancellation.");
        // A soft pause is persisted before the runner finishes stopping its children.
        for (const pid of [
          status.pid,
          status.pause?.ownerPid,
          status.steps?.[targetIndex]?.pause?.ownerPid,
        ]) {
          if (pid && checkPidLiveness(pid) !== "dead")
            throw new Error("Paused owner is still stopping.");
        }
        const nextSteps = status.steps?.map((step, stepIndex) =>
          stepIndex === targetIndex
            ? {
                ...step,
                status: "cancelled" as const,
                endedAt: cancelledAt,
                exitCode: 0,
                pause: undefined,
                cancel: { summary, cancelledAt },
                terminationReason: "cancelled" as const,
              }
            : step,
        );
        const state = hasResumableSiblingStep(nextSteps, targetIndex) ? "paused" : "cancelled";
        return {
          ...status,
          state,
          pid: undefined,
          cancel: state === "cancelled" ? { summary, cancelledAt } : undefined,
          pause: remainingLifecyclePause(nextSteps),
          telemetry: transitionSubagentRunTelemetryLifecycle({
            telemetry: status.telemetry,
            runState: state,
            stepIndex: targetIndex,
            stepState: "cancelled",
            endedAt: cancelledAt,
          }),
          lastUpdate: cancelledAt,
          endedAt: cancelledAt,
          lifecycle: withLifecycleContinuation(status, targetIndex, undefined),
          steps: nextSteps,
        };
      },
    });
    return {
      content: [
        {
          type: "text",
          text: `Cancelled paused awaited run ${runId} child ${targetIndex}. Existing enabled artifacts and the canonical child session were preserved; compact mode may omit the diagnostic child transcript. Resume is no longer available for that child.`,
        },
      ],
      details: { mode: "management", results: [] },
    };
  } catch (error) {
    if (error instanceof OwnerRejection) return ownerRejectionResult(error.authorization, runId);
    return {
      content: [
        {
          type: "text",
          text: `Paused awaited run '${runId}' could not be updated safely. ${SUPERVISOR_LIFECYCLE_ERROR_MESSAGE}`,
        },
      ],
      isError: true,
      details: { mode: "management", results: [] },
    };
  }
}
