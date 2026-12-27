import { DISABLED_COMPACT_ARTIFACT_CONFIG } from "../support/artifact-config-fixtures.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createBackgroundRunControlOwner } from "../../src/runs/background/run-control-owner.ts";
import { createBackgroundRunStatusOwner } from "../../src/runs/background/run-status-owner.ts";
import type { ChildEvent } from "../../src/runs/background/pi-streaming.ts";
import type { ResolvedControlConfig } from "../../src/shared/types.ts";
import { readStatus } from "../../src/shared/utils.ts";

type StatusOwner = Parameters<typeof createBackgroundRunControlOwner>[0]["status"];
type StatusPayload = StatusOwner["statusPayload"];

function messageEnd(totalTokens: number): ChildEvent {
  return {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      api: "mock-api",
      provider: "mock",
      model: "test-model",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: {
        input: 100,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  };
}

function cloneStepObjects(payload: StatusPayload): void {
  payload.steps = payload.steps.map((step) => ({ ...step }));
}

function makeOwner(options: { enabled: boolean } = { enabled: true }): {
  owner: ReturnType<typeof createBackgroundRunControlOwner>;
  payload: StatusPayload;
  events: Array<Record<string, unknown>>;
  asyncDir: string;
  flatStep: StatusOwner["flatSteps"][number];
} {
  const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "tlh-run-control-owner-"));
  const payload: StatusPayload = {
    runId: "run-control-test",
    mode: "single",
    state: "running",
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    lastUpdate: Date.now(),
    cwd: process.cwd(),
    currentStep: 0,
    steps: [
      {
        agent: "worker",
        status: "running",
        startedAt: Date.now(),
        recentTools: [],
        recentOutput: [],
      },
    ],
  };
  const flatSteps: StatusOwner["flatSteps"] = [
    {
      agent: "worker",
      task: "test task",
      contextWindows: { "mock/test-model": 1_000 },
      inheritProjectContext: false,
      inheritSkills: false,
    },
  ];
  const status: StatusOwner = {
    flatSteps,
    sessionEnabled: false,
    statusPayload: payload,
    terminalReason: {},
    activeRuntimeTrackers: new Map(),
    checkpointActiveRuntime: () => false,
    startRuntimeCheckpointTimer() {},
    disposeRuntimeCheckpointTimer() {},
    latestSessionFile: undefined,
    interrupted: false,
    cancelled: false,
    timedOut: false,
    supervisorPauseRequest: undefined,
    supervisorPauseTransitionFailed: false,
    durablePausingCheckpointPersisted: false,
    concurrentTerminalStatusAdopted: false,
    setControlHooks() {},
    beginTrackedSessionStep() {},
    recordAttemptSessionFile() {},
    registerSessionLeaseCheckpoint() {},
    refreshTrackedSessionFile() {
      return undefined;
    },
    writeStatusPayload() {
      payload.activityState = payload.steps.some((step) => step.activityState === "needs_attention")
        ? "needs_attention"
        : undefined;
      cloneStepObjects(payload);
    },
    recordAttemptFacts() {},
    recordStepTimeout() {},
    onChildProtocolOutputLimit() {},
    pausedStepResult() {
      throw new Error("not used in run-control projection tests");
    },
    timedOutStepResult() {
      throw new Error("not used in run-control projection tests");
    },
    pauseMetadataForIndex() {
      return undefined;
    },
    adoptConcurrentTerminalStatus() {
      return undefined;
    },
    requestSupervisorPause() {
      cloneStepObjects(payload);
    },
    cancel() {},
    interrupt() {},
    timeout() {},
    ownedPauseProcessesConfirmedStopped() {
      return true;
    },
    isPersistedAwaitingSupervisorPause() {
      return false;
    },
    applyPausedStepMetadata() {},
    startHeartbeat() {},
    stopHeartbeat() {},
  };
  const events: Array<Record<string, unknown>> = [];
  const controlConfig: ResolvedControlConfig = {
    enabled: options.enabled,
    needsAttentionAfterMs: 1,
    notifyOn: ["needs_attention"],
    notifyChannels: ["event"],
  };
  const owner = createBackgroundRunControlOwner({
    status,
    id: payload.runId,
    asyncDir,
    overallStartTime: payload.startedAt,
    controlConfig,
    appendEvent(line) {
      events.push(JSON.parse(line) as Record<string, unknown>);
    },
  });
  return { owner, payload, events, asyncDir, flatStep: flatSteps[0]! };
}

function makeProductionOwner(options: { needsAttentionAfterMs?: number } = {}): {
  owner: ReturnType<typeof createBackgroundRunControlOwner>;
  status: ReturnType<typeof createBackgroundRunStatusOwner>;
  asyncDir: string;
  events: Array<Record<string, unknown>>;
} {
  const events: Array<Record<string, unknown>> = [];
  const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "tlh-run-control-production-"));
  const startedAt = Date.now();
  const status = createBackgroundRunStatusOwner({
    id: "run-control-production",
    asyncDir,
    cwd: process.cwd(),
    plan: {
      kind: "single",
      task: {
        agent: "worker",
        task: "production run-control test",
        model: "mock/test-model",
        contextWindows: { "mock/test-model": 1_000 },
        inheritProjectContext: false,
        inheritSkills: false,
      },
    },
    overallStartTime: startedAt,
    artifactConfig: DISABLED_COMPACT_ARTIFACT_CONFIG,
    appendEvent() {},
  });
  const step = status.statusPayload.steps[0]!;
  step.status = "running";
  step.startedAt = startedAt;
  step.lastActivityAt = startedAt;
  status.writeStatusPayload();
  const owner = createBackgroundRunControlOwner({
    status,
    id: status.statusPayload.runId,
    asyncDir,
    overallStartTime: startedAt,
    controlConfig: {
      enabled: true,
      needsAttentionAfterMs: options.needsAttentionAfterMs ?? 180_000,
      notifyOn: ["needs_attention"],
      notifyChannels: ["event"],
    },
    appendEvent(line) {
      events.push(JSON.parse(line) as Record<string, unknown>);
    },
  });
  return { owner, status, asyncDir, events };
}

function cleanup(asyncDir: string): void {
  fs.rmSync(asyncDir, { recursive: true, force: true });
}

describe("background run-control child-event projection", () => {
  it("persists pressure without idle attention when controls are disabled", () => {
    const test = makeOwner({ enabled: false });
    try {
      test.owner.updateStepFromChildEvent(0, messageEnd(850));
      const step = test.payload.steps[0]!;
      assert.equal(step.contextPressure?.severity, "warning");
      assert.deepEqual(step.contextPressureCrossedThresholds, ["warning"]);
      assert.equal(step.activityState, undefined);
      assert.equal(step.idleEpisodeId, undefined);
      assert.equal(test.payload.activityState, undefined);
      assert.deepEqual(test.flatStep.contextPressureCrossedThresholds, ["warning"]);
      assert.equal(test.flatStep.contextPressure?.severity, "warning");
      assert.deepEqual(test.events, []);
    } finally {
      cleanup(test.asyncDir);
    }
  });

  it("leaves pressure out of idle attention and rearms a later genuine idle episode", async () => {
    const test = makeOwner();
    try {
      test.owner.updateStepFromChildEvent(0, messageEnd(850));
      let step = test.payload.steps[0]!;
      assert.equal(step.activityState, undefined);
      assert.equal(step.idleEpisodeId, undefined);
      assert.deepEqual(test.flatStep.contextPressureCrossedThresholds, ["warning"]);
      assert.equal(test.flatStep.contextPressure?.severity, "warning");
      assert.equal(test.events.length, 1);
      assert.equal(
        test.events[0]?.event && (test.events[0].event as Record<string, unknown>).reason,
        "context_pressure",
      );

      let tick: (() => void) | undefined;
      const originalSetInterval = globalThis.setInterval;
      const fakeTimer = { unref() {} } as ReturnType<typeof setInterval>;
      globalThis.setInterval = ((callback: () => void) => {
        tick = callback;
        return fakeTimer;
      }) as typeof setInterval;
      try {
        test.owner.startActivityTimer();
      } finally {
        globalThis.setInterval = originalSetInterval;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      tick?.();

      step = test.payload.steps[0]!;
      assert.equal(step.activityState, "needs_attention");
      assert.ok(step.idleEpisodeId);
      assert.equal(test.events.length, 2);
      const idleEvent = test.events[1]?.event as Record<string, unknown> | undefined;
      assert.equal(idleEvent?.reason, "idle");
      assert.equal(idleEvent?.idleEpisodeId, step.idleEpisodeId);
      test.owner.disposeActivityTimer();
    } finally {
      cleanup(test.asyncDir);
    }
  });

  it("persists both pressure crossings, final critical projection, and child/root tokens before notifying", () => {
    const test = makeOwner();
    try {
      test.owner.updateStepFromChildEvent(0, messageEnd(950));
      const step = test.payload.steps[0]!;
      assert.deepEqual(step.contextPressureCrossedThresholds, ["warning", "critical"]);
      assert.equal(step.contextPressure?.severity, "critical");
      assert.deepEqual(step.tokens, { input: 100, output: 20, total: 120 });
      assert.deepEqual(test.payload.totalTokens, { input: 100, output: 20, total: 120 });
      assert.equal(step.activityState, undefined);
      assert.equal(step.idleEpisodeId, undefined);
      assert.deepEqual(test.flatStep.contextPressureCrossedThresholds, ["warning", "critical"]);
      assert.equal(test.flatStep.contextPressure?.severity, "critical");
      assert.notEqual(test.flatStep.contextPressure, step.contextPressure);
      assert.notEqual(
        test.flatStep.contextPressureCrossedThresholds,
        step.contextPressureCrossedThresholds,
      );
      assert.deepEqual(
        test.events.map((entry) => {
          const event = entry.event as Record<string, unknown>;
          return {
            reason: event.reason,
            threshold: event.contextPressureThreshold,
            tokens: event.tokens,
          };
        }),
        [
          { reason: "context_pressure", threshold: "warning", tokens: 120 },
          { reason: "context_pressure", threshold: "critical", tokens: 120 },
        ],
      );
    } finally {
      cleanup(test.asyncDir);
    }
  });

  it("suppresses idle attention while any parallel tool call is in flight and resumes after", async () => {
    const test = makeOwner();
    try {
      const start = (name: string, id: string): ChildEvent => ({
        type: "tool_execution_start",
        toolName: name,
        args: {},
        toolCallId: id,
      });
      test.owner.updateStepFromChildEvent(0, start("bash", "long"));
      test.owner.updateStepFromChildEvent(0, start("read", "short"));
      test.owner.updateStepFromChildEvent(0, {
        type: "tool_execution_end",
        toolName: "read",
        toolCallId: "short",
      });
      // The long sibling is still running and is what progress shows.
      assert.equal(test.payload.steps[0]?.currentTool, "bash");

      let tick: (() => void) | undefined;
      const originalSetInterval = globalThis.setInterval;
      globalThis.setInterval = ((callback: () => void) => {
        tick = callback;
        return { unref() {} };
      }) as typeof setInterval;
      try {
        test.owner.startActivityTimer();
      } finally {
        globalThis.setInterval = originalSetInterval;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      tick?.();
      assert.equal(test.payload.steps[0]?.activityState, undefined);
      assert.equal(test.events.length, 0);

      test.owner.updateStepFromChildEvent(0, {
        type: "tool_execution_end",
        toolName: "bash",
        toolCallId: "long",
      });
      assert.equal(test.payload.steps[0]?.currentTool, undefined);
      await new Promise((resolve) => setTimeout(resolve, 5));
      tick?.();
      assert.equal(test.payload.steps[0]?.activityState, "needs_attention");
      test.owner.disposeActivityTimer();
    } finally {
      cleanup(test.asyncDir);
    }
  });

  function captureTick(owner: ReturnType<typeof createBackgroundRunControlOwner>): () => void {
    let tick: (() => void) | undefined;
    const originalSetInterval = globalThis.setInterval;
    const fakeTimer = { unref() {} } as ReturnType<typeof setInterval>;
    globalThis.setInterval = ((callback: () => void) => {
      tick = callback;
      return fakeTimer;
    }) as typeof setInterval;
    try {
      owner.startActivityTimer();
    } finally {
      globalThis.setInterval = originalSetInterval;
    }
    return () => tick?.();
  }

  it("records a liveness burst at the wall clock without drifting into the future", () => {
    const test = makeOwner();
    const realNow = Date.now;
    try {
      const base = test.payload.startedAt + 10_000;
      Date.now = () => base;
      const tick = captureTick(test.owner);
      for (let i = 0; i < 50; i++) test.owner.markStepLiveness(0);
      tick();
      assert.equal(test.payload.steps[0]?.lastActivityAt, base);
      assert.equal(test.payload.lastActivityAt, base);
      assert.equal(test.payload.steps[0]?.activityState, undefined);

      Date.now = () => base + 5;
      tick();
      assert.equal(test.payload.steps[0]?.activityState, "needs_attention");
      assert.equal(test.events.length, 1);
      const idleEvent = test.events[0]?.event as Record<string, unknown> | undefined;
      assert.equal(idleEvent?.reason, "idle");
      assert.equal(test.payload.steps[0]?.lastActivityAt, base);
      test.owner.disposeActivityTimer();
    } finally {
      Date.now = realNow;
      cleanup(test.asyncDir);
    }
  });

  it("persists recovery from needs_attention while streaming and opens a new episode on a later stall", () => {
    const test = makeProductionOwner({ needsAttentionAfterMs: 1_000 });
    const realNow = Date.now;
    try {
      const base = test.status.statusPayload.steps[0]!.startedAt!;
      let now = base + 2_000;
      Date.now = () => now;
      const tick = captureTick(test.owner);
      const persisted = () => readStatus(test.asyncDir, { cache: false });

      tick();
      const first = persisted()?.steps?.[0]?.idleEpisodeId;
      assert.equal(persisted()?.steps?.[0]?.activityState, "needs_attention");
      assert.equal(persisted()?.activityState, "needs_attention");
      assert.ok(first);
      const eventsAfterIdle = test.events.length;
      assert.equal(eventsAfterIdle, 1);

      now += 100;
      test.owner.markStepLiveness(0);
      tick();
      assert.equal(persisted()?.steps?.[0]?.activityState, undefined);
      assert.equal(persisted()?.steps?.[0]?.idleEpisodeId, undefined);
      assert.equal(persisted()?.activityState, undefined);
      assert.equal(persisted()?.steps?.[0]?.lastActivityAt, now);
      assert.equal(test.events.length, eventsAfterIdle);

      now += 2_000;
      tick();
      const second = persisted()?.steps?.[0]?.idleEpisodeId;
      assert.equal(persisted()?.steps?.[0]?.activityState, "needs_attention");
      assert.ok(second);
      assert.notEqual(second, first);
      assert.equal(test.events.length, eventsAfterIdle + 1);
      test.owner.disposeActivityTimer();
    } finally {
      Date.now = realNow;
      cleanup(test.asyncDir);
    }
  });

  it("adopts newer persisted status before folding a later liveness observation", () => {
    const test = makeProductionOwner();
    const realNow = Date.now;
    try {
      const step = test.status.statusPayload.steps[0]!;
      const base = step.startedAt!;
      Date.now = () => base + 20;
      const tick = captureTick(test.owner);
      // Local memory holds a stale tool; disk (written by a tool start/end) is newer than
      // local but older than the liveness delta: local base / disk +10 / delta +20.
      step.currentTool = "stale";
      const statusFile = path.join(test.asyncDir, "status.json");
      const disk = JSON.parse(fs.readFileSync(statusFile, "utf8"));
      disk.steps[0].lastActivityAt = base + 10;
      delete disk.steps[0].currentTool;
      fs.writeFileSync(statusFile, JSON.stringify(disk));

      test.owner.markStepLiveness(0);
      tick();
      assert.equal(test.status.statusPayload.steps[0]?.currentTool, undefined);
      assert.equal(test.status.statusPayload.steps[0]?.lastActivityAt, base + 20);
      test.owner.disposeActivityTimer();
    } finally {
      Date.now = realNow;
      cleanup(test.asyncDir);
    }
  });

  it("keeps a live sibling in flight when an end carries an unmatched id", () => {
    const test = makeOwner();
    try {
      const start = (toolCallId: string): ChildEvent => ({
        type: "tool_execution_start",
        toolName: "bash",
        toolCallId,
        args: { command: toolCallId },
      });
      test.owner.updateStepFromChildEvent(0, start("a"));
      test.owner.updateStepFromChildEvent(0, {
        type: "tool_execution_end",
        toolName: "bash",
        toolCallId: "ghost",
      });
      assert.equal(test.payload.steps[0]?.currentTool, "bash");
      assert.equal(test.payload.currentTool, "bash");
      test.owner.updateStepFromChildEvent(0, {
        type: "tool_execution_end",
        toolName: "bash",
        toolCallId: "a",
      });
      assert.equal(test.payload.steps[0]?.currentTool, undefined);
    } finally {
      cleanup(test.asyncDir);
    }
  });

  it("stores each command's output with that command when parallel calls end out of order", () => {
    const test = makeOwner();
    try {
      for (const toolCallId of ["slow", "fast"]) {
        test.owner.updateStepFromChildEvent(0, {
          type: "tool_execution_start",
          toolName: "bash",
          toolCallId,
          args: { command: toolCallId },
        });
      }
      for (const toolCallId of ["fast", "slow"]) {
        test.owner.updateStepFromChildEvent(0, {
          type: "tool_execution_end",
          toolName: "bash",
          toolCallId,
          result: { content: [{ type: "text", text: `${toolCallId} output\n` }] },
          isError: false,
        });
      }
      const step = test.payload.steps[0]!;
      assert.deepEqual(
        step.recentTools?.map(({ args, output }) => ({ args, output })),
        [
          { args: "fast", output: ["fast output"] },
          { args: "slow", output: ["slow output"] },
        ],
      );
      // A killed run answers with `recentOutput`, which must stay the subagent's own words.
      assert.deepEqual(step.recentOutput, []);
    } finally {
      cleanup(test.asyncDir);
    }
  });

  it("stores no output for file reads that worked or results without text", () => {
    const test = makeOwner();
    try {
      const text = (value: string) => ({ content: [{ type: "text", text: value }] });
      const finish = (toolName: string, isError: boolean, result: unknown) => {
        test.owner.updateStepFromChildEvent(0, {
          type: "tool_execution_start",
          toolName,
          args: {},
        });
        test.owner.updateStepFromChildEvent(0, {
          type: "tool_execution_end",
          toolName,
          result,
          isError,
        });
        return test.payload.steps[0]?.recentTools?.at(-1)?.output;
      };
      assert.equal(finish("read", false, text("SECRET=1")), undefined);
      assert.deepEqual(finish("read", true, text("ENOENT: no such file")), [
        "ENOENT: no such file",
      ]);
      for (const result of [undefined, null, "text", {}, { content: [{ type: "image" }, null] }]) {
        assert.equal(finish("bash", false, result), undefined);
      }
    } finally {
      cleanup(test.asyncDir);
    }
  });

  it("clears the run-level current tool when a new attempt drops in-flight calls", () => {
    const test = makeOwner();
    try {
      test.owner.updateStepFromChildEvent(0, {
        type: "tool_execution_start",
        toolName: "bash",
        toolCallId: "a",
        args: { command: "x" },
      });
      assert.equal(test.payload.currentTool, "bash");
      test.owner.updateStepModel(0, { model: "mock/test-model" } as never);
      assert.equal(test.payload.steps[0]?.currentTool, undefined);
      assert.equal(test.payload.currentTool, undefined);
      assert.equal(test.payload.currentPath, undefined);
    } finally {
      cleanup(test.asyncDir);
    }
  });

  it("re-reads a step after a pause status merge before applying the child event", () => {
    const test = makeOwner();
    try {
      test.owner.updateStepFromChildEvent(0, {
        type: "tool_execution_start",
        toolName: "contact_supervisor",
        args: { reason: "need_decision", message: "Need a decision" },
      });
      const step = test.payload.steps[0]!;
      assert.equal(step.toolCount, 1);
      assert.equal(step.currentTool, "contact_supervisor");
      assert.equal(test.payload.toolCount, 1);
    } finally {
      cleanup(test.asyncDir);
    }
  });

  it("applies supervisor-pause child fields through the real status-owner replacement", () => {
    const test = makeProductionOwner();
    try {
      test.owner.updateStepFromChildEvent(0, {
        type: "tool_execution_start",
        toolName: "contact_supervisor",
        args: { reason: "need_decision", message: "Need a decision" },
      });
      const persisted = JSON.parse(
        fs.readFileSync(path.join(test.asyncDir, "status.json"), "utf-8"),
      ) as StatusPayload & { state: string };
      const step = persisted.steps[0]!;
      assert.equal(persisted.state, "pausing");
      assert.equal(step.status, "pausing");
      assert.equal(step.toolCount, 1);
      assert.equal(step.currentTool, "contact_supervisor");
      assert.equal(test.status.statusPayload.steps[0]?.currentTool, "contact_supervisor");
    } finally {
      cleanup(test.asyncDir);
    }
  });
});
