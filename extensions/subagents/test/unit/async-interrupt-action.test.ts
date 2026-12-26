import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { makeSubagentState } from "../support/helpers.ts";
import {
  type AsyncStatusArtifactFixture,
  writeAsyncArtifactJson as writeJson,
} from "../support/async-artifact-fixtures.ts";
import {
  consumeChildMessageRequests,
  consumeChildMessageRequestsFromDir,
  enqueueStepChildMessage,
  stepSteerInboxDir,
  steerRequestsDir,
  writeChildMessageAcceptance,
} from "../../src/runs/background/control-channel.ts";
import { createSubagentExecutor } from "../../src/extension/subagent-executor.ts";
import { readStatus } from "../../src/shared/utils.ts";
import { buildSubagentRunTelemetry } from "../../src/shared/telemetry.ts";
import { ASYNC_DIR, RESULTS_DIR, type SubagentState } from "../../src/shared/types.ts";
function createState(): SubagentState {
  return makeSubagentState({
    baseCwd: "",
  });
}

function createRunningAsync(
  state: SubagentState,
  runId: string,
  options: { track?: boolean } = {},
): string {
  const asyncDir = path.join(ASYNC_DIR, runId);
  const sessionFile = path.join(asyncDir, "worker.jsonl");
  fs.mkdirSync(asyncDir, { recursive: true });
  fs.writeFileSync(sessionFile, "", "utf-8");
  writeJson(path.join(asyncDir, "status.json"), {
    runId,
    mode: "single",
    state: "running",
    pid: 12345,
    sessionId: "session",
    cwd: os.tmpdir(),
    startedAt: 100,
    lastUpdate: Date.now(),
    sessionFile,
    steps: [{ agent: "worker", status: "running", startedAt: 100, sessionFile }],
  });
  if (options.track !== false) {
    state.asyncJobs.set(runId, {
      asyncId: runId,
      asyncDir,
      status: "running",
      pid: 12345,
      agents: ["worker"],
      updatedAt: 100,
    });
  }
  return asyncDir;
}

type InterruptLifecycleState =
  | "paused"
  | "continued"
  | "cancelled"
  | "running"
  | "failed"
  | "complete";

function writeInterruptStatus(
  runId: string,
  state: InterruptLifecycleState,
  projectMarker = false,
): string {
  const asyncDir = path.join(ASYNC_DIR, runId);
  const sessionFile = path.join(asyncDir, "worker.jsonl");
  const now = Date.now();
  const pause = { kind: "awaiting_supervisor" as const };
  const cancel = { summary: "Cancelled by test.", cancelledAt: now };
  fs.mkdirSync(asyncDir, { recursive: true });
  fs.writeFileSync(sessionFile, "", "utf-8");
  writeJson(path.join(asyncDir, "status.json"), {
    runId,
    mode: "single",
    state,
    sessionId: "session",
    cwd: os.tmpdir(),
    startedAt: 100,
    lastUpdate: now,
    ...(state === "running" ? { pid: 12345 } : {}),
    ...(state === "paused" ? { pause } : {}),
    ...(state === "cancelled" ? { cancel } : {}),
    ...(projectMarker ? { projectAgents: [] } : {}),
    steps: [
      {
        agent: "worker",
        status: state,
        startedAt: 100,
        sessionFile,
        ...(state === "paused" ? { pause } : {}),
        ...(state === "cancelled" ? { cancel } : {}),
      },
    ],
  });
  return asyncDir;
}

function createMissingStatusDirectory(runId: string): string {
  const asyncDir = path.join(ASYNC_DIR, runId);
  fs.mkdirSync(asyncDir, { recursive: true });
  return asyncDir;
}

function cleanup(runId: string, asyncDir: string): void {
  fs.rmSync(asyncDir, { recursive: true, force: true });
  fs.rmSync(path.join(RESULTS_DIR, `${runId}.json`), { force: true });
}

function executorWithKill(
  state: SubagentState,
  kill: (pid: number, signal?: NodeJS.Signals | 0) => boolean,
  discoverAgents: () => { agents: any[] } = () => ({ agents: [] }),
) {
  return createSubagentExecutor({
    pi: {
      events: {
        emit() {},
        on() {
          return () => {};
        },
      },
      getSessionName() {
        return "parent";
      },
    } as any,
    state,
    config: { control: {} } as any,
    tempArtifactsDir: os.tmpdir(),
    getSubagentSessionRoot: (parentSessionFile) =>
      parentSessionFile
        ? path.join(path.dirname(parentSessionFile), path.basename(parentSessionFile, ".jsonl"))
        : os.tmpdir(),
    expandTilde: (value) => value,
    discoverAgents,
    kill,
  });
}

function ctx() {
  return {
    cwd: os.tmpdir(),
    hasUI: false,
    sessionManager: {
      getSessionId() {
        return "session";
      },
      getSessionFile() {
        return null;
      },
    },
    modelRegistry: {
      getAvailable() {
        return [];
      },
    },
  } as any;
}

function text(result: Awaited<ReturnType<ReturnType<typeof executorWithKill>["execute"]>>): string {
  return result.content[0]?.type === "text" ? result.content[0].text : "";
}

describe("async interrupt action", () => {
  it("queues steering for a running async child", async () => {
    const state = createState();
    const runId = `steer-disk-${Date.now().toString(36)}`;
    const asyncDir = createRunningAsync(state, runId, { track: false });
    try {
      const result = await executorWithKill(state, () => true).execute(
        "steer",
        { action: "steer", id: runId, message: "Focus on tests." },
        new AbortController().signal,
        undefined,
        ctx(),
      );

      assert.equal(result.isError, undefined);
      assert.match(text(result), new RegExp(`Steering queued for async run ${runId}`));
      const requests = consumeChildMessageRequests(asyncDir);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.type, "steer");
      assert.equal(requests[0]?.message, "Focus on tests.");
      assert.equal(requests[0]?.source, "steer-action");
      assert.equal(requests[0]?.targetIndex, undefined);
    } finally {
      cleanup(runId, asyncDir);
    }
  });

  it("rejects steering selected by the retired public directory", async () => {
    const state = createState();
    const runId = `steer-dir-${Date.now().toString(36)}`;
    const asyncDir = createRunningAsync(state, runId, { track: false });
    try {
      const result = await executorWithKill(state, () => true).execute(
        "steer",
        { action: "steer", dir: asyncDir, message: "Focus on validation." },
        new AbortController().signal,
        undefined,
        ctx(),
      );

      assert.equal(result.isError, true);
      assert.equal(
        text(result),
        "dir is no longer supported. Run directories are resolved internally; public dir selectors are no longer supported.",
      );
      assert.deepEqual(consumeChildMessageRequests(asyncDir), []);
    } finally {
      cleanup(runId, asyncDir);
    }
  });

  it("queues steering for a pending indexed async child", async () => {
    const state = createState();
    const runId = `steer-pending-${Date.now().toString(36)}`;
    const asyncDir = path.join(ASYNC_DIR, runId);
    writeJson(path.join(asyncDir, "status.json"), {
      runId,
      mode: "parallel",
      state: "running",
      pid: 12345,
      sessionId: "session",
      cwd: os.tmpdir(),
      startedAt: 100,
      lastUpdate: Date.now(),
      steps: [
        { agent: "done", status: "complete", startedAt: 100 },
        { agent: "later", status: "pending" },
      ],
    });
    try {
      const result = await executorWithKill(state, () => true).execute(
        "steer",
        { action: "steer", id: runId, index: 1, message: "Use the new API." },
        new AbortController().signal,
        undefined,
        ctx(),
      );

      assert.equal(result.isError, undefined);
      const requests = consumeChildMessageRequests(asyncDir);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.type, "steer");
      assert.equal(requests[0]?.message, "Use the new API.");
      assert.equal(requests[0]?.targetIndex, 1);
    } finally {
      cleanup(runId, asyncDir);
    }
  });

  it("queues indexed live resume natively without interrupt", async () => {
    const state = createState();
    const runId = `resume-native-${Date.now().toString(36)}`;
    const asyncDir = path.join(ASYNC_DIR, runId);
    const sessions = [path.join(asyncDir, "first.jsonl"), path.join(asyncDir, "second.jsonl")];
    fs.mkdirSync(asyncDir, { recursive: true });
    for (const sessionFile of sessions) fs.writeFileSync(sessionFile, "", "utf-8");
    writeJson(path.join(asyncDir, "status.json"), {
      runId,
      mode: "parallel",
      state: "running",
      pid: 12345,
      sessionId: "session",
      cwd: os.tmpdir(),
      startedAt: 100,
      lastUpdate: Date.now(),
      steps: [
        { agent: "first", status: "running", startedAt: 100, sessionFile: sessions[0] },
        { agent: "second", status: "running", startedAt: 100, sessionFile: sessions[1] },
      ],
    });
    const kills: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
    try {
      const result = await executorWithKill(state, (pid, signal) => {
        kills.push({ pid, signal });
        const requestDir = steerRequestsDir(asyncDir);
        const requestFile = fs.existsSync(requestDir) ? fs.readdirSync(requestDir)[0] : undefined;
        if (requestFile) {
          const request = JSON.parse(fs.readFileSync(path.join(requestDir, requestFile), "utf-8"));
          writeChildMessageAcceptance(asyncDir, {
            requestId: request.id,
            type: "resume",
            status: "accepted",
            ts: Date.now(),
            acceptedIndexes: [1],
          });
        }
        return true;
      }).execute(
        "resume",
        { action: "resume", id: runId, index: 1, message: "Continue with the focused fix." },
        new AbortController().signal,
        undefined,
        ctx(),
      );

      assert.equal(result.isError, undefined);
      assert.match(
        text(result),
        new RegExp(`Resume follow-up accepted for live async run ${runId} child 1`),
      );
      const requestFiles = fs.readdirSync(steerRequestsDir(asyncDir));
      assert.equal(requestFiles.length, 1);
      assert.equal(
        path.dirname(path.join(steerRequestsDir(asyncDir), requestFiles[0]!)),
        steerRequestsDir(asyncDir),
      );
      const requests = consumeChildMessageRequests(asyncDir);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.type, "resume");
      assert.equal(requests[0]?.targetIndex, 1);
      assert.equal(requests[0]?.message, "Continue with the focused fix.");
      assert.ok(kills.length >= 1);
      assert.equal(
        kills.every(({ signal }) => signal === 0),
        true,
      );
      assert.equal(fs.existsSync(path.join(asyncDir, "control", "interrupt.json")), false);
    } finally {
      cleanup(runId, asyncDir);
    }
  });

  it("returns runner rejection instead of optimistic resume success", async () => {
    const state = createState();
    const runId = `resume-rejected-${Date.now().toString(36)}`;
    const asyncDir = createRunningAsync(state, runId);
    try {
      const result = await executorWithKill(state, () => {
        const requestDir = steerRequestsDir(asyncDir);
        const requestFile = fs.existsSync(requestDir) ? fs.readdirSync(requestDir)[0] : undefined;
        if (requestFile) {
          const request = JSON.parse(fs.readFileSync(path.join(requestDir, requestFile), "utf-8"));
          writeChildMessageAcceptance(asyncDir, {
            requestId: request.id,
            type: "resume",
            status: "rejected",
            ts: Date.now(),
            acceptedIndexes: [],
            rejected: [{ index: 0, reason: "child is complete" }],
            reason: "child is complete",
          });
        }
        return true;
      }).execute(
        "resume",
        { action: "resume", id: runId, message: "Continue." },
        new AbortController().signal,
        undefined,
        ctx(),
      );
      assert.equal(result.isError, true);
      assert.match(text(result), /was not accepted: child is complete/);
      assert.equal(
        fs.existsSync(steerRequestsDir(asyncDir)) &&
          fs.readdirSync(steerRequestsDir(asyncDir)).length > 0,
        false,
      );
    } finally {
      cleanup(runId, asyncDir);
    }
  });

  it("reports unknown delivery after a live resume is queued without an acknowledgement", async (t) => {
    const state = createState();
    const runId = `resume-lost-ack-${Date.now().toString(36)}`;
    const asyncDir = createRunningAsync(state, runId);
    t.after(() => cleanup(runId, asyncDir));
    const result = await executorWithKill(state, () => {
      for (const request of consumeChildMessageRequests(asyncDir)) {
        enqueueStepChildMessage(asyncDir, 0, request);
      }
      return true;
    }).execute(
      "resume",
      { action: "resume", id: runId, message: "Continue." },
      new AbortController().signal,
      undefined,
      ctx(),
    );
    const queued = consumeChildMessageRequestsFromDir(stepSteerInboxDir(asyncDir, 0));
    assert.equal(queued.length, 1);
    assert.equal(result.isError, true);
    assert.match(text(result), /delivery is unknown/i);
    assert.doesNotMatch(text(result), /not accepted/i);
    assert.ok(queued[0]!.deliveryDeadlineAt! > queued[0]!.ts);
  });

  it("reports unknown delivery when the runner disappears before acknowledgement", async () => {
    const state = createState();
    const runId = `resume-ack-gone-${Date.now().toString(36)}`;
    const asyncDir = createRunningAsync(state, runId);
    let livenessChecks = 0;
    try {
      const result = await executorWithKill(state, () => {
        livenessChecks++;
        if (livenessChecks >= 3) {
          const error = new Error("gone") as NodeJS.ErrnoException;
          error.code = "ESRCH";
          throw error;
        }
        return true;
      }).execute(
        "resume",
        { action: "resume", id: runId, message: "Continue." },
        new AbortController().signal,
        undefined,
        ctx(),
      );
      assert.equal(result.isError, true);
      assert.match(text(result), /delivery is unknown.*runner disappeared/i);
      assert.equal(
        fs.existsSync(steerRequestsDir(asyncDir)) &&
          fs.readdirSync(steerRequestsDir(asyncDir)).length > 0,
        false,
      );
    } finally {
      cleanup(runId, asyncDir);
    }
  });

  it("rejects omitted-index live resume when multiple children are running", async () => {
    const state = createState();
    const runId = `resume-ambiguous-${Date.now().toString(36)}`;
    const asyncDir = path.join(ASYNC_DIR, runId);
    fs.mkdirSync(asyncDir, { recursive: true });
    writeJson(path.join(asyncDir, "status.json"), {
      runId,
      mode: "parallel",
      state: "running",
      pid: 12345,
      sessionId: "session",
      cwd: os.tmpdir(),
      startedAt: 100,
      lastUpdate: Date.now(),
      steps: [
        { agent: "first", status: "running", startedAt: 100 },
        { agent: "second", status: "running", startedAt: 100 },
      ],
    });
    try {
      const result = await executorWithKill(state, () => true).execute(
        "resume",
        { action: "resume", id: runId, message: "Continue." },
        new AbortController().signal,
        undefined,
        ctx(),
      );
      assert.equal(result.isError, true);
      assert.match(text(result), /has 2 running children\. Provide index to choose one/);
      assert.equal(fs.existsSync(steerRequestsDir(asyncDir)), false);
    } finally {
      cleanup(runId, asyncDir);
    }
  });

  it("rejects live resume and steer when session ownership is missing", async () => {
    const state = createState();
    const runId = `control-owner-missing-${Date.now().toString(36)}`;
    const asyncDir = path.join(ASYNC_DIR, runId);
    const sessionFile = path.join(asyncDir, "worker.jsonl");
    fs.mkdirSync(asyncDir, { recursive: true });
    fs.writeFileSync(sessionFile, "", "utf-8");
    writeJson(path.join(asyncDir, "status.json"), {
      runId,
      mode: "single",
      state: "running",
      pid: 12345,
      cwd: os.tmpdir(),
      startedAt: 100,
      lastUpdate: Date.now(),
      sessionFile,
      steps: [{ agent: "worker", status: "running", startedAt: 100, sessionFile }],
    });
    try {
      for (const action of ["resume", "steer"] as const) {
        const result = await executorWithKill(state, () => true).execute(
          action,
          { action, id: runId, message: "Continue." },
          new AbortController().signal,
          undefined,
          ctx(),
        );
        assert.equal(result.isError, true);
        assert.match(text(result), /owned by another session|ownership cannot be verified/);
      }
      assert.equal(fs.existsSync(steerRequestsDir(asyncDir)), false);
    } finally {
      cleanup(runId, asyncDir);
    }
  });

  it("rejects live resume after the runner has gone stale", async () => {
    const state = createState();
    const runId = `resume-gone-${Date.now().toString(36)}`;
    const asyncDir = createRunningAsync(state, runId, { track: false });
    try {
      const result = await executorWithKill(state, () => {
        const error = new Error("gone") as NodeJS.ErrnoException;
        error.code = "ESRCH";
        throw error;
      }).execute(
        "resume",
        { action: "resume", id: runId, message: "Continue." },
        new AbortController().signal,
        undefined,
        ctx(),
      );
      assert.equal(result.isError, true);
      assert.match(text(result), /was running when resume began.*No durable revival was started/);
      assert.doesNotMatch(text(result), /accepted for live async run/);
      const steerResult = await executorWithKill(state, () => true).execute(
        "steer",
        { action: "steer", id: runId, message: "Continue." },
        new AbortController().signal,
        undefined,
        ctx(),
      );
      assert.equal(steerResult.isError, true);
      assert.match(text(steerResult), /is not running or queued and cannot be steered/);
      assert.equal(fs.existsSync(steerRequestsDir(asyncDir)), false);
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state,
        "failed",
      );
    } finally {
      cleanup(runId, asyncDir);
    }
  });

  it("rejects live resume and steer for an artifact owned by another session", async () => {
    const state = createState();
    const runId = `control-foreign-${Date.now().toString(36)}`;
    const asyncDir = path.join(ASYNC_DIR, runId);
    const sessionFile = path.join(asyncDir, "worker.jsonl");
    fs.mkdirSync(asyncDir, { recursive: true });
    fs.writeFileSync(sessionFile, "", "utf-8");
    writeJson(path.join(asyncDir, "status.json"), {
      runId,
      mode: "single",
      state: "running",
      pid: 12345,
      sessionId: "other-session",
      cwd: os.tmpdir(),
      startedAt: 100,
      lastUpdate: Date.now(),
      sessionFile,
      steps: [{ agent: "worker", status: "running", startedAt: 100, sessionFile }],
    });
    try {
      for (const action of ["resume", "steer"] as const) {
        const result = await executorWithKill(state, () => true).execute(
          action,
          { action, id: runId, message: "Focus on the current diff." },
          new AbortController().signal,
          undefined,
          ctx(),
        );
        assert.equal(result.isError, true);
        assert.match(
          text(result),
          new RegExp(
            `owned by another session and cannot be ${action === "resume" ? "resumed" : "steered"}`,
          ),
        );
      }
      assert.equal(fs.existsSync(steerRequestsDir(asyncDir)), false);
    } finally {
      cleanup(runId, asyncDir);
    }
  });

  it("cancels a soft pause on a second interrupt only after the owner has stopped", async (t) => {
    const runId = `soft-interrupt-${Date.now().toString(36)}`;
    const asyncDir = writeInterruptStatus(runId, "paused");
    t.after(() => cleanup(runId, asyncDir));
    const status: AsyncStatusArtifactFixture = {
      runId,
      mode: "single",
      sessionId: "session",
      state: "paused",
      startedAt: 100,
      steps: [{ agent: "worker", status: "paused", terminationReason: "paused" }],
    };
    const file = path.join(asyncDir, "status.json");
    const executor = executorWithKill(createState(), () => true);
    const interrupt = () =>
      executor.execute(
        "interrupt",
        { action: "interrupt", id: runId },
        new AbortController().signal,
        undefined,
        ctx(),
      );
    writeJson(file, { ...status, pid: process.pid });
    assert.equal((await interrupt()).isError, true);
    assert.equal(readStatus(asyncDir)?.state, "paused");
    writeJson(file, status);
    const result = await interrupt();
    assert.equal(result.isError, undefined, text(result));
    assert.equal(readStatus(asyncDir)?.steps?.[0]?.status, "cancelled");
    assert.match(readStatus(asyncDir)?.cancel?.summary ?? "", /interrupt/i);
    assert.match(text(await interrupt()), /already cancelled/);
  });

  it("commits cancellation telemetry with the child and remaining cohort", async (t) => {
    const runId = `cancel-telemetry-${Date.now().toString(36)}`;
    const asyncDir = writeInterruptStatus(runId, "paused");
    t.after(() => cleanup(runId, asyncDir));
    const pause = { kind: "awaiting_supervisor" as const };
    const steps: AsyncStatusArtifactFixture["steps"] = [
      { agent: "worker", status: "paused", pause },
      { agent: "peer", status: "paused", pause: { kind: "cohort_pause" } },
    ];
    writeJson(path.join(asyncDir, "status.json"), {
      runId,
      mode: "parallel",
      sessionId: "session",
      state: "paused",
      startedAt: 100,
      steps,
      pause,
      telemetry: buildSubagentRunTelemetry({
        runId,
        execution: "async",
        mode: "parallel",
        provenance: { tlhVersion: "test", piVersion: "test", loadedAt: 100 },
        controls: {
          needsAttentionAfterMs: 2000,
          failedToolAttemptsBeforeAttention: 0,
          notifyOn: [],
          notifyChannels: [],
        },
        steps: steps.map(({ agent }, index) => ({
          agent,
          index,
          outcome: { state: "paused" as const },
        })),
        outcome: { state: "paused" },
      }),
    });
    const executor = executorWithKill(createState(), () => true);
    for (const index of [0, 1]) {
      const result = await executor.execute(
        "interrupt",
        { action: "interrupt", id: runId, index },
        new AbortController().signal,
        undefined,
        ctx(),
      );
      assert.equal(result.isError, undefined, text(result));
      const status = readStatus(asyncDir)!;
      assert.equal(status.state, index === 0 ? "paused" : "cancelled");
      assert.equal(status.telemetry?.outcome?.state, status.state);
      assert.equal(status.telemetry?.steps[index]?.outcome?.state, "cancelled");
      assert.equal(status.steps?.[index]?.pause, undefined);
      assert.equal(status.pause?.kind, index === 0 ? "cohort_pause" : undefined);
    }
  });

  it("keeps persisted interrupt cancellation semantics across async lifecycle states", async () => {
    const states = ["paused", "cancelled", "running", "failed", "complete", "missing"] as const;
    let caseNumber = 0;
    for (const persistedState of states) {
      const state = createState();
      const runId = `interrupt-async-${persistedState}-${Date.now().toString(36)}-${caseNumber++}`;
      const asyncDir =
        persistedState === "missing"
          ? createMissingStatusDirectory(runId)
          : writeInterruptStatus(runId, persistedState);
      const kills: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
      try {
        const result = await executorWithKill(state, (pid, signal) => {
          kills.push({ pid, signal });
          return true;
        }).execute(
          "interrupt",
          { action: "interrupt", id: runId },
          new AbortController().signal,
          undefined,
          ctx(),
        );

        if (persistedState === "paused" || persistedState === "cancelled") {
          assert.equal(result.isError, undefined, `async/${persistedState}`);
          assert.match(
            text(result),
            persistedState === "paused" ? /Cancelled paused (?:awaited )?run/ : /already cancelled/,
          );
        } else if (persistedState === "running") {
          assert.equal(result.isError, undefined);
          assert.match(text(result), new RegExp(`Interrupt requested for async run ${runId}`));
          assert.deepEqual(kills, [{ pid: 12345, signal: 0 }]);
        } else if (persistedState === "missing") {
          assert.equal(result.isError, true);
          assert.match(text(result), /ownership cannot be verified/);
          assert.deepEqual(kills, []);
        } else {
          assert.equal(result.isError, true, `async/${persistedState}`);
          assert.match(text(result), /No running async run with an interrupt-capable pid/);
          assert.deepEqual(kills, []);
        }
        assert.equal(
          fs.existsSync(path.join(asyncDir, "control", "interrupt.json")),
          persistedState === "running",
        );
      } finally {
        cleanup(runId, asyncDir);
      }
    }
  });

  it("interrupts a running async run resolved from disk after in-memory tracking is gone", async () => {
    const state = createState();
    const runId = `interrupt-disk-${Date.now().toString(36)}`;
    const asyncDir = createRunningAsync(state, runId, { track: false });
    try {
      const kills: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
      const result = await executorWithKill(state, (pid, signal) => {
        kills.push({ pid, signal });
        return true;
      }).execute(
        "interrupt",
        { action: "interrupt", id: runId },
        new AbortController().signal,
        undefined,
        ctx(),
      );

      assert.equal(result.isError, undefined);
      assert.match(text(result), new RegExp(`Interrupt requested for async run ${runId}`));
      assert.equal(fs.existsSync(path.join(asyncDir, "control", "interrupt.json")), true);
      assert.deepEqual(kills, [{ pid: 12345, signal: 0 }]);
    } finally {
      cleanup(runId, asyncDir);
    }
  });

  it("does not signal a recycled persisted pid during a direct interrupt", async () => {
    const state = createState();
    const runId = `interrupt-recycled-pid-${Date.now().toString(36)}`;
    const asyncDir = path.join(ASYNC_DIR, runId);
    const persistedAt = Date.now() - 60 * 60 * 1000;
    const sessionFile = path.join(asyncDir, "worker.jsonl");
    fs.mkdirSync(asyncDir, { recursive: true });
    fs.writeFileSync(sessionFile, "", "utf-8");
    writeJson(path.join(asyncDir, "status.json"), {
      runId,
      mode: "single",
      state: "running",
      pid: 12345,
      sessionId: "session",
      cwd: os.tmpdir(),
      startedAt: persistedAt,
      lastUpdate: persistedAt,
      sessionFile,
      steps: [{ agent: "worker", status: "running", startedAt: persistedAt, sessionFile }],
    });
    const kills: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
    try {
      const result = await executorWithKill(state, (pid, signal) => {
        kills.push({ pid, signal });
        return true;
      }).execute(
        "interrupt",
        { action: "interrupt", id: runId },
        new AbortController().signal,
        undefined,
        ctx(),
      );

      assert.equal(result.isError, undefined);
      assert.match(text(result), new RegExp(`Interrupt requested for async run ${runId}`));
      assert.equal(fs.existsSync(path.join(asyncDir, "control", "interrupt.json")), true);
      assert.deepEqual(kills, [{ pid: 12345, signal: 0 }]);
    } finally {
      cleanup(runId, asyncDir);
    }
  });

  it("does not report success for stale running status with a dead pid", async () => {
    const state = createState();
    const runId = `interrupt-esrch-${Date.now().toString(36)}`;
    const asyncDir = createRunningAsync(state, runId);
    try {
      const result = await executorWithKill(state, () => {
        const error = new Error("missing process") as NodeJS.ErrnoException;
        error.code = "ESRCH";
        throw error;
      }).execute(
        "interrupt",
        { action: "interrupt", id: runId },
        new AbortController().signal,
        undefined,
        ctx(),
      );

      assert.equal(result.isError, true);
      assert.match(text(result), /No running async run with an interrupt-capable pid/);
      assert.equal(fs.existsSync(path.join(asyncDir, "control", "interrupt.json")), false);
      const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
      assert.equal(status.state, "failed");
    } finally {
      cleanup(runId, asyncDir);
    }
  });
  describe("session-scoped control ownership (#826)", () => {
    function writeOwned(
      runId: string,
      opts: { sessionId?: string; state?: string; resultOwner?: string } = {},
    ) {
      const asyncDir = writeInterruptStatus(
        runId,
        (opts.state ?? "running") as InterruptLifecycleState,
      );
      const statusPath = path.join(asyncDir, "status.json");
      const status = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
      if (opts.sessionId === undefined) delete status.sessionId;
      else status.sessionId = opts.sessionId;
      writeJson(statusPath, status);
      if (opts.resultOwner !== undefined) {
        fs.mkdirSync(RESULTS_DIR, { recursive: true });
        fs.writeFileSync(
          path.join(RESULTS_DIR, `${runId}.json`),
          JSON.stringify({
            runId,
            sessionId: opts.resultOwner,
            success: false,
          }),
          "utf-8",
        );
      }
      return asyncDir;
    }
    function snapshot(asyncDir: string): string {
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else files.push(`${path.relative(asyncDir, full)}:${fs.readFileSync(full, "utf-8")}`);
        }
      };
      walk(asyncDir);
      return files.sort().join("\n");
    }

    const cases: Array<{
      name: string;
      opts: { sessionId?: string; resultOwner?: string };
      message: RegExp;
    }> = [
      {
        name: "foreign",
        opts: { sessionId: "other-session" },
        message: /owned by another session/,
      },
      { name: "ownerless", opts: {}, message: /ownership cannot be verified/ },
      {
        name: "conflicting",
        opts: { sessionId: "session", resultOwner: "other-session" },
        message: /ownership cannot be verified/,
      },
    ];

    for (const testCase of cases) {
      for (const persisted of ["running", "paused"] as const) {
        it(`fails closed for ${testCase.name} ${persisted} interrupt`, async () => {
          const state = createState();
          const runId = `interrupt-owner-${testCase.name}-${persisted}-${Date.now().toString(36)}`;
          const asyncDir = writeOwned(runId, { ...testCase.opts, state: persisted });
          if (persisted === "paused") {
            // Stale continuation claim that must not be recovered by a foreign caller.
            const statusPath = path.join(asyncDir, "status.json");
            const status = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
            status.lifecycle = {
              generation: 3,
              continuation: { phase: "claimed", claimToken: "stale", claimOwnerPid: 99999999 },
            };
            writeJson(statusPath, status);
          }
          const before = snapshot(asyncDir);
          const kills: unknown[] = [];
          try {
            const result = await executorWithKill(state, (pid, signal) => {
              kills.push({ pid, signal });
              return true;
            }).execute(
              "interrupt",
              { action: "interrupt", id: runId },
              new AbortController().signal,
              undefined,
              ctx(),
            );
            assert.equal(result.isError, true);
            assert.match(text(result), testCase.message);
            assert.match(text(result), /cannot be interrupted from this session/);
            assert.deepEqual(kills, []);
            assert.equal(snapshot(asyncDir), before);
          } finally {
            cleanup(runId, asyncDir);
          }
        });
      }

      it(`fails closed for ${testCase.name} steer without reconciling`, async () => {
        const state = createState();
        const runId = `steer-owner-${testCase.name}-${Date.now().toString(36)}`;
        const asyncDir = writeOwned(runId, testCase.opts);
        // Dead pid: an unauthorized reconcile would rewrite status to failed.
        const before = snapshot(asyncDir);
        try {
          const result = await executorWithKill(state, () => {
            const error = new Error("gone") as NodeJS.ErrnoException;
            error.code = "ESRCH";
            throw error;
          }).execute(
            "steer",
            { action: "steer", id: runId, message: "Nope." },
            new AbortController().signal,
            undefined,
            ctx(),
          );
          assert.equal(result.isError, true);
          assert.match(text(result), testCase.message);
          assert.equal(fs.existsSync(steerRequestsDir(asyncDir)), false);
          assert.equal(snapshot(asyncDir), before);
        } finally {
          cleanup(runId, asyncDir);
        }
      });
    }

    it("fails closed for a foreign tracked job interrupt even when the id is tracked", async () => {
      const state = createState();
      const runId = `interrupt-owner-tracked-${Date.now().toString(36)}`;
      const asyncDir = writeOwned(runId, { sessionId: "other-session" });
      state.asyncJobs.set(runId, {
        asyncId: runId,
        asyncDir,
        status: "running",
        pid: 12345,
        agents: ["worker"],
        updatedAt: 100,
      });
      const before = snapshot(asyncDir);
      const kills: unknown[] = [];
      try {
        for (const params of [
          { action: "interrupt", id: runId },
          { action: "interrupt" },
        ] as const) {
          const result = await executorWithKill(state, (pid, signal) => {
            kills.push({ pid, signal });
            return true;
          }).execute("interrupt", { ...params }, new AbortController().signal, undefined, ctx());
          assert.equal(result.isError, true);
          assert.doesNotMatch(text(result), /Interrupt requested/);
        }
        assert.deepEqual(kills, []);
        assert.equal(snapshot(asyncDir), before);
      } finally {
        cleanup(runId, asyncDir);
      }
    });
  });
});
