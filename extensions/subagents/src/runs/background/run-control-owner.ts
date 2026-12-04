import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import {
  acceptChildMessageRequest,
  enqueueStepChildMessage,
  watchAsyncControlInbox,
  writeChildMessageAcceptanceForRequest,
  type ChildMessageRequest,
} from "./control-channel.ts";
import { contextWindowForModel, runtimeModelReference, type ChildEvent } from "./pi-streaming.ts";
import type {
  AsyncStatus,
  ResolvedControlConfig,
  SubagentModelIdentity,
} from "../../shared/types.ts";
import {
  buildControlEvent,
  deriveActivityState,
  formatControlNoticeMessage,
  normalizeIdleEpisodeId,
  shouldNotifyControlEvent,
} from "../shared/subagent-control.ts";
import { childUsageNumber } from "../shared/child-protocol.ts";
import { appendRecentProgressItem } from "../../shared/recent-progress.ts";
import { createInFlightTools, type InFlightTool } from "../shared/in-flight-tools.ts";
import { resolveCurrentPath } from "../shared/long-running-guard.ts";
import { extractTextFromContent, extractToolArgsPreview, readStatus } from "../../shared/utils.ts";
import { canonicalSubagentModelIdentity } from "../shared/model-fallback.ts";
import { resolveRuntimeModelContext } from "../../shared/model-info.ts";
import {
  detectContextPressureCrossing,
  formatContextPressureGuidance,
  updateContextUsageDiagnostics,
} from "../../shared/context-diagnostics.ts";
import { boundSupervisorSummary, lifecycleGeneration } from "../shared/lifecycle-state.ts";
import type { ModelAttemptStart } from "./single-step-execution.ts";
import type { BackgroundRunStatusOwner } from "./run-status-owner.ts";

const ACTIVITY_MONITOR_INTERVAL_MS = 1_000;

function latestTimestamp(...values: Array<number | undefined>): number | undefined {
  const finite = values.filter(
    (value): value is number => value !== undefined && Number.isFinite(value),
  );
  return finite.length ? Math.max(...finite) : undefined;
}

const MAX_ATTENTION_CLAIMS_PER_SCOPE = 32;

const SAFE_LIFECYCLE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function boundedEpisode(value: unknown): string | undefined {
  const episode = normalizeIdleEpisodeId(value);
  if (!episode) return undefined;
  if (SAFE_LIFECYCLE_TOKEN.test(episode)) return episode;
  // Legacy status/event records accepted printable path separators and other
  // filename-unsafe characters. Preserve their notification identity without
  // copying a path or user text into the durable claim filename.
  return `legacy-${createHash("sha256").update(episode, "utf8").digest("hex")}`;
}

function pruneAttentionClaims(dir: string, prefix: string): void {
  let files: string[];
  try {
    files = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".claim"));
  } catch {
    return;
  }
  if (files.length <= MAX_ATTENTION_CLAIMS_PER_SCOPE) return;
  files.sort((left, right) => {
    try {
      return fs.statSync(path.join(dir, left)).mtimeMs - fs.statSync(path.join(dir, right)).mtimeMs;
    } catch {
      return 0;
    }
  });
  for (const file of files.slice(0, -MAX_ATTENTION_CLAIMS_PER_SCOPE)) {
    try {
      fs.unlinkSync(path.join(dir, file));
    } catch {
      // Another owner may have pruned or claimed the file concurrently.
    }
  }
}

export function claimAttentionNotification(
  asyncDir: string,
  input: { generation: number; episode: string; index?: number },
): boolean {
  if (!Number.isSafeInteger(input.generation) || input.generation < 0) return false;
  const episode = boundedEpisode(input.episode);
  if (!episode) return false;
  const scope = `${input.generation}-${input.index ?? "run"}-`;
  const key = `${scope}${episode}`.replace(/[^A-Za-z0-9._:~-]/g, "_");
  try {
    const dir = path.join(asyncDir, "control", "attention-claims");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(path.join(dir, `${key}.claim`), "wx", 0o600));
    pruneAttentionClaims(dir, scope);
    return true;
  } catch {
    return false;
  }
}

interface BackgroundRunControlOwnerInput {
  status: BackgroundRunStatusOwner;
  id: string;
  asyncDir: string;
  overallStartTime: number;
  controlConfig: ResolvedControlConfig;
  appendEvent: (line: string) => void;
}

interface BackgroundRunControlOwner {
  registerStepInterrupt(index: number, interrupt: (() => void) | undefined): void;
  registerStepTimeout(index: number, interrupt: (() => void) | undefined): void;
  interruptActiveChildren(): void;
  timeoutActiveChildren(): void;
  appendControlEvent(event: ReturnType<typeof buildControlEvent>): void;
  updateStepModel(flatIndex: number, attempt: ModelAttemptStart, now?: number): void;
  updateStepFromChildEvent(flatIndex: number, event: ChildEvent): void;
  /** Refresh the step activity clock for streamed output (not a child event). */
  markStepLiveness(flatIndex: number): void;
  flushPendingStepSteers(flatIndex: number): void;
  clearActivityState(): void;
  startActivityTimer(): void;
  disposeActivityTimer(): void;
  watchControlInbox(input: {
    onInterrupt: (request?: { reason?: string; source?: string }) => void;
    onTimeout: () => void;
  }): () => void;
}

function resolveSupervisorPauseMetadata(input: {
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  requestedAt: number;
}): AsyncStatus["pause"] | undefined {
  if (
    input.toolName !== "contact_supervisor" ||
    (input.toolArgs?.reason !== "need_decision" && input.toolArgs?.reason !== "interview_request")
  )
    return undefined;
  const summary = boundSupervisorSummary(input.toolArgs.message);
  return {
    kind: "awaiting_supervisor",
    requestedAt: input.requestedAt,
    ...(summary ? { summary } : {}),
    request: {
      tool: "contact_supervisor",
      reason: input.toolArgs.reason,
      ...(summary ? { summary } : {}),
    },
  };
}

export function createBackgroundRunControlOwner(
  input: BackgroundRunControlOwnerInput,
): BackgroundRunControlOwner {
  const { status, id, asyncDir, overallStartTime, controlConfig, appendEvent } = input;
  const statusPayload = status.statusPayload;
  const flatSteps = status.flatSteps;
  const activeChildInterrupts = new Map<number, () => void>();
  const activeChildTimeouts = new Map<number, () => void>();
  const pendingStepSteers: ChildMessageRequest[] = [];
  const observedIdleSince: Array<number | undefined> = statusPayload.steps.map((step) =>
    latestTimestamp(step.lastActivityAt, step.startedAt, overallStartTime),
  );
  // Latest wall-clock streaming observation per step; folded into step activity by the watchdog.
  const livenessObservedAt: Array<number | undefined> = statusPayload.steps.map(() => undefined);
  // Pi starts every tool call of a turn before any ends, so one "current tool" slot cannot
  // tell the idle watchdog whether a tool is still running.
  const inFlightToolsByStep = statusPayload.steps.map(() => createInFlightTools());
  const runtimeModelContexts: Array<
    { identity: SubagentModelIdentity; contextWindow: number } | undefined
  > = statusPayload.steps.map(() => undefined);
  const activeConfiguredModels: Array<string | undefined> = statusPayload.steps.map(
    () => undefined,
  );
  let activityTimer: NodeJS.Timeout | undefined;

  function register(
    map: Map<number, () => void>,
    index: number,
    interrupt: (() => void) | undefined,
    active: boolean,
  ): void {
    if (!interrupt) map.delete(index);
    else {
      map.set(index, interrupt);
      if (active) interrupt();
    }
  }

  function registerStepInterrupt(index: number, interrupt: (() => void) | undefined): void {
    register(activeChildInterrupts, index, interrupt, status.interrupted || status.cancelled);
  }

  function registerStepTimeout(index: number, interrupt: (() => void) | undefined): void {
    register(activeChildTimeouts, index, interrupt, status.timedOut);
  }

  function interruptActiveChildren(): void {
    for (const interrupt of activeChildInterrupts.values()) interrupt();
  }

  function timeoutActiveChildren(): void {
    for (const interrupt of activeChildTimeouts.values()) interrupt();
  }

  function appendControlEvent(event: ReturnType<typeof buildControlEvent>): void {
    if (
      statusPayload.state !== "running" ||
      controlConfig.notifyChannels.length === 0 ||
      !shouldNotifyControlEvent(controlConfig, event)
    )
      return;

    const withGeneration = { ...event, generation: lifecycleGeneration(statusPayload) };
    const episode =
      withGeneration.idleEpisodeId ??
      (withGeneration.reason === "context_pressure"
        ? `context-${withGeneration.contextPressureThreshold ?? "unknown"}`
        : `idle-${withGeneration.ts}`);
    if (
      !claimAttentionNotification(asyncDir, {
        generation: withGeneration.generation ?? 0,
        episode,
        index: withGeneration.index,
      })
    )
      return;
    appendEvent(
      JSON.stringify({
        type: "subagent.control",
        event: withGeneration,
        channels: controlConfig.notifyChannels,
        noticeText: formatControlNoticeMessage(withGeneration),
      }),
    );
  }

  function syncTopLevelCurrentTool(): void {
    let active: NonNullable<AsyncStatus["steps"]>[number] | undefined;
    for (const step of statusPayload.steps) {
      if (
        step.status !== "running" ||
        !step.currentTool ||
        (step.currentToolStartedAt ?? 0) < (active?.currentToolStartedAt ?? 0)
      )
        continue;
      active = step;
    }
    statusPayload.currentTool = active?.currentTool;
    statusPayload.currentToolStartedAt = active?.currentToolStartedAt;
    statusPayload.currentPath = active?.currentPath;
  }

  function markActivity(
    index: number,
    now: number,
  ): NonNullable<AsyncStatus["steps"]>[number] | undefined {
    const step = statusPayload.steps[index];
    if (!step) return undefined;
    const previous =
      latestTimestamp(
        observedIdleSince[index],
        step.lastActivityAt,
        step.startedAt,
        overallStartTime,
      ) ?? 0;
    const activityAt = Math.max(now, step.lastActivityAt ?? 0, previous + 1);
    observedIdleSince[index] = activityAt;
    step.activityState = undefined;
    step.idleEpisodeId = undefined;
    step.lastActivityAt = activityAt;
    statusPayload.lastActivityAt = Math.max(statusPayload.lastActivityAt ?? 0, activityAt);
    return step;
  }

  function deliverChildMessageRequest(request: ChildMessageRequest): void {
    const now = Date.now();
    if (statusPayload.state !== "running") {
      writeChildMessageAcceptanceForRequest(asyncDir, request, {
        status: "rejected",
        ts: now,
        acceptedIndexes: [],
        reason: `run is ${statusPayload.state}`,
      });
      return;
    }

    const { acceptedIndexes: accepted, rejected } = acceptChildMessageRequest({
      request,
      steps: statusPayload.steps,
      enqueue: (index, childRequest) => enqueueStepChildMessage(asyncDir, index, childRequest),
      now: () => now,
    });
    for (const index of accepted) {
      const step = markActivity(index, now);
      if (step && request.type === "steer") {
        step.steerCount = (step.steerCount ?? 0) + 1;
        step.lastSteerAt = now;
      }
    }

    if (accepted.length) {
      if (request.type === "steer") {
        statusPayload.steerCount = (statusPayload.steerCount ?? 0) + accepted.length;
        statusPayload.lastSteerAt = now;
      }
      statusPayload.lastUpdate = now;
      status.writeStatusPayload();
    }

    writeChildMessageAcceptanceForRequest(asyncDir, request, {
      status: accepted.length ? "accepted" : "rejected",
      ts: now,
      acceptedIndexes: accepted,
      ...(rejected.length ? { rejected } : {}),
      ...(accepted.length
        ? {}
        : { reason: rejected[0]?.reason ?? "no running child accepted the request" }),
    });
    appendEvent(
      JSON.stringify({
        type: request.type === "resume" ? "subagent.resume.requested" : "subagent.steer.requested",
        ts: now,
        runId: id,
        requestId: request.id,
        message: request.message,
        ...(request.source ? { source: request.source } : {}),
        ...(request.targetIndex !== undefined ? { targetIndex: request.targetIndex } : {}),
        acceptedIndexes: accepted,
        ...(rejected.length ? { rejected } : {}),
      }),
    );
  }

  function flushPendingStepSteers(index: number): void {
    const remaining: ChildMessageRequest[] = [];
    for (const request of pendingStepSteers.splice(0)) {
      if (request.targetIndex === undefined || request.targetIndex === index)
        deliverChildMessageRequest({ ...request, targetIndex: index });
      else remaining.push(request);
    }
    pendingStepSteers.push(...remaining);
  }

  /** Publish the step's most recently started still-running tool in the step snapshot. */
  function showInFlightStepTool(index: number): void {
    const step = statusPayload.steps[index];
    if (!step) return;
    const tool = inFlightToolsByStep[index]?.latest();
    step.currentTool = tool?.tool;
    step.currentToolArgs = tool?.args;
    step.currentToolStartedAt = tool?.startedAt;
    step.currentPath = tool?.path;
  }

  /** Drop tracked calls whose end can no longer arrive (new child attempt, next turn). */
  function clearStepInFlightTools(index: number): void {
    inFlightToolsByStep[index]?.clear();
    showInFlightStepTool(index);
  }

  function updateStepModel(index: number, attempt: ModelAttemptStart, now = Date.now()): void {
    const step = markActivity(index, now);
    if (!step) return;
    // Each attempt spawns a fresh child; a call left in flight can never report its end.
    clearStepInFlightTools(index);
    syncTopLevelCurrentTool();
    step.compaction = undefined;
    runtimeModelContexts[index] = undefined;
    activeConfiguredModels[index] = attempt.model;
    step.model = attempt.model;
    step.thinking = attempt.modelIdentity ? attempt.modelIdentity.thinking : attempt.thinking;
    step.modelIdentity =
      attempt.modelIdentity ?? canonicalSubagentModelIdentity(attempt.model, attempt.thinking);
    if (attempt.modelResolution) step.modelResolution = attempt.modelResolution;
    if (attempt.attemptedModels?.length) step.attemptedModels = attempt.attemptedModels;
    if (attempt.modelAttempts?.length) step.modelAttempts = attempt.modelAttempts;
    statusPayload.lastUpdate = now;
    status.writeStatusPayload();
  }

  /** Refresh the step activity clock for streamed output; not a child event, tool, or output. */
  function markStepLiveness(index: number): void {
    if (!statusPayload.steps[index]) return;
    livenessObservedAt[index] = Math.max(livenessObservedAt[index] ?? 0, Date.now());
  }

  function updateStepFromChildEvent(index: number, event: ChildEvent): void {
    let step = markActivity(index, Date.now());
    if (!step) return;

    const now = step.lastActivityAt ?? Date.now();
    statusPayload.currentStep = index;
    const pressureCrossings: Array<NonNullable<ReturnType<typeof detectContextPressureCrossing>>> =
      [];

    if (event.type === "compaction_start") {
      if (!step.compaction) step.compaction = { reason: event.reason };
    } else if (event.type === "compaction_end") {
      if (step.compaction?.reason === event.reason) step.compaction = undefined;
    } else if (event.type === "tool_execution_start" && event.toolName) {
      const pause = resolveSupervisorPauseMetadata({
        toolName: event.toolName,
        toolArgs: event.args,
        requestedAt: now,
      });
      if (pause?.kind === "awaiting_supervisor") {
        status.requestSupervisorPause(index, pause);
        // The pause transition writes and merges the status, replacing the
        // step object. Re-read it before applying the rest of this event.
        step = statusPayload.steps[index];
        if (!step) return;
      }
      step.toolCount = (step.toolCount ?? 0) + 1;
      const startedTool: InFlightTool = {
        ...(typeof event.toolCallId === "string" ? { toolCallId: event.toolCallId } : {}),
        tool: event.toolName,
        args: extractToolArgsPreview(event.args ?? {}),
        path: resolveCurrentPath(event.toolName, event.args),
        startedAt: now,
      };
      inFlightToolsByStep[index]?.start(startedTool);
      showInFlightStepTool(index);
      statusPayload.toolCount = (statusPayload.toolCount ?? 0) + 1;
    } else if (event.type === "tool_execution_end") {
      const endedTool = inFlightToolsByStep[index]?.end({
        ...(typeof event.toolCallId === "string" ? { toolCallId: event.toolCallId } : {}),
        ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
      });
      if (endedTool) {
        // Record the call that actually ended; a parallel sibling may still be running.
        step.recentTools ??= [];
        appendRecentProgressItem(step.recentTools, {
          tool: endedTool.tool,
          args: endedTool.args || "",
          endMs: now,
        });
      }
      showInFlightStepTool(index);
    } else if (event.type === "tool_result_end" && event.message)
      appendRecentStepOutput(
        step,
        extractTextFromContent(event.message.content).split("\n").slice(-10),
      );
    else if (event.type === "message_end" && event.message?.role === "assistant") {
      // The next assistant turn starts only after the tool batch ended, so any call still
      // tracked missed its end event; drop it rather than pausing idle detection forever.
      clearStepInFlightTools(index);
      appendRecentStepOutput(
        step,
        extractTextFromContent(event.message.content).split("\n").slice(-10),
      );
      step.turnCount = (step.turnCount ?? 0) + 1;
      const configuredModel = activeConfiguredModels[index];
      const configuredContextWindow = contextWindowForModel(
        configuredModel,
        flatSteps[index]?.contextWindows,
      );
      let runtimeModelContext = runtimeModelContexts[index];
      if (!configuredModel && runtimeModelContext === undefined) {
        runtimeModelContext = resolveRuntimeModelContext(
          event.message.provider,
          event.message.model,
          flatSteps[index]?.contextWindows,
        );
        if (runtimeModelContext) {
          runtimeModelContexts[index] = runtimeModelContext;
          step.model = runtimeModelReference(runtimeModelContext.identity);
          step.thinking = runtimeModelContext.identity.thinking;
          step.modelIdentity = runtimeModelContext.identity;
        }
      }
      step.contextUsage = updateContextUsageDiagnostics(step.contextUsage, event.message, {
        restored: false,
        contextWindow: configuredContextWindow ?? runtimeModelContext?.contextWindow,
      });
      while (true) {
        const pressure = detectContextPressureCrossing(
          step.contextUsage,
          step.contextPressureCrossedThresholds ?? [],
          now,
        );
        if (!pressure) break;
        step.contextPressureCrossedThresholds = [
          ...(step.contextPressureCrossedThresholds ?? []),
          pressure.crossedThreshold,
        ];
        step.contextPressure = pressure;
        pressureCrossings.push(pressure);
      }

      const usage = event.message.usage;
      if (usage) {
        const inputTokens = childUsageNumber(usage, "input", "inputTokens");
        const outputTokens = childUsageNumber(usage, "output", "outputTokens");
        const previousInput = step.tokens?.input ?? 0;
        const previousOutput = step.tokens?.output ?? 0;
        step.tokens = {
          input: previousInput + inputTokens,
          output: previousOutput + outputTokens,
          total: previousInput + previousOutput + inputTokens + outputTokens,
        };
        const totalInput = statusPayload.totalTokens?.input ?? 0;
        const totalOutput = statusPayload.totalTokens?.output ?? 0;
        statusPayload.totalTokens = {
          input: totalInput + inputTokens,
          output: totalOutput + outputTokens,
          total: totalInput + totalOutput + inputTokens + outputTokens,
        };
      }
      statusPayload.turnCount = Math.max(statusPayload.turnCount ?? 0, step.turnCount);
    }

    syncTopLevelCurrentTool();
    statusPayload.lastActivityAt = Math.max(statusPayload.lastActivityAt ?? 0, now);
    statusPayload.lastUpdate = now;
    // Persist the complete child-event projection before emitting pressure
    // notifications. The write can replace the step objects, so notifications
    // read their counters from the freshly merged status below.
    status.writeStatusPayload();

    const persistedStep = statusPayload.steps[index];
    if (!persistedStep) return;
    const flatStep = flatSteps[index];
    if (flatStep) {
      flatStep.contextPressure = persistedStep.contextPressure
        ? { ...persistedStep.contextPressure }
        : undefined;
      flatStep.contextPressureCrossedThresholds = persistedStep.contextPressureCrossedThresholds
        ? [...persistedStep.contextPressureCrossedThresholds]
        : undefined;
    }
    for (const pressure of pressureCrossings)
      appendControlEvent(
        buildControlEvent({
          type: "needs_attention",
          to: "needs_attention",
          runId: id,
          agent: persistedStep.agent,
          index,
          ts: now,
          message: formatContextPressureGuidance(pressure),
          contextPressureSeverity: pressure.severity,
          contextPressureThreshold: pressure.crossedThreshold,
          reason: "context_pressure",
          turns: persistedStep.turnCount,
          tokens: persistedStep.tokens?.total,
          toolCount: persistedStep.toolCount,
        }),
      );
  }

  function appendRecentStepOutput(
    step: NonNullable<AsyncStatus["steps"]>[number],
    lines: string[],
  ): void {
    const nonEmpty = lines.filter((line) => line.trim());
    if (!nonEmpty.length) return;
    step.recentOutput ??= [];
    step.recentOutput.push(...nonEmpty);
    if (step.recentOutput.length > 50) step.recentOutput.splice(0, step.recentOutput.length - 50);
  }

  function updateRunnerActivityState(now: number): boolean {
    if (!controlConfig.enabled || statusPayload.state !== "running") return false;
    let persisted: AsyncStatus | null = null;
    try {
      persisted = readStatus(asyncDir, { cache: false });
    } catch {
      /* local state remains usable */
    }
    if (persisted && persisted.state !== "running") {
      status.adoptConcurrentTerminalStatus();
      return false;
    }

    let changed = false;
    let runLastActivityAt =
      latestTimestamp(statusPayload.lastActivityAt, overallStartTime) ?? overallStartTime;
    for (const [index, step] of statusPayload.steps.entries()) {
      if (step.status !== "running") continue;
      const diskStep = persisted?.steps?.[index];
      const diskActivity = diskStep?.lastActivityAt;
      const idleSince =
        latestTimestamp(
          observedIdleSince[index],
          step.lastActivityAt,
          step.startedAt,
          overallStartTime,
        ) ?? overallStartTime;
      if (diskActivity !== undefined && diskActivity > idleSince) {
        observedIdleSince[index] = diskActivity;
        step.lastActivityAt = diskActivity;
        step.activityState = diskStep?.activityState;
        step.idleEpisodeId = diskStep?.idleEpisodeId;
        if (diskStep?.currentTool !== undefined) step.currentTool = diskStep.currentTool;
        else if (step.currentTool && diskStep) step.currentTool = undefined;
      }
      // Fold after disk adoption so newer persisted state wins over streaming liveness.
      const livenessAt = livenessObservedAt[index];
      if (
        livenessAt !== undefined &&
        livenessAt >
          (latestTimestamp(
            observedIdleSince[index],
            step.lastActivityAt,
            step.startedAt,
            overallStartTime,
          ) ?? 0)
      ) {
        // Streaming output is newer activity: recover exactly like a protocol event does
        // (clear idle state in memory, persist; no control event), so a later stall opens a
        // distinct idle episode.
        observedIdleSince[index] = livenessAt;
        step.lastActivityAt = livenessAt;
        if (step.activityState || step.idleEpisodeId) {
          step.activityState = undefined;
          step.idleEpisodeId = undefined;
          changed = true;
        }
      }
      const activityAt = latestTimestamp(observedIdleSince[index], idleSince) ?? idleSince;
      runLastActivityAt = Math.max(runLastActivityAt, activityAt);
      if (
        deriveActivityState({
          config: controlConfig,
          startedAt: step.startedAt ?? overallStartTime,
          lastActivityAt: activityAt,
          toolCallInFlight:
            (inFlightToolsByStep[index]?.size ?? 0) > 0 || Boolean(step.currentTool),
          compactionInFlight: Boolean(step.compaction),
          now,
        }) !== "needs_attention" ||
        step.activityState === "needs_attention"
      )
        continue;
      const idleEpisodeId = step.idleEpisodeId ?? `idle-${activityAt}`;
      step.idleEpisodeId = idleEpisodeId;
      step.activityState = "needs_attention";
      changed = true;
      appendControlEvent(
        buildControlEvent({
          to: "needs_attention",
          runId: id,
          agent: step.agent,
          index,
          ts: now,
          lastActivityAt: activityAt,
          elapsedMs: Math.max(0, now - activityAt),
          reason: "idle",
          idleEpisodeId,
        }),
      );
    }

    if (statusPayload.lastActivityAt !== runLastActivityAt) {
      statusPayload.lastActivityAt = runLastActivityAt;
      changed = true;
    }
    statusPayload.lastUpdate = now;
    if (changed) status.writeStatusPayload();
    return changed;
  }

  function clearActivityState(): void {
    const now = Date.now();
    for (const step of statusPayload.steps) {
      step.activityState = undefined;
      step.idleEpisodeId = undefined;
      step.compaction = undefined;
    }

    for (let index = 0; index < observedIdleSince.length; index++) observedIdleSince[index] = now;
    statusPayload.activityState = undefined;
  }

  function startActivityTimer(): void {
    if (!controlConfig.enabled || activityTimer) return;
    activityTimer = setInterval(
      () => updateRunnerActivityState(Date.now()),
      ACTIVITY_MONITOR_INTERVAL_MS,
    );
    activityTimer.unref?.();
  }

  function disposeActivityTimer(): void {
    if (activityTimer) clearInterval(activityTimer);
    activityTimer = undefined;
  }

  function routeControlRequest(request: ChildMessageRequest): void {
    const target =
      request.targetIndex === undefined ? undefined : statusPayload.steps[request.targetIndex];
    if (
      target?.status === "pending" ||
      (request.targetIndex === undefined &&
        !statusPayload.steps.some((step) => step.status === "running"))
    )
      pendingStepSteers.push(request);
    else deliverChildMessageRequest(request);
  }

  function watchControlInbox(watchInput: {
    onInterrupt: (request?: { reason?: string; source?: string }) => void;
    onTimeout: () => void;
  }): () => void {
    return watchAsyncControlInbox(asyncDir, {
      onInterrupt: watchInput.onInterrupt,
      onTimeout: watchInput.onTimeout,
      onSteer: routeControlRequest,
      onResume: routeControlRequest,
    });
  }
  return {
    registerStepInterrupt,
    registerStepTimeout,
    interruptActiveChildren,
    timeoutActiveChildren,
    appendControlEvent,
    updateStepModel,
    updateStepFromChildEvent,
    markStepLiveness,
    flushPendingStepSteers,
    clearActivityState,
    startActivityTimer,
    disposeActivityTimer,
    watchControlInbox,
  };
}
