import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { resolveAsyncResumeTarget } from "../../src/runs/background/async-resume.ts";
import {
  checkPidLiveness,
  reconcileAsyncRun,
} from "../../src/runs/background/stale-run-reconciler.ts";
import {
  mergeAndWriteSourceRunnerStatus,
  transitionLifecycleStatus,
  writeNormalizedLifecycleStatus,
} from "../../src/runs/shared/lifecycle-state.ts";
import { readStatus } from "../../src/shared/utils.ts";

const STALE_LIVE_PID_MS = 24 * 60 * 60 * 1000;

function tempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeStatus(asyncDir: string, status: Record<string, unknown>): void {
  fs.mkdirSync(asyncDir, { recursive: true });
  fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify(status, null, 2), "utf-8");
}

function telemetryEnvelope(
  runId: string,
  outcome: Record<string, unknown>,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    run: { id: runId, execution: "async", mode: "single" },
    steps: [{ index: 0, agent: "worker", outcome: { state: "running" } }],
    outcome,
    provenance: { tlhVersion: "test-tlh", piVersion: "test-pi", loadedAt: 1_000 },
    controls: {
      needsAttentionAfterMs: 5_000,
      failedToolAttemptsBeforeAttention: 3,
      notifyOn: ["needs_attention"],
      notifyChannels: ["async"],
    },
  };
}

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe("async stale-run reconciliation", () => {
  it("classifies pid liveness without treating EPERM as dead", () => {
    assert.equal(
      checkPidLiveness(123, () => true),
      "alive",
    );
    assert.equal(
      checkPidLiveness(123, () => {
        throw errno("ESRCH");
      }),
      "dead",
    );
    assert.equal(
      checkPidLiveness(123, () => {
        throw errno("EPERM");
      }),
      "unknown",
    );
    assert.equal(
      checkPidLiveness(123, () => {
        throw new Error("boom");
      }),
      "unknown",
    );
  });

  it("bypasses the status cache during reconciliation", () => {
    const root = tempRoot("pi-stale-run-cache-bypass-");
    try {
      const asyncDir = path.join(root, "run-cache-bypass");
      const resultsDir = path.join(root, "results");
      const statusPath = path.join(asyncDir, "status.json");
      const stale = {
        runId: "run-cache-bypass",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
      };
      const fresh = {
        ...stale,
        state: "complete",
        pid: undefined,
        endedAt: 2000,
        lastUpdate: 2000,
        steps: [{ agent: "worker", status: "complete", startedAt: 1000 }],
      };
      writeStatus(asyncDir, stale);
      const before = fs.readFileSync(statusPath);
      const metadata = fs.statSync(statusPath);
      let body = JSON.stringify(stale);
      const statusRead = {
        statSync: () => metadata,
        readFileSync: () => body,
        sleep: () => {},
      };
      assert.equal(readStatus(asyncDir, statusRead)?.state, "running");
      body = JSON.stringify(fresh);

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        statusRead,
        now: () => 3000,
      });
      assert.equal(result.repaired, false);
      assert.equal(result.status?.state, "complete");
      assert.equal(fs.existsSync(path.join(resultsDir, "run-cache-bypass.json")), false);
      assert.deepEqual(fs.readFileSync(statusPath), before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not publish a stale failure when the runner finishes during the PID check", () => {
    const root = tempRoot("pi-stale-finish-race-");
    try {
      const asyncDir = path.join(root, "run-finished");
      const resultsDir = path.join(root, "results");
      const running = writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-finished",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        steps: [{ agent: "worker", status: "running" }],
      });

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => {
          // A normal runner merge keeps the generation. Its result has already been consumed.
          mergeAndWriteSourceRunnerStatus(asyncDir, {
            ...running,
            state: "complete",
            endedAt: 2000,
            steps: [{ agent: "worker", status: "complete" }],
          });
          throw errno("ESRCH");
        },
      });

      assert.equal(result.repaired, false);
      assert.equal(result.status?.state, "complete");
      assert.equal(readStatus(asyncDir)?.lifecycle?.generation, running.lifecycle?.generation);
      assert.equal(fs.existsSync(path.join(resultsDir, "run-finished.json")), false);
      assert.equal(fs.existsSync(path.join(asyncDir, "events.jsonl")), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("marks a running async run failed when the runner pid is dead and no result exists", () => {
    const root = tempRoot("pi-stale-run-");
    try {
      const asyncDir = path.join(root, "run-dead");
      const resultsDir = path.join(root, "results");
      writeStatus(asyncDir, {
        runId: "run-dead",
        sessionId: "session-current",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        currentStep: 0,
        steps: [{ agent: "scout", status: "running", startedAt: 1000 }],
      });

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => {
          throw errno("ESRCH");
        },
        now: () => 2000,
      });

      assert.equal(result.repaired, true);
      assert.equal(result.status?.state, "failed");
      assert.match(
        result.message ?? "",
        /process 12345 exited or disappeared before writing a result/,
      );
      const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
      assert.equal(status.state, "failed");
      assert.equal(status.sessionId, "session-current");
      assert.equal(status.steps?.[0]?.status, "failed");
      assert.match(
        status.steps?.[0]?.error,
        /process 12345 exited or disappeared before writing a result/,
      );
      const resultJson = JSON.parse(
        fs.readFileSync(path.join(resultsDir, "run-dead.json"), "utf-8"),
      );
      assert.equal(resultJson.success, false);
      assert.equal(resultJson.sessionId, "session-current");
      assert.equal(resultJson.state, "failed");
      assert.equal(resultJson.exitCode, 1);
      assert.match(
        resultJson.summary,
        /process 12345 exited or disappeared before writing a result/,
      );
      assert.match(
        fs.readFileSync(path.join(asyncDir, "events.jsonl"), "utf-8"),
        /subagent\.run\.repaired_stale/,
      );
      fs.rmSync(asyncDir, { recursive: true, force: true });
      const resultOnlyTarget = resolveAsyncResumeTarget(
        { id: "run-dead" },
        { asyncDirRoot: root, resultsDir },
        { requireSessionFile: false },
      );
      assert.equal(resultOnlyTarget.kind, "revive");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains a live PID before the 24-hour stale-record cutoff", () => {
    const root = tempRoot("pi-stale-live-pid-fresh-");
    try {
      const asyncDir = path.join(root, "run-live-fresh");
      const resultsDir = path.join(root, "results");
      writeStatus(asyncDir, {
        runId: "run-live-fresh",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 2001,
        steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
      });
      const before = fs.readFileSync(path.join(asyncDir, "status.json"));

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => true,
        now: () => STALE_LIVE_PID_MS + 2000,
      });

      assert.equal(result.repaired, false);
      assert.equal(result.status?.state, "running");
      assert.equal(result.status?.pid, 12345);
      assert.equal(fs.existsSync(path.join(resultsDir, "run-live-fresh.json")), false);
      assert.deepEqual(fs.readFileSync(path.join(asyncDir, "status.json")), before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains a live PID at the exact injected stale-record cutoff", () => {
    const root = tempRoot("pi-stale-live-pid-exact-");
    try {
      const asyncDir = path.join(root, "run-live-exact");
      const resultsDir = path.join(root, "results");
      writeStatus(asyncDir, {
        runId: "run-live-exact",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
      });
      const before = fs.readFileSync(path.join(asyncDir, "status.json"));

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => true,
        now: () => 2000,
        staleAlivePidMs: 1000,
      });

      assert.equal(result.repaired, false);
      assert.equal(result.status?.state, "running");
      assert.equal(result.status?.pid, 12345);
      assert.equal(fs.existsSync(path.join(resultsDir, "run-live-exact.json")), false);
      assert.deepEqual(fs.readFileSync(path.join(asyncDir, "status.json")), before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails a live PID after the stale-record cutoff and clears ownership", () => {
    const root = tempRoot("pi-stale-live-pid-old-");
    try {
      const asyncDir = path.join(root, "run-live-old");
      const resultsDir = path.join(root, "results");
      writeStatus(asyncDir, {
        runId: "run-live-old",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
      });

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => true,
        now: () => STALE_LIVE_PID_MS + 1001,
      });

      assert.equal(result.repaired, true);
      assert.equal(result.status?.state, "failed");
      assert.equal(result.status?.pid, undefined);
      assert.match(result.message ?? "", /live PID, but status has not updated/);
      assert.match(result.message ?? "", /PID ownership cannot be verified/);
      const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
      assert.equal(status.pid, undefined);
      assert.equal(status.state, "failed");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not fail a stale snapshot when the running record refreshes before commit", () => {
    const root = tempRoot("pi-stale-live-pid-race-");
    try {
      const asyncDir = path.join(root, "run-live-race");
      const resultsDir = path.join(root, "results");
      writeStatus(asyncDir, {
        runId: "run-live-race",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
      });
      const refreshedAt = STALE_LIVE_PID_MS + 1500;
      let refreshed = false;

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => {
          if (!refreshed) {
            refreshed = true;
            const current = readStatus(asyncDir);
            assert.ok(current);
            writeNormalizedLifecycleStatus(asyncDir, {
              ...current,
              lastUpdate: refreshedAt,
            });
          }
          return true;
        },
        now: () => STALE_LIVE_PID_MS + 2000,
      });

      assert.equal(result.repaired, false);
      assert.equal(result.status?.state, "running");
      assert.equal(result.status?.pid, 12345);
      assert.equal(result.status?.lastUpdate, refreshedAt);
      assert.equal(fs.existsSync(path.join(resultsDir, "run-live-race.json")), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains an unknown PID before the stale-record cutoff", () => {
    const root = tempRoot("pi-stale-unknown-pid-fresh-");
    try {
      const asyncDir = path.join(root, "run-unknown-fresh");
      const resultsDir = path.join(root, "results");
      writeStatus(asyncDir, {
        runId: "run-unknown-fresh",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 2001,
        steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
      });
      const before = fs.readFileSync(path.join(asyncDir, "status.json"));

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => {
          throw errno("EPERM");
        },
        now: () => STALE_LIVE_PID_MS + 2000,
      });

      assert.equal(result.repaired, false);
      assert.equal(result.status?.state, "running");
      assert.equal(result.status?.pid, 12345);
      assert.equal(fs.existsSync(path.join(resultsDir, "run-unknown-fresh.json")), false);
      assert.deepEqual(fs.readFileSync(path.join(asyncDir, "status.json")), before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails an old unknown PID using startedAt when lastUpdate is absent", () => {
    const root = tempRoot("pi-stale-unknown-pid-old-");
    try {
      const asyncDir = path.join(root, "run-unknown-old");
      const resultsDir = path.join(root, "results");
      writeStatus(asyncDir, {
        runId: "run-unknown-old",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
      });

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => {
          throw errno("EPERM");
        },
        now: () => STALE_LIVE_PID_MS + 1001,
      });

      assert.equal(result.repaired, true);
      assert.equal(result.status?.state, "failed");
      assert.equal(result.status?.pid, undefined);
      assert.match(result.message ?? "", /PID ownership cannot be verified/);
      const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
      assert.equal(status.pid, undefined);
      assert.equal(status.state, "failed");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps old live pausing ownership lifecycle-protected", () => {
    const root = tempRoot("pi-stale-pausing-live-pid-");
    try {
      const asyncDir = path.join(root, "run-pausing");
      const resultsDir = path.join(root, "results");
      writeStatus(asyncDir, {
        runId: "run-pausing",
        mode: "single",
        state: "pausing",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        pause: { kind: "awaiting_supervisor", ownerPid: 12345 },
        steps: [{ agent: "worker", status: "pausing" }],
      });
      const before = fs.readFileSync(path.join(asyncDir, "status.json"));

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => true,
        now: () => STALE_LIVE_PID_MS + 1001,
      });

      assert.equal(result.repaired, false);
      assert.equal(result.status?.state, "pausing");
      assert.equal(result.status?.pid, 12345);
      assert.equal(fs.existsSync(path.join(resultsDir, "run-pausing.json")), false);
      assert.deepEqual(fs.readFileSync(path.join(asyncDir, "status.json")), before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails pending parallel steps while leaving terminal siblings unchanged", () => {
    const root = tempRoot("pi-stale-pending-step-");
    try {
      const asyncDir = path.join(root, "run-pending");
      writeStatus(asyncDir, {
        runId: "run-pending",
        mode: "parallel",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        steps: [
          { agent: "queued", status: "pending" },
          { agent: "done", status: "complete", endedAt: 1500, error: "finished" },
        ],
      });
      const result = reconcileAsyncRun(asyncDir, {
        kill: () => {
          throw errno("ESRCH");
        },
        now: () => 2000,
      });
      assert.equal(result.repaired, true);
      assert.equal(result.status?.steps?.[0]?.status, "failed");
      assert.equal(result.status?.steps?.[0]?.terminationReason, "process_exit");
      assert.equal(result.status?.steps?.[0]?.error, result.message);
      assert.equal(result.status?.steps?.[1]?.status, "complete");
      assert.equal(result.status?.steps?.[1]?.error, "finished");
      assert.equal(result.status?.steps?.[1]?.endedAt, 1500);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves unreadable stale status untouched", () => {
    const root = tempRoot("pi-stale-unreadable-");
    try {
      const asyncDir = path.join(root, "run-unreadable");
      fs.mkdirSync(asyncDir, { recursive: true });
      const statusPath = path.join(asyncDir, "status.json");
      fs.writeFileSync(statusPath, "{not-json", "utf8");
      const before = fs.readFileSync(statusPath);
      assert.throws(() =>
        reconcileAsyncRun(asyncDir, {
          kill: () => {
            throw errno("ESRCH");
          },
        }),
      );
      assert.deepEqual(fs.readFileSync(statusPath), before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("retires live activity when failing the active stale step", () => {
    const root = tempRoot("pi-stale-health-repair-");
    try {
      const asyncDir = path.join(root, "run-stale-health");
      const resultsDir = path.join(root, "results");
      writeStatus(asyncDir, {
        runId: "run-stale-health",
        activityState: "needs_attention",
        currentTool: "bash",
        currentToolStartedAt: 1001,
        currentPath: "file",
        toolCount: 3,
        mode: "parallel",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        currentStep: 1,
        steps: [
          {
            agent: "finished",
            status: "complete",
            startedAt: 1000,
            activityState: "needs_attention",
          },
          {
            agent: "worker",
            status: "running",
            startedAt: 1000,
            activityState: "needs_attention",
            idleEpisodeId: "attempt-a~idle~1",
            compaction: { reason: "overflow" },
          },
        ],
      });

      const repaired = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => {
          throw errno("ESRCH");
        },
        now: () => 2000,
      });
      assert.equal(repaired.repaired, true);
      assert.equal(repaired.status?.state, "failed");
      assert.equal(repaired.status?.steps?.[0]?.status, "complete");
      assert.equal(repaired.status?.steps?.[0]?.activityState, "needs_attention");
      assert.equal(repaired.status?.steps?.[1]?.status, "failed");
      assert.equal(repaired.status?.steps?.[1]?.activityState, undefined);
      assert.equal(repaired.status?.steps?.[1]?.idleEpisodeId, undefined);
      assert.equal(repaired.status?.activityState, undefined);
      assert.equal(repaired.status?.currentTool, undefined);
      assert.equal(repaired.status?.currentToolStartedAt, undefined);
      assert.equal(repaired.status?.currentPath, undefined);
      assert.equal(repaired.status?.toolCount, 3);
      assert.equal(repaired.status?.steps?.[1]?.compaction, undefined);

      const result = JSON.parse(
        fs.readFileSync(path.join(resultsDir, "run-stale-health.json"), "utf-8"),
      );
      assert.equal(result.results[0].success, true);
      assert.equal(result.results[1].success, false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves existing result bytes and finished sibling health during stale merge", () => {
    const root = tempRoot("pi-stale-health-result-");
    try {
      const asyncDir = path.join(root, "run-stale-health-result");
      const resultsDir = path.join(root, "results");
      fs.mkdirSync(resultsDir, { recursive: true });
      writeStatus(asyncDir, {
        runId: "run-stale-health-result",
        mode: "parallel",
        state: "running",
        startedAt: 1000,
        lastUpdate: 1000,
        currentStep: 1,
        steps: [
          {
            agent: "finished",
            status: "complete",
            startedAt: 1000,
            activityState: "needs_attention",
          },
          {
            agent: "worker",
            status: "running",
            startedAt: 1000,
            activityState: "needs_attention",
            idleEpisodeId: "attempt-a~idle~1",
            compaction: { reason: "threshold" },
          },
        ],
      });
      const resultPath = path.join(resultsDir, "run-stale-health-result.json");
      const resultContent = `${JSON.stringify(
        {
          id: "run-stale-health-result",
          agent: "finished",
          mode: "parallel",
          success: false,
          state: "failed",
          summary: "one child failed",
          results: [
            {
              agent: "finished",
              success: true,
              output: "done",
              activityState: "active_long_running",
            },
            {
              agent: "worker",
              success: false,
              output: "",
              error: "worker stopped before completion",
              activityState: "needs_attention",
              idleEpisodeId: "attempt-a~idle~1",
              compaction: { reason: "manual" },
            },
          ],
          exitCode: 1,
          timestamp: 1500,
          durationMs: 500,
          asyncDir,
        },
        null,
        2,
      )}\n`;
      fs.writeFileSync(resultPath, resultContent, "utf-8");

      const repaired = reconcileAsyncRun(asyncDir, {
        resultsDir,
        now: () => 2000,
      });

      assert.equal(repaired.repaired, true);
      assert.equal(repaired.status?.state, "failed");
      assert.equal(repaired.status?.steps?.[0]?.status, "complete");
      assert.equal(repaired.status?.steps?.[0]?.activityState, "needs_attention");
      assert.equal(repaired.status?.steps?.[1]?.status, "failed");
      assert.equal(repaired.status?.steps?.[1]?.error, "worker stopped before completion");
      assert.equal(repaired.status?.steps?.[1]?.activityState, undefined);
      assert.equal(repaired.status?.steps?.[1]?.compaction, undefined);
      assert.equal(fs.readFileSync(resultPath, "utf-8"), resultContent);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("sanitizes status model metadata before result merge and failed repair", () => {
    const root = tempRoot("pi-stale-status-boundary-");
    try {
      const resultsDir = path.join(root, "results");
      fs.mkdirSync(resultsDir, { recursive: true });
      const fallbackDir = path.join(root, "run-status-fallback");
      writeStatus(fallbackDir, {
        runId: "run-status-fallback",
        mode: "single",
        state: "running",
        startedAt: 1000,
        lastUpdate: 1000,
        steps: [
          {
            agent: "worker",
            status: "running",
            modelIdentity: { provider: "", model: "gpt-5", thinking: "turbo" },
            modelResolution: { kind: "invalid", reason: "bad status metadata" },
          },
        ],
      });
      fs.writeFileSync(
        path.join(resultsDir, "run-status-fallback.json"),
        JSON.stringify({
          id: "run-status-fallback",
          success: false,
          state: "failed",
          results: [
            {
              agent: "worker",
              success: false,
              modelIdentity: { provider: "anthropic", model: "claude-sonnet-4", thinking: "high" },
              modelResolution: {
                kind: "restored",
                original: { provider: "anthropic", model: "claude-sonnet-4", thinking: "high" },
                resumed: { provider: "anthropic", model: "claude-sonnet-4", thinking: "high" },
                reason: "valid result metadata",
              },
            },
          ],
        }),
        "utf-8",
      );

      const merged = reconcileAsyncRun(fallbackDir, { resultsDir, now: () => 2000 });
      assert.deepEqual(merged.status?.steps?.[0]?.modelIdentity, {
        provider: "",
        model: "gpt-5",
        thinking: "turbo",
      });
      assert.deepEqual(merged.status?.steps?.[0]?.modelResolution, {
        kind: "invalid",
        reason: "bad status metadata",
      });

      const repairDir = path.join(root, "run-status-no-fallback");
      writeStatus(repairDir, {
        runId: "run-status-no-fallback",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        steps: [
          {
            agent: "worker",
            status: "running",
            thinking: "turbo",
            modelIdentity: { provider: "openai", model: "gpt-5", thinking: "turbo" },
            modelResolution: {
              kind: "fallback",
              original: { provider: "openai", model: "gpt-5", thinking: "" },
              resumed: { provider: "anthropic", model: "claude-sonnet-4", thinking: "max" },
              reason: "sanitized status metadata",
            },
          },
        ],
      });
      const repaired = reconcileAsyncRun(repairDir, {
        resultsDir,
        kill: () => {
          throw errno("ESRCH");
        },
        now: () => 2000,
      });
      assert.deepEqual(repaired.status?.steps?.[0]?.modelIdentity, {
        provider: "openai",
        model: "gpt-5",
        thinking: "turbo",
      });
      assert.deepEqual(repaired.status?.steps?.[0]?.modelResolution, {
        kind: "fallback",
        original: { provider: "openai", model: "gpt-5", thinking: "" },
        resumed: { provider: "anthropic", model: "claude-sonnet-4", thinking: "max" },
        reason: "sanitized status metadata",
      });
      const repairedArtifact = JSON.parse(
        fs.readFileSync(path.join(resultsDir, "run-status-no-fallback.json"), "utf-8"),
      );
      assert.deepEqual(repairedArtifact.results[0].modelIdentity, {
        provider: "openai",
        model: "gpt-5",
        thinking: "turbo",
      });
      assert.deepEqual(
        repairedArtifact.results[0].modelResolution,
        repaired.status?.steps?.[0]?.modelResolution,
      );
      assert.equal(repairedArtifact.results[0].thinking, undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps stale repair successful when the event log cannot be appended", () => {
    const root = tempRoot("pi-stale-event-log-collision-");
    try {
      const asyncDir = path.join(root, "run-dead-events-dir");
      const resultsDir = path.join(root, "results");
      writeStatus(asyncDir, {
        runId: "run-dead-events-dir",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        currentStep: 0,
        steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
      });
      fs.mkdirSync(path.join(asyncDir, "events.jsonl"));

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => {
          throw errno("ESRCH");
        },
        now: () => 2000,
      });

      assert.equal(result.repaired, true);
      assert.equal(result.status?.state, "failed");
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state,
        "failed",
      );
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(resultsDir, "run-dead-events-dir.json"), "utf-8"))
          .success,
        false,
      );
      assert.equal(fs.statSync(path.join(asyncDir, "events.jsonl")).isDirectory(), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("repairs stale status with per-child result outcomes", () => {
    const root = tempRoot("pi-stale-mixed-result-");
    try {
      const asyncDir = path.join(root, "run-mixed");
      const resultsDir = path.join(root, "results");
      fs.mkdirSync(resultsDir, { recursive: true });
      writeStatus(asyncDir, {
        runId: "run-mixed",
        mode: "parallel",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        steps: [
          { agent: "scout", status: "running", startedAt: 1000 },
          { agent: "worker", status: "running", startedAt: 1100 },
        ],
      });
      const scoutSession = path.join(root, "scout.jsonl");
      const workerSession = path.join(root, "worker.jsonl");
      fs.writeFileSync(
        path.join(resultsDir, "run-mixed.json"),
        JSON.stringify(
          {
            id: "run-mixed",
            success: false,
            state: "failed",
            results: [
              {
                agent: "scout",
                success: true,
                sessionFile: scoutSession,
                model: "fast",
                terminationReason: "completed",
              },
              {
                agent: "worker",
                success: false,
                error: "boom",
                sessionFile: workerSession,
                model: "careful",
                modelIdentity: { provider: "", model: "careful" },
                modelResolution: {
                  kind: "fallback",
                  reason: "",
                  original: { provider: "openai", model: "gpt-5" },
                  resumed: { provider: "", model: "careful" },
                },
              },
            ],
          },
          null,
          2,
        ),
        "utf-8",
      );

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => {
          throw errno("ESRCH");
        },
        now: () => 2000,
      });

      assert.equal(result.repaired, true);
      assert.equal(result.status?.state, "failed");
      // Stale repair has one rule: a dead owned runner fails every unfinished
      // step. A pre-existing result artifact is evidence, not a status source.
      assert.equal(result.status?.steps?.[0]?.status, "failed");
      assert.equal(result.status?.steps?.[0]?.exitCode, 1);
      assert.equal(result.status?.steps?.[0]?.model, undefined);
      assert.equal(result.status?.steps?.[0]?.sessionFile, undefined);
      assert.equal(result.status?.steps?.[0]?.terminationReason, "process_exit");
      assert.equal(result.status?.steps?.[1]?.status, "failed");
      assert.equal(result.status?.steps?.[1]?.exitCode, 1);
      assert.match(
        result.status?.steps?.[1]?.error ?? "",
        /exited or disappeared before writing a result/,
      );
      assert.equal(result.status?.steps?.[1]?.model, undefined);
      assert.equal(result.status?.steps?.[1]?.sessionFile, undefined);
      assert.equal(result.status?.steps?.[1]?.terminationReason, "process_exit");
      assert.equal(
        fs.readFileSync(path.join(resultsDir, "run-mixed.json"), "utf8").includes('"careful"'),
        true,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("repairs mixed result-without-telemetry outcomes per child", () => {
    const root = tempRoot("pi-stale-mixed-result-telemetry-");
    try {
      const asyncDir = path.join(root, "run-mixed-result-telemetry");
      const resultsDir = path.join(root, "results");
      const runId = "run-mixed-result-telemetry";
      fs.mkdirSync(resultsDir, { recursive: true });
      writeStatus(asyncDir, {
        runId,
        mode: "parallel",
        state: "running",
        startedAt: 1000,
        lastUpdate: 1500,
        steps: [
          { agent: "scout", status: "running", startedAt: 1000 },
          { agent: "worker", status: "running", startedAt: 1000 },
          { agent: "finished", status: "complete", startedAt: 1000, endedAt: 1400 },
        ],
        telemetry: {
          schemaVersion: 1,
          run: { id: runId, execution: "async", mode: "parallel" },
          steps: [
            { index: 0, agent: "scout", outcome: { state: "running" } },
            { index: 1, agent: "worker", outcome: { state: "running" } },
            {
              index: 2,
              agent: "finished",
              outcome: { state: "completed", terminationReason: "completed" },
            },
          ],
          outcome: { state: "running" },
          provenance: { tlhVersion: "0.41.0", piVersion: "0.85.1", loadedAt: 900 },
          controls: {
            needsAttentionAfterMs: 5000,
            failedToolAttemptsBeforeAttention: 3,
            notifyOn: ["needs_attention"],
            notifyChannels: ["event", "async"],
          },
        },
      });
      fs.writeFileSync(
        path.join(resultsDir, `${runId}.json`),
        JSON.stringify({
          id: runId,
          mode: "parallel",
          success: false,
          state: "failed",
          results: [
            { agent: "scout", success: true },
            { agent: "worker", success: false, error: "worker failed" },
            { agent: "finished", success: true },
          ],
        }),
        "utf-8",
      );

      const repaired = reconcileAsyncRun(asyncDir, { resultsDir, now: () => 2000 });

      assert.equal(repaired.repaired, true);
      assert.deepEqual(
        repaired.status?.steps?.map((step) => step.status),
        ["complete", "failed", "complete"],
      );
      assert.equal(repaired.status?.telemetry?.outcome?.state, "failed");
      assert.deepEqual(
        repaired.status?.telemetry?.steps.map((step) => step.outcome?.state),
        ["completed", "failed", "completed"],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves authoritative terminal run telemetry outcomes during stale result reconciliation", () => {
    const root = tempRoot("pi-stale-authoritative-run-outcome-");
    try {
      const cases = [
        {
          name: "completed",
          success: true,
          state: "complete",
          outcome: {
            state: "completed",
            terminationReason: "completed",
            acceptanceStatus: "accepted",
          },
        },
        {
          name: "failed",
          success: false,
          state: "failed",
          outcome: {
            state: "failed",
            terminationReason: "model_error",
            acceptanceStatus: "rejected",
          },
        },
      ] as const;

      for (const testCase of cases) {
        const runId = `run-authoritative-${testCase.name}`;
        const asyncDir = path.join(root, runId);
        const resultsDir = path.join(root, "results");
        const resultPath = path.join(resultsDir, `${runId}.json`);
        const resultTelemetry = telemetryEnvelope(runId, { ...testCase.outcome });
        writeStatus(asyncDir, {
          runId,
          mode: "single",
          state: "running",
          startedAt: 1_000,
          lastUpdate: 1_000,
          steps: [{ agent: "worker", status: "running", startedAt: 1_000 }],
          // A stale running checkpoint must not replace the terminal result outcome.
          telemetry: telemetryEnvelope(runId, { state: "running" }),
        });
        fs.mkdirSync(resultsDir, { recursive: true });
        const resultContent = `${JSON.stringify(
          {
            id: runId,
            success: testCase.success,
            state: testCase.state,
            results: [{ agent: "worker", success: testCase.success }],
            telemetry: resultTelemetry,
          },
          null,
          2,
        )}\n`;
        fs.writeFileSync(resultPath, resultContent, "utf-8");

        const repaired = reconcileAsyncRun(asyncDir, { resultsDir, now: () => 2_000 });

        assert.equal(repaired.repaired, true);
        assert.equal(repaired.status?.state, testCase.state);
        assert.deepEqual(repaired.status?.telemetry?.outcome, testCase.outcome);
        assert.deepEqual(
          JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).telemetry
            .outcome,
          testCase.outcome,
        );
        // Reconciliation must project a copy into status, never rewrite the source artifact.
        assert.equal(fs.readFileSync(resultPath, "utf-8"), resultContent);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("synthesizes a repair outcome only for malformed or nonterminal merged telemetry", () => {
    const root = tempRoot("pi-stale-outcome-fallback-");
    try {
      const cases = [
        {
          name: "malformed",
          success: true,
          state: "complete",
          telemetryOutcome: {
            state: "completed",
            terminationReason: "not-a-termination-reason",
            acceptanceStatus: "not-an-acceptance-status",
          },
          expected: { state: "completed" },
        },
        {
          name: "nonterminal",
          success: false,
          state: "failed",
          telemetryOutcome: {
            state: "running",
            terminationReason: "unknown",
            acceptanceStatus: "claimed",
          },
          expected: { state: "failed", terminationReason: "process_exit" },
        },
      ] as const;

      for (const testCase of cases) {
        const runId = `run-outcome-fallback-${testCase.name}`;
        const asyncDir = path.join(root, runId);
        const resultsDir = path.join(root, "results");
        writeStatus(asyncDir, {
          runId,
          mode: "single",
          state: "running",
          startedAt: 1_000,
          lastUpdate: 1_000,
          steps: [{ agent: "worker", status: "running", startedAt: 1_000 }],
        });
        fs.mkdirSync(resultsDir, { recursive: true });
        fs.writeFileSync(
          path.join(resultsDir, `${runId}.json`),
          JSON.stringify({
            id: runId,
            success: testCase.success,
            state: testCase.state,
            results: [{ agent: "worker", success: testCase.success }],
            telemetry: telemetryEnvelope(runId, { ...testCase.telemetryOutcome }),
          }),
          "utf-8",
        );

        const repaired = reconcileAsyncRun(asyncDir, { resultsDir, now: () => 2_000 });

        assert.equal(repaired.repaired, true);
        assert.deepEqual(repaired.status?.telemetry?.outcome, testCase.expected);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("sanitizes invalid thinking in repaired model diagnostics", () => {
    const root = tempRoot("pi-stale-thinking-boundary-");
    try {
      const asyncDir = path.join(root, "run-thinking-boundary");
      const resultsDir = path.join(root, "results");
      fs.mkdirSync(resultsDir, { recursive: true });
      writeStatus(asyncDir, {
        runId: "run-thinking-boundary",
        mode: "parallel",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        currentStep: 0,
        steps: [
          { agent: "worker", status: "running", startedAt: 1000 },
          { agent: "reviewer", status: "running", startedAt: 1000 },
        ],
      });
      fs.writeFileSync(
        path.join(resultsDir, "run-thinking-boundary.json"),
        JSON.stringify({
          id: "run-thinking-boundary",
          success: false,
          state: "failed",
          results: [
            {
              agent: "worker",
              success: false,
              modelIdentity: { provider: "openai", model: "gpt-5", thinking: "turbo" },
              modelResolution: {
                kind: "fallback",
                original: { provider: "openai", model: "gpt-5", thinking: "" },
                resumed: { provider: "anthropic", model: "claude-sonnet-4", thinking: "xhigh" },
                reason: "provider fallback",
              },
            },
            {
              agent: "reviewer",
              success: false,
              modelIdentity: { provider: "anthropic", model: "claude-sonnet-4", thinking: "max" },
              modelResolution: {
                kind: "restored",
                original: { provider: "anthropic", model: "claude-sonnet-4", thinking: "xhigh" },
                resumed: { provider: "anthropic", model: "claude-sonnet-4", thinking: "max" },
                reason: "restored selection",
              },
            },
          ],
        }),
        "utf-8",
      );

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => {
          throw errno("ESRCH");
        },
        now: () => 2000,
      });

      assert.equal(result.repaired, true);
      assert.equal(result.status?.state, "failed");
      assert.equal(result.status?.steps?.[0]?.modelIdentity, undefined);
      assert.equal(result.status?.steps?.[0]?.modelResolution, undefined);
      assert.equal(result.status?.steps?.[1]?.modelIdentity, undefined);
      assert.equal(result.status?.steps?.[1]?.modelResolution, undefined);
      // Existing result bytes are retained as historical evidence rather than
      // copied into the repaired lifecycle document.
      assert.equal(fs.existsSync(path.join(resultsDir, "run-thinking-boundary.json")), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails a dead active status without overwriting an existing result", () => {
    const root = tempRoot("pi-stale-existing-result-");
    try {
      const asyncDir = path.join(root, "run-result");
      const resultsDir = path.join(root, "results");
      fs.mkdirSync(resultsDir, { recursive: true });
      writeStatus(asyncDir, {
        runId: "run-result",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
      });
      const resultPath = path.join(resultsDir, "run-result.json");
      fs.writeFileSync(
        resultPath,
        JSON.stringify(
          { id: "run-result", success: true, state: "complete", summary: "already done" },
          null,
          2,
        ),
        "utf-8",
      );

      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => {
          throw errno("ESRCH");
        },
        now: () => 2000,
      });

      assert.equal(result.repaired, true);
      assert.equal(result.status?.state, "failed");
      assert.equal(JSON.parse(fs.readFileSync(resultPath, "utf-8")).summary, "already done");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("carries telemetry into status and result artifact when repairing a dead-PID run", () => {
    const root = tempRoot("pi-stale-dead-pid-telemetry-");
    try {
      const runId = "run-dead-pid-telemetry";
      const asyncDir = path.join(root, runId);
      const resultsDir = path.join(root, "results");
      fs.mkdirSync(resultsDir, { recursive: true });
      writeStatus(asyncDir, {
        runId,
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1_000,
        lastUpdate: 1_000,
        steps: [{ agent: "worker", status: "running", startedAt: 1_000 }],
        telemetry: telemetryEnvelope(runId, { state: "running" }),
      });

      const repaired = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => {
          throw errno("ESRCH");
        },
        now: () => 2_000,
      });

      // Status must be transitioned to failed and telemetry outcome updated.
      assert.equal(repaired.repaired, true);
      assert.equal(repaired.status?.state, "failed");
      assert.equal(
        repaired.status?.telemetry?.outcome?.state,
        "failed",
        "telemetry outcome must be 'failed' after dead-PID repair",
      );
      assert.equal(
        repaired.status?.telemetry?.outcome?.terminationReason,
        "process_exit",
        "telemetry must carry process_exit terminationReason",
      );

      // Result artifact must include the telemetry envelope.
      const resultPath = path.join(resultsDir, `${runId}.json`);
      assert.ok(fs.existsSync(resultPath), "result artifact must be written by stale repair");
      const artifact = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as {
        state: string;
        telemetry?: { outcome?: { state?: string; terminationReason?: string } };
      };
      assert.equal(artifact.state, "failed");
      assert.equal(
        artifact.telemetry?.outcome?.state,
        "failed",
        "result artifact telemetry outcome must be 'failed'",
      );
      assert.equal(
        artifact.telemetry?.outcome?.terminationReason,
        "process_exit",
        "result artifact telemetry must carry process_exit terminationReason",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("result-based repair is aborted when a terminal transition lands between observation and commit", () => {
    const root = tempRoot("pi-stale-result-concurrent-terminal-");
    try {
      const asyncDir = path.join(root, "run-concurrent-terminal");
      const resultsDir = path.join(root, "results");
      const runId = "run-concurrent-terminal";
      fs.mkdirSync(resultsDir, { recursive: true });

      // Write the initial non-terminal status (no PID, generation 0).
      writeStatus(asyncDir, {
        runId,
        mode: "single",
        state: "running",
        startedAt: 1_000,
        lastUpdate: 1_000,
        steps: [{ agent: "worker", status: "running", startedAt: 1_000 }],
      });
      fs.writeFileSync(
        path.join(resultsDir, `${runId}.json`),
        JSON.stringify({ id: runId, state: "complete", success: true }),
        "utf-8",
      );

      // Capture the stale snapshot bytes to feed as observed via statusRead.
      const staleBytes = fs.readFileSync(path.join(asyncDir, "status.json"));
      let body = staleBytes.toString("utf-8");
      const staleMetadata = fs.statSync(path.join(asyncDir, "status.json"));
      const statusRead = {
        statSync: () => staleMetadata,
        readFileSync: () => body,
        sleep: () => {},
      };

      // Simulate a concurrent writer transitioning to terminal before the reconciler commits.
      // The initial status has no lifecycle metadata so its generation is 0.
      transitionLifecycleStatus({
        asyncDir,
        expectedGeneration: 0,
        mutate: (current): typeof current => ({
          ...current,
          state: "failed" as const,
          pid: undefined,
          endedAt: 1_500,
          lastUpdate: 1_500,
          error: "completed by another writer",
        }),
      });

      // The disk now has a terminal status at generation 1; statusRead still returns gen 0.
      const result = reconcileAsyncRun(asyncDir, { resultsDir, statusRead, now: () => 2_000 });

      // Repair must be aborted

      assert.equal(
        result.repaired,
        false,
        "repair must not overwrite a concurrent terminal transition",
      );
      assert.equal(result.status?.state, "failed", "must return the concurrent terminal status");
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).error,
        "completed by another writer",
        "concurrent terminal status must be preserved intact",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("result-based repair is aborted when a PID is acquired between observation and commit", () => {
    const root = tempRoot("pi-stale-result-concurrent-pid-");
    try {
      const asyncDir = path.join(root, "run-concurrent-pid");
      const resultsDir = path.join(root, "results");
      const runId = "run-concurrent-pid";
      fs.mkdirSync(resultsDir, { recursive: true });

      // Write the initial non-terminal status (no PID).
      writeStatus(asyncDir, {
        runId,
        mode: "single",
        state: "running",
        startedAt: 1_000,
        lastUpdate: 1_000,
        steps: [{ agent: "worker", status: "running", startedAt: 1_000 }],
      });
      fs.writeFileSync(
        path.join(resultsDir, `${runId}.json`),
        JSON.stringify({ id: runId, state: "complete", success: true }),
        "utf-8",
      );

      // Feed the no-PID snapshot as stale observed.
      const staleBytes = fs.readFileSync(path.join(asyncDir, "status.json"));
      let body = staleBytes.toString("utf-8");
      const staleMetadata = fs.statSync(path.join(asyncDir, "status.json"));
      const statusRead = {
        statSync: () => staleMetadata,
        readFileSync: () => body,
        sleep: () => {},
      };

      // Simulate a continuation claim that publishes a new PID (same generation, raw write).
      const claimedPid = 99999;
      const staleObj = JSON.parse(body) as Record<string, unknown>;
      fs.writeFileSync(
        path.join(asyncDir, "status.json"),
        JSON.stringify({ ...staleObj, pid: claimedPid, lastUpdate: 1_200 }),
        "utf-8",
      );

      const result = reconcileAsyncRun(asyncDir, { resultsDir, statusRead, now: () => 2_000 });

      // Repair must be aborted.
      assert.equal(
        result.repaired,
        false,
        "repair must not overwrite a concurrent PID acquisition",
      );
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).pid,
        claimedPid,
        "the claiming runner's PID must survive",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("buildFailedRepair carries validated step cwd into repaired result items", () => {
    const root = tempRoot("pi-stale-step-cwd-");
    try {
      const asyncDir = path.join(root, "run-stepcwd");
      const resultsDir = path.join(root, "results");
      const childCwd = path.join(root, "child-workdir");
      const sessionFile = path.join(root, "session.jsonl");
      fs.writeFileSync(sessionFile, "", "utf-8");
      fs.mkdirSync(resultsDir, { recursive: true });
      writeStatus(asyncDir, {
        runId: "run-stepcwd",
        mode: "single",
        state: "running",
        pid: 12345,
        startedAt: 1000,
        lastUpdate: 1000,
        cwd: path.join(root, "run-workdir"),
        steps: [
          {
            agent: "worker",
            status: "running",
            startedAt: 1000,
            sessionFile,
            cwd: childCwd,
          },
        ],
      });

      const resultPath = path.join(resultsDir, "run-stepcwd.json");
      const result = reconcileAsyncRun(asyncDir, {
        resultsDir,
        kill: () => {
          throw errno("ESRCH");
        },
        now: () => 2000,
      });

      assert.equal(result.repaired, true);
      assert.equal(result.status?.state, "failed");

      const writtenResult = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as Record<
        string,
        unknown
      >;
      const results = writtenResult.results as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(results), "result.json must have a results array");
      assert.equal(
        results[0]?.cwd,
        childCwd,
        "repaired result item must carry the validated step cwd so result-only revival uses the child cwd",
      );

      // Verify result-only revival after stale repair picks up the step cwd.
      const reviveTarget = resolveAsyncResumeTarget(
        { id: "run-stepcwd" },
        { asyncDirRoot: path.join(root, "runs"), resultsDir },
      );
      assert.equal(reviveTarget.kind, "revive");
      assert.equal(
        reviveTarget.cwd,
        childCwd,
        "result-only revival after stale repair must use the child cwd from the repaired result item",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

it("derives the only step from a summary but leaves incomplete or contradictory results alone", (t) => {
  const root = tempRoot("pi-repair-summary-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runId = "summary",
    asyncDir = path.join(root, runId);
  const step = { agent: "worker", status: "running" };
  const base = { runId, mode: "single", state: "running", startedAt: 1, steps: [step] };
  const result = { id: runId, state: "complete", success: true };
  const repair = (status: Record<string, unknown>, artifact: Record<string, unknown>) => {
    writeStatus(asyncDir, status);
    fs.writeFileSync(path.join(root, runId + ".json"), JSON.stringify(artifact));
    return reconcileAsyncRun(asyncDir, { resultsDir: root });
  };
  const repaired = repair(base, result);
  assert.equal(repaired.status?.state, "complete");
  assert.equal(repaired.status?.steps?.[0]?.status, "complete");
  for (const invalid of [
    { runId: "other" },
    { generation: "0" },
    { success: false },
    { results: [{ success: false }] },
    { results: [{ index: 2, success: true }] },
  ])
    assert.equal(repair(base, { ...result, ...invalid }).repaired, false);
  const parallel = { ...base, mode: "parallel", steps: [step, step] };
  assert.equal(repair(parallel, { ...result, results: [{ success: true }] }).repaired, false);
  const mixed = repair(parallel, {
    ...result,
    state: "failed",
    success: false,
    results: [
      { index: 1, success: true },
      { index: 0, success: false },
    ],
  });
  assert.deepEqual(
    mixed.status?.steps?.map((row) => row.status),
    ["failed", "complete"],
  );
});
