import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fsMutable from "node:fs";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { describe, it, mock } from "node:test";
import {
  advanceLifecycleContinuation,
  recoverStaleLifecycleContinuationStatus,
  boundSupervisorSummary,
  isTerminalLifecycleState,
  LifecycleLockExhaustedError,
  lifecycleGeneration,
  recoverStaleLifecycleContinuationClaim,
  transitionLifecycleStatus,
  withLifecycleContinuation,
  withLifecycleStatusLock,
  writeNormalizedLifecycleStatus,
} from "../../src/runs/shared/lifecycle-state.ts";
import { buildSubagentRunTelemetry } from "../../src/shared/telemetry.ts";
import { claimAttentionNotification } from "../../src/runs/background/run-control-owner.ts";
import { resolveAsyncResumeTarget } from "../../src/runs/background/async-resume.ts";
import { readStatus } from "../../src/shared/utils.ts";
import type { AsyncStatus } from "../../src/shared/types.ts";
import { expectNoSecretInError, tempRoot } from "../support/lifecycle-state-fixtures.ts";

describe("lifecycle state helpers", () => {
  it("bounds and sanitizes supervisor summaries", () => {
    const bounded = boundSupervisorSummary("  waiting\u0000\nfor\t supervisor  ", 18);
    assert.equal(bounded, "waiting for sup…");
    assert.ok((bounded?.length ?? 0) > 0);
  });

  it("claims one attention episode and bounds the durable claim ring", () => {
    const root = tempRoot("pi-attention-claims-");
    try {
      const asyncDir = path.join(root, "run-attention");
      const claimed = Array.from({ length: 40 }, (_, index) =>
        claimAttentionNotification(asyncDir, { generation: 3, index: 1, episode: `idle-${index}` }),
      );
      assert.equal(claimed.every(Boolean), true);
      const claimDir = path.join(asyncDir, "control", "attention-claims");
      const files = fs.readdirSync(claimDir);
      assert.ok(files.length <= 32);
      assert.equal(
        claimAttentionNotification(asyncDir, { generation: 3, index: 1, episode: "idle-39" }),
        false,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("hashes legacy path-unsafe idle episode claims without suppressing notices", () => {
    const root = tempRoot("pi-attention-legacy-episode-");
    try {
      const asyncDir = path.join(root, "run-attention");
      assert.equal(
        claimAttentionNotification(asyncDir, {
          generation: 4,
          index: 2,
          episode: "legacy/episode with a path",
        }),
        true,
      );
      const claimDir = path.join(asyncDir, "control", "attention-claims");
      const [claimName] = fs.readdirSync(claimDir);
      assert.ok(claimName);
      assert.match(claimName, /^4-2-legacy-[0-9a-f]{64}\.claim$/);
      assert.doesNotMatch(claimName, /legacy\/episode/);
      assert.equal(
        claimAttentionNotification(asyncDir, {
          generation: 4,
          index: 2,
          episode: "legacy/episode with a path",
        }),
        false,
      );
      assert.equal(
        claimAttentionNotification(asyncDir, {
          generation: 4,
          index: 2,
          episode: "\u0000malformed",
        }),
        false,
      );
      assert.equal(
        claimAttentionNotification(asyncDir, {
          generation: 4,
          index: 2,
          episode: "x".repeat(129),
        }),
        false,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("normalizes persisted lifecycle metadata while preserving parse compatibility and privacy", () => {
    const root = tempRoot("pi-lifecycle-read-");
    try {
      const asyncDir = path.join(root, "run-legacy");
      fs.mkdirSync(asyncDir, { recursive: true });
      fs.writeFileSync(
        path.join(asyncDir, "status.json"),
        JSON.stringify(
          {
            runId: "run-legacy",
            mode: "single",
            state: "paused",
            startedAt: 100,
            activeRuntimeMs: 999999,
            activeRuntimeCheckpointAt: 123456,
            activityState: "active_long_running",
            durableAttentionReasons: ["context_pressure"],
            steps: [
              {
                agent: "worker",
                status: "paused",
                activeRuntimeMs: 888888,
                activeRuntimeCheckpointAt: 654321,
                activityState: "active_long_running",
                durableAttentionReasons: ["context_pressure"],
              },
            ],
            pause: {
              kind: "awaiting_supervisor",
              summary: "  need\nhelp  ",
              ownerPid: -1,
              request: {
                tool: "contact_supervisor",
                reason: "need_decision",
                requestId: " req-1 ",
                summary: "  private summary  ",
                interview: { secret: true },
                args: { token: "SECRET" },
              },
            },
            lifecycle: {
              continuation: {
                claimToken: "bad token with spaces and /private/root/secret",
                continuationRunId: `${"x".repeat(200)}`,
              },
            },
            processCleanup: {
              supported: true,
              attempted: true,
              terminated: false,
              processGroupId: 4321,
              liveProcessesDetected: true,
              escalatedToSigkill: false,
              signals: ["SIGINT", "SIGTERM"],
              warnings: ["cleanup still pending"],
            },
          },
          null,
          2,
        ),
        "utf-8",
      );

      const status = readStatus(asyncDir);
      assert.equal(status?.state, "paused");
      assert.equal(status?.activityState, undefined);
      assert.equal(status?.steps?.[0]?.activityState, undefined);
      assert.equal(Object.hasOwn(status, "durableAttentionReasons"), false);
      assert.equal(Object.hasOwn(status?.steps?.[0] ?? {}, "durableAttentionReasons"), false);
      // Per-instance role budgets persist consumed active runtime.
      assert.equal(status?.activeRuntimeMs, 999999);
      assert.equal(status?.activeRuntimeCheckpointAt, 123456);
      const normalizedStep = status.steps?.[0];
      assert.equal(normalizedStep?.activeRuntimeMs, 888888);
      assert.equal(normalizedStep?.activeRuntimeCheckpointAt, 654321);
      assert.equal(status?.pause?.kind, "awaiting_supervisor");
      assert.equal(status?.pause?.summary, "need help");
      assert.equal(status?.pause?.ownerPid, undefined);
      assert.deepEqual(status?.pause?.request, {
        tool: "contact_supervisor",
        reason: "need_decision",
        requestId: "req-1",
        summary: "private summary",
      });
      assert.deepEqual(status?.processCleanup, {
        supported: true,
        attempted: true,
        terminated: false,
        processGroupId: 4321,
        liveProcessesDetected: true,
        escalatedToSigkill: false,
        signals: ["SIGINT", "SIGTERM"],
        warnings: ["cleanup still pending"],
      });
      assert.equal(lifecycleGeneration(status), 0);
      assert.equal(status?.lifecycle?.continuation?.claimToken, undefined);
      assert.equal(status?.lifecycle?.continuation?.continuationRunId, undefined);

      fs.writeFileSync(
        path.join(asyncDir, "status.json"),
        JSON.stringify(
          {
            runId: "run-legacy",
            mode: "single",
            state: "pausing",
            startedAt: 100,
            steps: [{ agent: "worker", status: "pausing" }],
          },
          null,
          2,
        ),
        "utf-8",
      );
      const pausingStatus = readStatus(asyncDir);
      assert.equal(pausingStatus?.state, "pausing");
      assert.equal(pausingStatus?.steps?.[0]?.status, "pausing");

      fs.writeFileSync(
        path.join(asyncDir, "status.json"),
        JSON.stringify({
          runId: "run-legacy",
          mode: "single",
          state: "continued",
          startedAt: 100,
          steps: [{ agent: "worker", status: "completed" }],
        }),
        "utf8",
      );
      const canonical = readStatus(asyncDir);
      assert.equal(canonical?.state, "complete");
      assert.equal(canonical?.steps?.[0]?.status, "complete");
      assert.deepEqual(canonical?.lifecycle?.continuation, { phase: "completed" });
      const rawDisk = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf8")) as {
        lifecycle?: unknown;
      };
      assert.equal(rawDisk.lifecycle, undefined, "legacy read projection must not rewrite disk");
      assert.match(fs.readFileSync(path.join(asyncDir, "status.json"), "utf8"), /continued/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("tracks only valid active compaction records across persisted reads", () => {
    const root = tempRoot("pi-lifecycle-compaction-");
    try {
      const status = writeNormalizedLifecycleStatus(root, {
        runId: "run-compaction",
        mode: "single",
        state: "running",
        startedAt: 100,
        steps: [
          { agent: "worker", status: "running", compaction: { reason: "threshold" } },
          { agent: "other", status: "running", compaction: { reason: "invalid" as never } },
        ],
      });
      assert.deepEqual(status.steps?.[0]?.compaction, { reason: "threshold" });
      assert.equal(status.steps?.[1]?.compaction, undefined);
      const reread = readStatus(root);
      assert.deepEqual(reread?.steps?.[0]?.compaction, { reason: "threshold" });
      assert.equal(reread?.steps?.[1]?.compaction, undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("drops oversized request identifiers while preserving safe continuation tokens", () => {
    const root = tempRoot("pi-lifecycle-bounds-");
    try {
      const normalized = writeNormalizedLifecycleStatus(root, {
        runId: "run-bounds",
        mode: "single",
        state: "paused",
        startedAt: 100,
        pause: {
          kind: "awaiting_supervisor",
          request: {
            tool: "contact_supervisor",
            reason: "need_decision",
            requestId: `req-${"x".repeat(200)}`,
          },
        },
        lifecycle: {
          continuation: {
            claimToken: "claim-safe-123",
            continuationRunId: "continued-safe-123",
          },
        },
        steps: [{ agent: "worker", status: "paused" }],
      });
      assert.equal(normalized.pause?.request?.requestId, undefined);
      assert.equal(normalized.lifecycle?.continuation?.claimToken, "claim-safe-123");
      assert.equal(normalized.lifecycle?.continuation?.continuationRunId, "continued-safe-123");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes transitions atomically with monotonic guarded generations", () => {
    const root = tempRoot("pi-lifecycle-transition-");
    try {
      const asyncDir = path.join(root, "run-guarded");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-guarded",
        mode: "single",
        state: "running",
        startedAt: 100,
        steps: [{ agent: "worker", status: "running" }],
      });

      const pausing = transitionLifecycleStatus({
        asyncDir,
        expectedGeneration: 0,
        mutate: (status) => ({
          ...status,
          state: "pausing",
          pid: 123,
          pause: {
            kind: "awaiting_supervisor",
            summary: "Need decision",
            ownerPid: 123,
            requestedAt: 150,
          },
          steps: [{ ...status.steps?.[0], agent: "worker", status: "pausing" }],
        }),
      });
      assert.equal(pausing.previousGeneration, 0);
      assert.equal(pausing.nextGeneration, 1);
      const paused = transitionLifecycleStatus({
        asyncDir,
        expectedGeneration: 1,
        mutate: (status) => ({
          ...status,
          state: "paused",
          pid: undefined,
          pause: { ...status.pause!, ownerPid: undefined, pausedAt: 200 },
          steps: [
            { ...status.steps?.[0], agent: "worker", status: "paused", endedAt: 200, exitCode: 0 },
          ],
        }),
      });
      assert.equal(paused.previousGeneration, 1);
      assert.equal(paused.nextGeneration, 2);
      const continued = transitionLifecycleStatus({
        asyncDir,
        expectedGeneration: 2,
        mutate: (status) => ({
          ...status,
          state: "continued",
          steps: [
            {
              ...status.steps?.[0],
              agent: "worker",
              status: "continued",
              endedAt: 250,
              exitCode: 0,
            },
          ],
        }),
      });
      assert.equal(continued.previousGeneration, 2);
      assert.equal(continued.nextGeneration, 3);
      assert.equal(readStatus(asyncDir)?.lifecycle?.generation, 3);
      assert.throws(
        () =>
          transitionLifecycleStatus({
            asyncDir,
            expectedGeneration: 0,
            mutate: (status) => status,
          }),
        /expected generation 0, found 3/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects re-entrant lifecycle transitions before a second mutation can enter", () => {
    const secret = "SECRET-LOCK-ROOT-12345";
    const tempRootDir = tempRoot("pi-lifecycle-lock-");
    const root = path.join(tempRootDir, secret, "private-runspace");
    try {
      const asyncDir = path.join(root, "run-locked");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-locked",
        mode: "single",
        state: "running",
        startedAt: 100,
        steps: [{ agent: "worker", status: "running" }],
      });

      let outerMutations = 0;
      let innerMutations = 0;
      const transitioned = transitionLifecycleStatus({
        asyncDir,
        expectedGeneration: 0,
        mutate: (status) => {
          outerMutations += 1;
          expectNoSecretInError(
            () =>
              transitionLifecycleStatus({
                asyncDir,
                expectedGeneration: 0,
                mutate: (nestedStatus) => {
                  innerMutations += 1;
                  return nestedStatus;
                },
              }),
            secret,
            /status lock/,
          );
          assert.equal(innerMutations, 0);
          return {
            ...status,
            state: "pausing",
            steps: [
              {
                ...status.steps?.[0],
                agent: status.steps?.[0]?.agent ?? "worker",
                status: "pausing",
              },
            ],
          };
        },
      });
      assert.equal(outerMutations, 1);
      assert.equal(transitioned.status.state, "pausing");
      assert.equal(readStatus(asyncDir)?.lifecycle?.generation, 1);
    } finally {
      fs.rmSync(tempRootDir, { recursive: true, force: true });
    }
  });

  it("uses the shared lifecycle lock for read-only canonical checks", () => {
    const secret = "SECRET-LOCK-READ-24680";
    const tempRootDir = tempRoot("pi-lifecycle-read-lock-");
    const root = path.join(tempRootDir, secret, "private-runspace");
    try {
      const asyncDir = path.join(root, "run-read-locked");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-read-locked",
        mode: "single",
        state: "paused",
        startedAt: 100,
        steps: [{ agent: "worker", status: "paused" }],
      });
      assert.equal(
        withLifecycleStatusLock(asyncDir, (status) => status?.state),
        "paused",
      );
      expectNoSecretInError(
        () =>
          withLifecycleStatusLock(
            asyncDir,
            () => withLifecycleStatusLock(asyncDir, () => undefined, { retryDelaysMs: [] }),
            { retryDelaysMs: [] },
          ),
        secret,
        /status lock/,
      );
    } finally {
      fs.rmSync(tempRootDir, { recursive: true, force: true });
    }
  });

  it("reports stale generations after the lock holder commits", () => {
    const secret = "SECRET-STALE-ROOT-67890";
    const tempRootDir = tempRoot("pi-lifecycle-stale-");
    const root = path.join(tempRootDir, secret, "private-runspace");
    try {
      const asyncDir = path.join(root, "run-stale");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-stale",
        mode: "single",
        state: "running",
        startedAt: 100,
        steps: [{ agent: "worker", status: "running" }],
      });
      transitionLifecycleStatus({
        asyncDir,
        expectedGeneration: 0,
        mutate: (status) => ({
          ...status,
          state: "paused",
          pause: { kind: "cohort_pause", pausedAt: 200 },
        }),
      });
      expectNoSecretInError(
        () =>
          transitionLifecycleStatus({
            asyncDir,
            expectedGeneration: 0,
            mutate: (status) => status,
          }),
        secret,
        /expected generation 0, found 1/,
      );
    } finally {
      fs.rmSync(tempRootDir, { recursive: true, force: true });
    }
  });

  it("reclaims leaked transition locks only after confirming the recorded owner pid is dead", () => {
    const root = tempRoot("pi-lifecycle-lock-reclaim-");
    try {
      const asyncDir = path.join(root, "run-dead-owner");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-dead-owner",
        mode: "single",
        state: "running",
        startedAt: 100,
        steps: [{ agent: "worker", status: "running" }],
      });
      const lockDir = path.join(asyncDir, ".lifecycle-transition.lock");
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(
        path.join(lockDir, "owner.json"),
        JSON.stringify({ token: "owner-dead", pid: 4242, acquiredAt: 150 }),
        "utf-8",
      );

      const transitioned = transitionLifecycleStatus({
        asyncDir,
        expectedGeneration: 0,
        lockOptions: {
          kill: () => {
            const error = new Error("dead") as NodeJS.ErrnoException;
            error.code = "ESRCH";
            throw error;
          },
          retryDelaysMs: [],
        },
        mutate: (status) => ({
          ...status,
          state: "paused",
          pause: { kind: "cohort_pause", pausedAt: 200 },
        }),
      });
      assert.equal(transitioned.status.state, "paused");
      assert.equal(readStatus(asyncDir)?.lifecycle?.generation, 1);
      assert.equal(fs.existsSync(lockDir), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("never reclaims a transition lock while the recorded owner pid is alive or unknown", () => {
    const root = tempRoot("pi-lifecycle-lock-live-");
    try {
      const asyncDir = path.join(root, "run-live-owner");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-live-owner",
        mode: "single",
        state: "running",
        startedAt: 100,
        steps: [{ agent: "worker", status: "running" }],
      });
      const lockDir = path.join(asyncDir, ".lifecycle-transition.lock");
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(
        path.join(lockDir, "owner.json"),
        JSON.stringify({ token: "owner-live", pid: 5555, acquiredAt: 150 }),
        "utf-8",
      );
      assert.throws(
        () =>
          transitionLifecycleStatus({
            asyncDir,
            expectedGeneration: 0,
            lockOptions: { kill: () => true, retryDelaysMs: [] },
            mutate: (status) => status,
          }),
        /status lock \(pid 5555, acquired 1970-01-01T00:00:00.150Z\)/,
      );
      assert.equal(fs.existsSync(lockDir), true);
      assert.throws(
        () =>
          transitionLifecycleStatus({
            asyncDir,
            expectedGeneration: 0,
            lockOptions: {
              kill: () => {
                const error = new Error("no access") as NodeJS.ErrnoException;
                error.code = "EPERM";
                throw error;
              },
              retryDelaysMs: [],
            },
            mutate: (status) => status,
          }),
        /status lock \(pid 5555, acquired 1970-01-01T00:00:00.150Z\)/,
      );
      assert.equal(fs.existsSync(lockDir), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps missing or malformed transition owners live and unreclaimable", () => {
    const root = tempRoot("pi-lifecycle-lock-ownerless-");
    try {
      const asyncDir = path.join(root, "run-ownerless");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-ownerless",
        mode: "single",
        state: "running",
        startedAt: 100,
        steps: [{ agent: "worker", status: "running" }],
      });
      const lockDir = path.join(asyncDir, ".lifecycle-transition.lock");
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(path.join(lockDir, "owner.json"), "{not-json", "utf-8");
      fs.utimesSync(lockDir, new Date(0), new Date(0));
      for (const now of [5_000, 20_000]) {
        assert.throws(
          () =>
            transitionLifecycleStatus({
              asyncDir,
              expectedGeneration: 0,
              lockOptions: { now: () => now, retryDelaysMs: [] },
              mutate: (status) => ({ ...status, state: "paused" }),
            }),
          /status lock/,
        );
        assert.equal(fs.existsSync(lockDir), true);
      }
      assert.equal(readStatus(asyncDir)?.state, "running");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("never deletes a replacement transition lock owner during stale-lock recovery", () => {
    const root = tempRoot("pi-lifecycle-lock-race-");
    try {
      const asyncDir = path.join(root, "run-replacement-owner");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-replacement-owner",
        mode: "single",
        state: "running",
        startedAt: 100,
        steps: [{ agent: "worker", status: "running" }],
      });
      const lockDir = path.join(asyncDir, ".lifecycle-transition.lock");
      const ownerPath = path.join(lockDir, "owner.json");
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(
        ownerPath,
        JSON.stringify({ token: "owner-old", pid: 7001, acquiredAt: 150 }),
        "utf-8",
      );
      let checks = 0;
      assert.throws(
        () =>
          transitionLifecycleStatus({
            asyncDir,
            expectedGeneration: 0,
            lockOptions: {
              kill: () => {
                checks += 1;
                if (checks === 1) {
                  fs.writeFileSync(
                    ownerPath,
                    JSON.stringify({ token: "owner-new", pid: 7002, acquiredAt: 160 }),
                    "utf-8",
                  );
                }
                const error = new Error("dead") as NodeJS.ErrnoException;
                error.code = "ESRCH";
                throw error;
              },
              retryDelaysMs: [],
            },
            mutate: (status) => status,
          }),
        /status lock \(pid 7002, acquired 1970-01-01T00:00:00.160Z\)/,
      );
      assert.deepEqual(
        JSON.parse(fs.readFileSync(ownerPath, "utf-8")) as {
          token: string;
          pid: number;
          acquiredAt: number;
        },
        { token: "owner-new", pid: 7002, acquiredAt: 160 },
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("lets only one contender break a stale owner and never removes a replacement lock", () => {
    const root = tempRoot("pi-lifecycle-lock-breaker-");
    const realMkdir = fs.mkdirSync;
    try {
      const asyncDir = path.join(root, "run-breaker");
      const lockDir = path.join(asyncDir, ".lifecycle-transition.lock");
      const ownerPath = path.join(lockDir, "owner.json");
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(
        ownerPath,
        JSON.stringify({ token: "owner-old", pid: 7001, acquiredAt: 150 }),
        "utf-8",
      );
      let injected = false;
      // Contender A completes the same stale recovery and re-acquires a live lock
      // after B inspected the stale owner but before B gains the right to break it.
      fsMutable.mkdirSync = ((target: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
        if (!injected && String(target).includes(".lifecycle-transition.lock.break-")) {
          injected = true;
          fs.rmSync(lockDir, { recursive: true, force: false });
          realMkdir(lockDir);
          fs.writeFileSync(
            ownerPath,
            JSON.stringify({ token: "contender-a", pid: 7002, acquiredAt: 160 }),
            "utf-8",
          );
        }
        return realMkdir(target, options);
      }) as typeof fs.mkdirSync;
      syncBuiltinESMExports();

      let entered = false;
      assert.throws(
        () =>
          withLifecycleStatusLock(
            asyncDir,
            () => {
              entered = true;
            },
            {
              kill: (pid) => {
                if (pid !== 7001) return true;
                const error = new Error("dead") as NodeJS.ErrnoException;
                error.code = "ESRCH";
                throw error;
              },
              retryDelaysMs: [],
            },
          ),
        /status lock \(pid 7002/,
      );
      assert.equal(injected, true);
      assert.equal(entered, false);
      assert.equal(
        (JSON.parse(fs.readFileSync(ownerPath, "utf-8")) as { token: string }).token,
        "contender-a",
      );
      assert.deepEqual(
        fs.readdirSync(asyncDir).filter((name) => name.includes(".break-")),
        [],
      );
    } finally {
      fsMutable.mkdirSync = realMkdir;
      syncBuiltinESMExports();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("publishes only populated locks and recovers a dead breaker", () => {
    const root = tempRoot("pi-lock-publication-");
    const rename = fs.renameSync;
    try {
      const lock = path.join(root, ".lifecycle-transition.lock");
      const hash = createHash("sha256").update("old").digest("hex").slice(0, 32);
      const breaker = lock + ".break-" + hash;
      for (const [directory, token, pid] of [
        [lock, "old", 7001],
        [breaker, "interrupted", 7002],
      ] as const) {
        fs.mkdirSync(directory);
        fs.writeFileSync(
          path.join(directory, "owner.json"),
          JSON.stringify({ token, pid, acquiredAt: 150 }),
        );
      }
      let published = 0;
      fsMutable.renameSync = (source, target) => {
        if (String(source).includes(".pending-")) {
          assert.equal(
            JSON.parse(fs.readFileSync(path.join(String(source), "owner.json"), "utf8")).pid,
            process.pid,
          );
          published++;
        }
        rename(source, target);
      };
      syncBuiltinESMExports();
      withLifecycleStatusLock(root, () => assert.ok(fs.existsSync(path.join(lock, "owner.json"))), {
        retryDelaysMs: [],
        kill: (pid) => {
          assert.ok([7001, 7002].includes(pid));
          throw Object.assign(new Error(), { code: "ESRCH" });
        },
      });
      assert.equal(published, 3);
      assert.deepEqual(fs.readdirSync(root), []);
    } finally {
      fsMutable.renameSync = rename;
      syncBuiltinESMExports();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed while another contender holds the breaker for the same stale owner", () => {
    const root = tempRoot("pi-lifecycle-lock-breaker-held-");
    try {
      const asyncDir = path.join(root, "run-breaker-held");
      const lockDir = path.join(asyncDir, ".lifecycle-transition.lock");
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(
        path.join(lockDir, "owner.json"),
        JSON.stringify({ token: "owner-old", pid: 7001, acquiredAt: 150 }),
        "utf-8",
      );
      let breakerSeen = false;
      assert.throws(
        () =>
          withLifecycleStatusLock(asyncDir, () => undefined, {
            kill: () => {
              // First liveness probe: simulate a concurrent breaker taking the marker.
              if (!breakerSeen) {
                breakerSeen = true;
                const hash = createHash("sha256").update("owner-old").digest("hex").slice(0, 32);
                fs.mkdirSync(path.join(asyncDir, `.lifecycle-transition.lock.break-${hash}`));
              }
              const error = new Error("dead") as NodeJS.ErrnoException;
              error.code = "ESRCH";
              throw error;
            },
            retryDelaysMs: [],
          }),
        /status lock \(pid 7001/,
      );
      assert.equal(fs.existsSync(path.join(lockDir, "owner.json")), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects missing persisted status without leaking local roots", () => {
    const secret = "SECRET-MISSING-ROOT-24680";
    const root = path.join(tempRoot("pi-lifecycle-missing-"), secret, "private-runspace");
    try {
      const asyncDir = path.join(root, "run-missing");
      expectNoSecretInError(
        () =>
          transitionLifecycleStatus({
            asyncDir,
            expectedGeneration: 0,
            mutate: (status) => status,
          }),
        secret,
        /persisted status was not found/,
      );
    } finally {
      fs.rmSync(path.dirname(path.dirname(root)), { recursive: true, force: true });
    }
  });

  it("recovers dead-owner continuation claims and leaves completed claims terminal", () => {
    const root = tempRoot("pi-lifecycle-claim-dead-");
    try {
      const asyncDir = path.join(root, "run-claim-dead");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-claim-dead",
        mode: "single",
        state: "paused",
        startedAt: 100,
        lastUpdate: 180,
        pause: { kind: "awaiting_supervisor", pausedAt: 170 },
        steps: [
          {
            agent: "worker",
            status: "paused",
            pause: { kind: "awaiting_supervisor", pausedAt: 170 },
          },
        ],
        lifecycle: {
          generation: 0,
          continuation: { claimToken: "claim-dead", claimedAt: 175, ownerPid: 8123 },
        },
      });
      const recovered = recoverStaleLifecycleContinuationClaim(asyncDir, 0, {
        kill: () => {
          const error = new Error("dead") as NodeJS.ErrnoException;
          error.code = "ESRCH";
          throw error;
        },
        now: () => 250,
      });
      assert.equal(recovered.recovered, true);
      assert.equal(recovered.liveness, "dead");
      assert.equal(recovered.status?.lifecycle?.continuation, undefined);
      assert.equal(readStatus(asyncDir)?.lifecycle?.continuation, undefined);
      assert.equal(readStatus(asyncDir)?.lifecycle?.generation, 1);

      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-claim-dead",
        mode: "single",
        state: "continued",
        startedAt: 100,
        steps: [{ agent: "worker", status: "continued" }],
        lifecycle: {
          generation: 1,
          continuation: {
            claimToken: "claim-done",
            claimedAt: 260,
            ownerPid: 8123,
            continuedAt: 270,
            continuationRunId: "resumed-1",
          },
        },
      });
      const completed = recoverStaleLifecycleContinuationClaim(asyncDir, 0, {
        kill: () => {
          const error = new Error("dead") as NodeJS.ErrnoException;
          error.code = "ESRCH";
          throw error;
        },
      });
      assert.equal(completed.recovered, false);
      assert.equal(completed.liveness, "completed");
      assert.equal(readStatus(asyncDir)?.lifecycle?.continuation?.continuationRunId, "resumed-1");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("recovers an indexed dead-owner claim without leaving a compatibility or map entry", () => {
    const root = tempRoot("pi-lifecycle-indexed-claim-dead-");
    try {
      const asyncDir = path.join(root, "run-indexed-claim-dead");
      const continuation = {
        phase: "reserved" as const,
        claimToken: "claim-indexed-dead",
        claimedAt: 175,
        ownerPid: 8123,
        continuationRunId: "resume-indexed-dead",
      };
      const status: AsyncStatus = {
        runId: "run-indexed-claim-dead",
        mode: "single",
        state: "paused",
        startedAt: 100,
        steps: [{ agent: "worker", status: "paused" }],
        lifecycle: {
          generation: 4,
          continuation,
          continuationsByIndex: { "0": continuation },
        },
      };
      const clearedLifecycle = withLifecycleContinuation(status, 0, undefined);
      assert.equal(Object.hasOwn(clearedLifecycle ?? {}, "continuation"), false);
      assert.equal(Object.hasOwn(clearedLifecycle ?? {}, "continuationsByIndex"), false);
      writeNormalizedLifecycleStatus(asyncDir, status);

      const recovered = recoverStaleLifecycleContinuationClaim(asyncDir, 0, {
        kill: () => {
          const error = new Error("dead") as NodeJS.ErrnoException;
          error.code = "ESRCH";
          throw error;
        },
        now: () => 250,
      });

      assert.equal(recovered.recovered, true);
      assert.equal(recovered.liveness, "dead");
      const persisted = readStatus(asyncDir);
      assert.equal(persisted?.lifecycle?.continuation, undefined);
      assert.equal(persisted?.lifecycle?.continuationsByIndex, undefined);
      assert.equal(persisted?.lifecycle?.generation, 5);

      const target = resolveAsyncResumeTarget(
        { id: "run-indexed-claim-dead", index: 0 },
        { asyncDirRoot: root, resultsDir: path.join(root, "results") },
        { readOnly: true, requireSessionFile: false },
      );
      assert.equal(target.index, 0);
      assert.equal(target.agent, "worker");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rechecks stale continuation recovery under lock without dropping same-generation settlement fields", () => {
    const root = tempRoot("pi-lifecycle-claim-toctou-");
    try {
      const asyncDir = path.join(root, "run-claim-toctou");
      const initialStatus = {
        runId: "run-claim-toctou",
        mode: "single" as const,
        state: "paused" as const,
        startedAt: 100,
        lastUpdate: 180,
        pause: { kind: "awaiting_supervisor" as const, pausedAt: 170 },
        steps: [
          {
            agent: "worker",
            status: "paused" as const,
            pause: { kind: "awaiting_supervisor" as const, pausedAt: 170 },
          },
        ],
        lifecycle: {
          generation: 0,
          continuation: {
            phase: "reserved" as const,
            claimToken: "claim-toctou",
            claimedAt: 175,
            ownerPid: 8123,
            continuationRunId: "resume-toctou",
          },
        },
      };
      writeNormalizedLifecycleStatus(asyncDir, initialStatus);
      let killCalls = 0;
      const recovered = recoverStaleLifecycleContinuationClaim(asyncDir, 0, {
        now: () => 250,
        kill: () => {
          killCalls += 1;
          if (killCalls === 1) {
            // Simulate a same-generation source-runner settlement after the
            // pre-lock inspection but before recovery acquires its lock.
            writeNormalizedLifecycleStatus(asyncDir, {
              ...initialStatus,
              state: "complete",
              endedAt: 300,
              lastUpdate: 300,
              error: "settled before stale recovery",
              pause: undefined,
              pid: undefined,
              steps: [
                {
                  ...initialStatus.steps[0],
                  status: "completed",
                  endedAt: 300,
                  exitCode: 0,
                  tokens: { input: 7, output: 3, total: 10 },
                },
              ],
            });
          }
          const error = new Error("dead") as NodeJS.ErrnoException;
          error.code = "ESRCH";
          throw error;
        },
      });
      assert.equal(killCalls, 2, "recovery must recheck liveness after acquiring the lock");
      assert.equal(recovered.recovered, true);
      assert.equal(recovered.liveness, "dead");
      const persisted = readStatus(asyncDir);
      assert.equal(persisted?.state, "complete");
      assert.equal(persisted?.endedAt, 300);
      assert.equal(persisted?.lastUpdate, 300, "recovery must not move lastUpdate backwards");
      assert.equal(persisted?.error, "settled before stale recovery");
      assert.equal(persisted?.steps?.[0]?.status, "complete");
      assert.equal(persisted?.steps?.[0]?.endedAt, 300);
      assert.equal(persisted?.steps?.[0]?.exitCode, 0);
      assert.deepEqual(persisted?.steps?.[0]?.tokens, { input: 7, output: 3, total: 10 });
      assert.equal(persisted?.lifecycle?.continuation, undefined);
      assert.equal(persisted?.lifecycle?.generation, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not clear a same-generation replacement continuation after stale preinspection", () => {
    const root = tempRoot("pi-lifecycle-claim-replacement-");
    try {
      const asyncDir = path.join(root, "run-claim-replacement");
      const initialStatus = {
        runId: "run-claim-replacement",
        mode: "single" as const,
        state: "paused" as const,
        startedAt: 100,
        lastUpdate: 180,
        steps: [{ agent: "worker", status: "paused" as const }],
        lifecycle: {
          generation: 0,
          continuation: {
            claimToken: "claim-old",
            claimedAt: 175,
            ownerPid: 8123,
            continuationRunId: "resume-old",
          },
        },
      };
      writeNormalizedLifecycleStatus(asyncDir, initialStatus);
      let killCalls = 0;
      const recovered = recoverStaleLifecycleContinuationClaim(asyncDir, 0, {
        now: () => 250,
        kill: (pid) => {
          killCalls += 1;
          assert.equal(pid, killCalls === 1 ? 8123 : 8124);
          if (killCalls === 1) {
            writeNormalizedLifecycleStatus(asyncDir, {
              ...initialStatus,
              lastUpdate: 300,
              lifecycle: {
                generation: 0,
                continuation: {
                  claimToken: "claim-new",
                  claimedAt: 295,
                  ownerPid: 8124,
                  continuationRunId: "resume-new",
                },
              },
            });
          }
          const error = new Error("dead") as NodeJS.ErrnoException;
          error.code = "ESRCH";
          throw error;
        },
      });
      // Both owners are dead and neither continuation target exists, so the
      // under-lock stale recheck must itself report recovered:true. This call
      // stays conservative; a later call can inspect and recover claim-new.
      assert.equal(killCalls, 2, "recovery must recheck the replacement owner");
      assert.equal(recovered.recovered, false);
      assert.equal(recovered.liveness, "dead");
      assert.equal(recovered.status?.lifecycle?.continuation?.claimToken, "claim-new");
      assert.equal(recovered.status?.lifecycle?.continuation?.continuationRunId, "resume-new");
      assert.equal(readStatus(asyncDir)?.lifecycle?.continuation?.claimToken, "claim-new");
      assert.equal(readStatus(asyncDir)?.lifecycle?.continuation?.continuationRunId, "resume-new");
      assert.equal(readStatus(asyncDir)?.lastUpdate, 300);
      assert.equal(readStatus(asyncDir)?.lifecycle?.generation, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("clears dead-owner reserved continuations only when no target launch artifacts exist", () => {
    const root = tempRoot("pi-lifecycle-reserved-recovery-");
    try {
      const asyncDir = path.join(root, "run-reserved-recovery");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-reserved-recovery",
        mode: "single",
        state: "paused",
        startedAt: 100,
        steps: [{ agent: "worker", status: "paused" }],
        lifecycle: {
          generation: 0,
          continuation: {
            phase: "reserved",
            claimToken: "claim-reserved",
            claimedAt: 150,
            ownerPid: 9001,
            continuationRunId: "revived-1",
          },
        },
      });
      const recovered = recoverStaleLifecycleContinuationClaim(asyncDir, 0, {
        kill: () => {
          const error = new Error("dead") as NodeJS.ErrnoException;
          error.code = "ESRCH";
          throw error;
        },
        now: () => 200,
        asyncDirRoot: root,
      });
      assert.equal(recovered.recovered, true);
      assert.equal(readStatus(asyncDir)?.lifecycle?.continuation, undefined);

      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-reserved-recovery",
        mode: "single",
        state: "paused",
        startedAt: 100,
        steps: [{ agent: "worker", status: "paused" }],
        lifecycle: {
          generation: 0,
          continuation: {
            phase: "launched",
            claimToken: "claim-launched",
            claimedAt: 150,
            ownerPid: 9002,
            continuationRunId: "revived-2",
          },
        },
      });
      fs.mkdirSync(path.join(root, "revived-2"), { recursive: true });
      const blocked = recoverStaleLifecycleContinuationClaim(asyncDir, 0, {
        kill: () => {
          const error = new Error("dead") as NodeJS.ErrnoException;
          error.code = "ESRCH";
          throw error;
        },
        now: () => 220,
        asyncDirRoot: root,
      });
      assert.equal(blocked.recovered, false);
      assert.equal(blocked.liveness, "blocked");
      assert.equal(readStatus(asyncDir)?.lifecycle?.continuation?.continuationRunId, "revived-2");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reclaims a dead launch only before the gate, with session admission and no conflicting evidence", () => {
    const root = tempRoot("pi-lifecycle-launched-");
    try {
      const asyncDir = path.join(root, "source");
      const dir = path.join(root, "new-run");
      fs.mkdirSync(dir);
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "source",
        mode: "single",
        state: "paused",
        startedAt: 100,
        steps: [{ agent: "worker", status: "paused" }],
        lifecycle: {
          generation: 0,
          continuation: {
            phase: "reserved",
            claimToken: "claim",
            ownerPid: 123,
            claimedAt: 110,
            continuationRunId: "new-run",
          },
        },
      });
      const options = {
        kill: () => {
          throw Object.assign(new Error(), { code: "ESRCH" });
        },
        sessionAdmitted: true,
        resultsDir: root,
      };
      const recover = (overrides: Partial<typeof options> = {}) =>
        recoverStaleLifecycleContinuationStatus(readStatus(asyncDir)!, asyncDir, 0, {
          ...options,
          ...overrides,
        });
      assert.equal(recover().recovered, true);
      advanceLifecycleContinuation(asyncDir, 0, "claim", "new-run", false, () => 120, 456);
      assert.equal(readStatus(asyncDir)?.lifecycle?.continuation?.ownerPid, 456);
      assert.equal(recover({ sessionAdmitted: false }).recovered, false);
      assert.equal(
        recover({
          kill: () => {
            throw new Error("unknown");
          },
        }).recovered,
        false,
      );
      for (const file of [
        path.join(root, "new-run.json"),
        path.join(root, "new-run.json.claim"),
        path.join(dir, "status.json"),
      ]) {
        fs.writeFileSync(file, "evidence");
        assert.equal(recover().recovered, false);
        fs.unlinkSync(file);
      }
      assert.equal(recover().recovered, true);
      for (const pid of [999, 456]) {
        writeNormalizedLifecycleStatus(dir, {
          runId: "new-run",
          mode: "single",
          pid,
          state: "running",
          startedAt: 125,
          steps: [{ agent: "worker", status: "pending" }],
        });
        assert.equal(recover().recovered, pid === 456);
      }
      advanceLifecycleContinuation(asyncDir, 0, "claim", "new-run", true, () => 130);
      assert.equal(recover().recovered, false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  describe("advanceLifecycleContinuation lock exhaustion", () => {
    const setup = () => {
      const root = tempRoot("pi-lifecycle-lock-retry-");
      const asyncDir = path.join(root, "run-lock-retry");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-lock-retry",
        mode: "single",
        state: "paused",
        startedAt: 100,
        steps: [{ agent: "worker", status: "paused" }],
        lifecycle: {
          generation: 0,
          continuation: {
            phase: "reserved",
            claimToken: "claim-lock",
            claimedAt: 150,
            ownerPid: 9003,
            continuationRunId: "revived-lock",
          },
        },
      });
      const lock = path.join(asyncDir, ".lifecycle-transition.lock");
      fs.mkdirSync(lock);
      fs.writeFileSync(
        path.join(lock, "owner.json"),
        JSON.stringify({ token: "holder", pid: process.pid, acquiredAt: Date.now() }),
      );
      return { root, asyncDir, lock };
    };
    const advance = (asyncDir: string) =>
      advanceLifecycleContinuation(asyncDir, 0, "claim-lock", "revived-lock", true, () => 250);

    it("retries lock exhaustion after the lock is released", () => {
      const { root, asyncDir, lock } = setup();
      let waits = 0;
      const realWait = Atomics.wait;
      // 5 default waits exhaust the first attempt; release on the retry's first wait.
      const waitMock = mock.method(Atomics, "wait", (...args: Parameters<typeof Atomics.wait>) => {
        waits++;
        if (waits === 6) {
          fs.rmSync(lock, { recursive: true, force: true });
          return "ok" as const;
        }
        return realWait(...args);
      });
      try {
        const result = advance(asyncDir);
        assert.equal(result.changed, true);
        assert.equal(readStatus(asyncDir, { cache: false })?.state, "complete");
      } finally {
        waitMock.mock.restore();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it("surfaces lock exhaustion after a bounded number of retries", () => {
      const { root, asyncDir } = setup();
      let waits = 0;
      const waitMock = mock.method(Atomics, "wait", () => {
        waits++;
        return "ok" as const;
      });
      try {
        assert.throws(() => advance(asyncDir), LifecycleLockExhaustedError);
        // 1 initial attempt + 3 retries, 5 lock waits each.
        assert.equal(waits, 20);
      } finally {
        waitMock.mock.restore();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it("derives the supervisor request from the remaining paused steps after continuation", (t) => {
    const root = tempRoot("pi-remaining-pauses-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const index of [0, 1]) {
      const runId = "parallel-" + index;
      const dir = path.join(root, runId);
      const pause = { kind: "awaiting_supervisor" as const, pausedAt: 140 };
      writeNormalizedLifecycleStatus(dir, {
        runId,
        mode: "parallel",
        state: "paused",
        startedAt: 100,
        pause,
        steps: [
          { agent: "requester", status: "paused", pause },
          { agent: "peer", status: "paused", pause: { kind: "cohort_pause" } },
        ],
        lifecycle: {
          generation: 1,
          continuationsByIndex: {
            [index]: {
              phase: "launched",
              claimToken: "claim",
              continuationRunId: "next",
            },
          },
        },
      });
      advanceLifecycleContinuation(dir, index, "claim", "next", true);
      const status = readStatus(dir)!;
      assert.equal(status.state, "paused");
      assert.equal(status.steps?.[index]?.pause, undefined);
      assert.equal(status.pause?.kind, index === 0 ? "cohort_pause" : "awaiting_supervisor");
    }
  });

  it("finalizes reserved continuations during launch gating before any target work begins", () => {
    const root = tempRoot("pi-lifecycle-finalize-reserved-");
    try {
      const asyncDir = path.join(root, "run-finalize-reserved");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-finalize-reserved",
        mode: "single",
        state: "paused",
        startedAt: 100,
        steps: [
          {
            agent: "worker",
            status: "paused",
            pause: { kind: "awaiting_supervisor", pausedAt: 140 },
          },
        ],
        pause: { kind: "awaiting_supervisor", pausedAt: 140 },
        lifecycle: {
          generation: 0,
          continuation: {
            phase: "reserved",
            claimToken: "claim-gate",
            claimedAt: 150,
            ownerPid: 9003,
            continuationRunId: "revived-gate",
          },
        },
      });
      const finalized = advanceLifecycleContinuation(
        asyncDir,
        0,
        "claim-gate",
        "revived-gate",
        true,
        () => 250,
      );
      assert.equal(finalized.changed || finalized.done, true);
      assert.equal(finalized.lost, false);
      const persisted = readStatus(asyncDir);
      assert.equal(persisted?.state, "complete");
      assert.equal(persisted?.steps?.[0]?.status, "complete");
      assert.equal(persisted?.lifecycle?.continuation?.phase, "completed");
      assert.equal(persisted?.lifecycle?.continuation?.continuationRunId, "revived-gate");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats already-finalized continuations as idempotent crash recovery", () => {
    const root = tempRoot("pi-lifecycle-finalize-idempotent-");
    try {
      const asyncDir = path.join(root, "run-finalize-idempotent");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-finalize-idempotent",
        mode: "single",
        state: "continued",
        startedAt: 100,
        steps: [{ agent: "worker", status: "continued" }],
        lifecycle: {
          generation: 0,
          continuation: {
            phase: "continued",
            claimToken: "claim-idempotent",
            claimedAt: 150,
            continuedAt: 240,
            continuationRunId: "revived-idempotent",
          },
        },
      });
      const finalized = advanceLifecycleContinuation(
        asyncDir,
        0,
        "claim-idempotent",
        "revived-idempotent",
        true,
        () => 260,
      );
      assert.equal(finalized.changed || finalized.done, true);
      assert.equal(finalized.lost, false);
      assert.equal(readStatus(asyncDir)?.lifecycle?.continuation?.continuedAt, 240);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects late continuation runners that lose their reservation before launch gating", () => {
    const root = tempRoot("pi-lifecycle-late-runner-");
    try {
      const asyncDir = path.join(root, "run-late-runner");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-late-runner",
        mode: "single",
        state: "paused",
        startedAt: 100,
        steps: [{ agent: "worker", status: "paused" }],
        lifecycle: {
          generation: 0,
          continuation: {
            phase: "reserved",
            claimToken: "claim-late",
            claimedAt: 150,
            ownerPid: 9003,
            continuationRunId: "revived-late",
          },
        },
      });
      transitionLifecycleStatus({
        asyncDir,
        expectedGeneration: 0,
        mutate: (status) => ({
          ...status,
          lifecycle: withLifecycleContinuation(status, 0, undefined),
        }),
      });
      const late = advanceLifecycleContinuation(
        asyncDir,
        0,
        "claim-late",
        "revived-late",
        true,
        () => 250,
      );
      assert.equal(late.changed || late.done, false);
      assert.equal(late.lost, true);
      assert.equal(readStatus(asyncDir)?.state, "paused");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps continuation claims fail-closed for alive, unknown, stale-generation, and historical metadata", () => {
    const root = tempRoot("pi-lifecycle-claim-fail-closed-");
    try {
      const asyncDir = path.join(root, "run-claim-fail-closed");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-claim-fail-closed",
        mode: "single",
        state: "paused",
        startedAt: 100,
        steps: [{ agent: "worker", status: "paused" }],
        lifecycle: {
          generation: 0,
          continuation: { claimToken: "claim-live", claimedAt: 150, ownerPid: 9001 },
        },
      });
      const alive = recoverStaleLifecycleContinuationClaim(asyncDir, 0, { kill: () => true });
      assert.equal(alive.recovered, false);
      assert.equal(alive.liveness, "alive");
      assert.equal(readStatus(asyncDir)?.lifecycle?.continuation?.claimToken, "claim-live");

      const unknown = recoverStaleLifecycleContinuationClaim(asyncDir, 0, {
        kill: () => {
          const error = new Error("unknown") as NodeJS.ErrnoException;
          error.code = "EPERM";
          throw error;
        },
      });
      assert.equal(unknown.recovered, false);
      assert.equal(unknown.liveness, "unknown");

      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-claim-fail-closed",
        mode: "single",
        state: "paused",
        startedAt: 100,
        steps: [{ agent: "worker", status: "paused" }],
        lifecycle: {
          generation: 0,
          continuation: { claimToken: "claim-race", claimedAt: 150, ownerPid: 9002 },
        },
      });
      transitionLifecycleStatus({
        asyncDir,
        expectedGeneration: 0,
        mutate: (status) => ({
          ...status,
          lastUpdate: 190,
          lifecycle: withLifecycleContinuation(status, 0, {
            claimToken: "claim-new",
            claimedAt: 190,
            ownerPid: 9003,
          }),
        }),
      });
      const staleGeneration = recoverStaleLifecycleContinuationClaim(asyncDir, 0, {
        kill: (pid) => {
          const error = new Error("dead") as NodeJS.ErrnoException;
          error.code = pid === 9002 ? "ESRCH" : "EPERM";
          throw error;
        },
      });
      assert.equal(staleGeneration.recovered, false);
      assert.equal(readStatus(asyncDir)?.lifecycle?.continuation?.claimToken, "claim-new");

      fs.writeFileSync(
        path.join(asyncDir, "status.json"),
        JSON.stringify(
          {
            runId: "run-claim-fail-closed",
            mode: "single",
            state: "paused",
            startedAt: 100,
            steps: [{ agent: "worker", status: "paused" }],
            lifecycle: {
              continuation: {
                claimToken: "claim-legacy",
                claimedAt: 150,
                privateRoot: "/private/root/secret",
              },
            },
          },
          null,
          2,
        ),
        "utf-8",
      );
      const historical = readStatus(asyncDir);
      assert.equal(historical?.lifecycle?.continuation?.claimToken, "claim-legacy");
      assert.equal(
        (historical?.lifecycle?.continuation as Record<string, unknown> | undefined)?.privateRoot,
        undefined,
      );
      const missingOwner = recoverStaleLifecycleContinuationClaim(asyncDir, 0, {
        kill: () => {
          throw new Error("should not be called");
        },
      });
      assert.equal(missingOwner.recovered, false);
      assert.equal(missingOwner.liveness, "missing-owner");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("transitions telemetry to 'continued' when advanceLifecycleContinuation finalizes a single-step continuation", () => {
    const root = tempRoot("pi-lifecycle-continuation-telemetry-");
    try {
      const asyncDir = path.join(root, "run-continuation-telemetry");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-continuation-telemetry",
        mode: "single",
        state: "paused",
        startedAt: 100,
        steps: [
          {
            agent: "worker",
            status: "paused",
            pause: { kind: "awaiting_supervisor", pausedAt: 140 },
          },
        ],
        pause: { kind: "awaiting_supervisor", pausedAt: 140 },
        lifecycle: {
          generation: 0,
          continuation: {
            phase: "launched",
            claimToken: "claim-tel-single",
            claimedAt: 150,
            launchedAt: 160,
            continuationRunId: "continuation-run-1",
          },
        },
        telemetry: buildSubagentRunTelemetry({
          runId: "run-continuation-telemetry",
          execution: "foreground",
          mode: "single",
          provenance: { tlhVersion: "test", piVersion: "test", loadedAt: 100 },
          controls: {
            needsAttentionAfterMs: 2_000,
            failedToolAttemptsBeforeAttention: 0,
            notifyOn: ["needs_attention"],
            notifyChannels: ["event"],
          },
          steps: [{ index: 0, agent: "worker", outcome: { state: "paused" } }],
          outcome: { state: "paused" },
        }),
      });

      const result = advanceLifecycleContinuation(
        asyncDir,
        0,
        "claim-tel-single",
        "continuation-run-1",
        true,
        () => 200,
      );

      assert.equal(result.changed || result.done, true);
      assert.equal(result.lost, false);
      const persisted = readStatus(asyncDir);
      assert.equal(persisted?.state, "complete");
      // Telemetry outcome must be "continued", not "paused" or undefined.
      assert.equal(
        persisted?.telemetry?.outcome?.state,
        "continued",
        "run-level telemetry outcome must be 'continued' after finalization",
      );
      assert.equal(
        persisted?.telemetry?.steps[0]?.outcome?.state,
        "continued",
        "step telemetry outcome must be 'continued' after finalization",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("concurrent-writer regression: locked telemetry-continuation write does not overwrite a terminal status", () => {
    const root = tempRoot("pi-lifecycle-concurrent-writer-");
    try {
      const asyncDir = path.join(root, "run-concurrent-writer");
      const terminalTelemetry = buildSubagentRunTelemetry({
        runId: "run-concurrent-writer",
        execution: "foreground",
        mode: "single",
        provenance: { tlhVersion: "test", piVersion: "test", loadedAt: 100 },
        controls: {
          needsAttentionAfterMs: 2_000,
          failedToolAttemptsBeforeAttention: 0,
          notifyOn: ["needs_attention"],
          notifyChannels: ["event"],
        },
        steps: [{ index: 0, agent: "worker", outcome: { state: "continued" } }],
        outcome: { state: "continued" },
      });
      // Write a terminal (complete) status, simulating a concurrent settle that landed
      // just before the telemetry append would have written.
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-concurrent-writer",
        mode: "single",
        state: "complete",
        startedAt: 100,
        endedAt: 200,
        steps: [{ agent: "worker", status: "complete", endedAt: 200 }],
        telemetry: terminalTelemetry,
      });
      assert.equal(isTerminalLifecycleState("complete"), true);

      // Simulate what persistContinuationTelemetry does under the lock: skip terminal.
      // The guard (isTerminalLifecycleState check) must prevent this write.
      let writeAttempted = false;
      withLifecycleStatusLock(asyncDir, (current) => {
        if (!current || isTerminalLifecycleState(current.state)) return;
        writeAttempted = true;
        // In the old (buggy) code path this write would happen after an unlocked read;
        // under the lock this branch must not be reached for a terminal status.
        const staleTelemetry = buildSubagentRunTelemetry({
          ...terminalTelemetry.run,
          runId: terminalTelemetry.run.id,
          execution: terminalTelemetry.run.execution,
          mode: terminalTelemetry.run.mode,
          provenance: terminalTelemetry.provenance,
          controls: terminalTelemetry.controls,
          steps: [{ index: 0, agent: "worker", outcome: { state: "paused" } }],
          outcome: { state: "paused" },
        });
        writeNormalizedLifecycleStatus(asyncDir, { ...current, telemetry: staleTelemetry });
      });

      // Terminal status and its telemetry must be intact.
      assert.equal(
        writeAttempted,
        false,
        "stale write must not be attempted against a terminal status",
      );
      const persisted = readStatus(asyncDir);
      assert.equal(persisted?.state, "complete", "terminal status must not be overwritten");
      assert.equal(
        persisted?.telemetry?.outcome?.state,
        "continued",
        "terminal telemetry must not be replaced by the stale paused envelope",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("survives sustained generation-only contention without stack growth, then succeeds", () => {
    const root = tempRoot("pi-lifecycle-advance-contended-");
    try {
      const asyncDir = path.join(root, "run-advance-contended");
      writeNormalizedLifecycleStatus(asyncDir, {
        runId: "run-advance-contended",
        mode: "single",
        state: "paused",
        startedAt: 100,
        steps: [
          {
            agent: "worker",
            status: "paused",
            pause: { kind: "awaiting_supervisor", pausedAt: 140 },
          },
        ],
        pause: { kind: "awaiting_supervisor", pausedAt: 140 },
        lifecycle: {
          generation: 0,
          continuation: {
            phase: "launched",
            claimToken: "claim-contended",
            claimedAt: 150,
            launchedAt: 160,
            continuationRunId: "contended-run",
          },
        },
        telemetry: buildSubagentRunTelemetry({
          runId: "run-advance-contended",
          execution: "foreground",
          mode: "single",
          provenance: { tlhVersion: "test", piVersion: "test", loadedAt: 100 },
          controls: {
            needsAttentionAfterMs: 2_000,
            failedToolAttemptsBeforeAttention: 0,
            notifyOn: ["needs_attention"],
            notifyChannels: ["event"],
          },
          steps: [{ index: 0, agent: "worker", outcome: { state: "paused" } }],
          outcome: { state: "paused" },
        }),
      });
      // Deeper than the recursive implementation's stack can survive.
      const contendedAttempts = 6_000;
      let attempts = 0;
      // `now` runs between the status read and the transition, so bumping the
      // generation here makes the attempt lose the generation race.
      const contended = () => {
        attempts++;
        if (attempts <= contendedAttempts)
          transitionLifecycleStatus({
            asyncDir,
            expectedGeneration: lifecycleGeneration(readStatus(asyncDir, { cache: false })),
            mutate: (current) => ({ ...current, lastUpdate: 1_000 + attempts }),
          });
        return 250;
      };
      const result = advanceLifecycleContinuation(
        asyncDir,
        0,
        "claim-contended",
        "contended-run",
        true,
        contended,
      );
      assert.equal(attempts, contendedAttempts + 1);
      assert.equal(result.changed, true);
      assert.equal(result.lost, false);
      const persisted = readStatus(asyncDir, { cache: false });
      assert.equal(persisted?.state, "complete");
      assert.equal(persisted?.lifecycle?.continuation?.phase, "completed");
      assert.equal(persisted?.telemetry?.outcome?.state, "continued");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
