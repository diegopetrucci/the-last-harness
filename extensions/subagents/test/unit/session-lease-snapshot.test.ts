/**
 * Dispatcher admission is only a snapshot: a runner that takes the lease after
 * an earlier runner finished must rebase onto the record and re-apply the gates.
 */
import { DISABLED_COMPACT_ARTIFACT_CONFIG as artifactConfig } from "../support/artifact-config-fixtures.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { runSingleStep } from "../../src/runs/background/single-step-execution.ts";
import { createActiveRuntimeTracker } from "../../src/runs/shared/active-runtime.ts";
import { readSessionRecord, type SessionRecord } from "../../src/runs/shared/session-record.ts";
import { startedMockPiPids } from "../support/async-execution-helpers.ts";
import {
  createMockPi,
  createTempDir,
  makeRunnerStep,
  removeTempDir,
  type MockPi,
} from "../support/helpers.ts";
import { seedSessionRecord } from "../support/session-record-fixture.ts";

const BUDGET_MS = 3000;

const okRecord = (sessionFile: string): SessionRecord => {
  const read = readSessionRecord(sessionFile);
  assert.equal(read.status, "ok");
  return (read as Extract<typeof read, { status: "ok" }>).record;
};

describe("runner re-applies the gates against the record it leased", () => {
  let mockPi: MockPi;
  let roots: string[];

  before(() => {
    mockPi = createMockPi();
    mockPi.install();
  });
  after(() => mockPi.uninstall());
  beforeEach(() => {
    mockPi.reset();
    roots = [];
  });
  afterEach(() => {
    for (const root of roots.splice(0)) removeTempDir(root);
  });

  function setup(label: string) {
    const root = createTempDir(`tlh-snapshot-${label}-`);
    roots.push(root);
    return { root, sessionFile: path.join(root, "sessions", "child.jsonl") };
  }

  const run = (
    root: string,
    sessionFile: string,
    id: string,
    activeRuntimeMs: number,
    extraCtx: Pick<
      Parameters<typeof runSingleStep>[1],
      "deadlineAt" | "runtimeTracker" | "onTimeout"
    > = {},
  ) =>
    runSingleStep(
      makeRunnerStep("worker", "Continue.", {
        sessionFile,
        timeoutMs: BUDGET_MS,
        timeoutOwner: "role",
        activeRuntimeMs,
      }),
      {
        cwd: root,
        sessionEnabled: true,
        sessionDir: path.dirname(sessionFile),
        artifactConfig,
        id,
        flatIndex: 0,
        flatStepCount: 1,
        outputFile: path.join(root, `${id}.log`),
        startedAt: Date.now(),
        ...extraCtx,
      },
      () => undefined,
    );

  it("starts from the record's runtime when an earlier runner finished first", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { root, sessionFile } = setup("rebase");
    mockPi.onCall({ output: "A" });
    mockPi.onCall({ output: "B" });
    // Barrier: B is dispatched with the same stale snapshot as A (0ms consumed),
    // but only starts once A has released its lease.
    const runningA = run(root, sessionFile, "runner-a", 0);
    t.mock.timers.tick(300);
    const first = await runningA;
    assert.equal(first.exitCode, 0, first.error ?? "");
    const afterA = okRecord(sessionFile);
    assert.equal(afterA.lease, undefined);
    assert.equal(afterA.activeRuntimeMs, 300);

    const runningB = run(root, sessionFile, "runner-b", 0);
    t.mock.timers.tick(100);
    const second = await runningB;
    assert.equal(second.exitCode, 0, second.error ?? "");
    const afterB = okRecord(sessionFile);
    assert.equal(second.activeRuntimeMs, 400);
    assert.equal(
      afterB.activeRuntimeMs,
      second.activeRuntimeMs,
      "no runtime is lost to a stale base",
    );
    assert.equal(afterB.lease, undefined);
    assert.equal(afterB.cleanFinal?.generation, afterB.generation);
    assert.equal(startedMockPiPids(mockPi).length, 2);
  });

  for (const [label, runBudget] of [
    ["enforces the remaining budget from the rebased runtime", undefined],
    [
      "enforces the rebased role allowance under a looser deadline registered before the lease",
      60_000,
    ],
  ] as const) {
    it(label, async (t) => {
      const { root, sessionFile } = setup("deadline");
      fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
      fs.writeFileSync(sessionFile, "", "utf-8");
      seedSessionRecord(sessionFile, { activeRuntimeMs: BUDGET_MS - 300 });
      mockPi.onCall({ output: "too late" });

      const start = Date.now();
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
      const runtimeTracker = createActiveRuntimeTracker({ priorActiveRuntimeMs: 400 });
      let timedOutAfter: number | undefined;
      const running = run(root, sessionFile, "runner-deadline", 400, {
        runtimeTracker,
        deadlineAt: runBudget === undefined ? undefined : start + runBudget,
        onTimeout() {
          timedOutAfter = Date.now() - start;
          runtimeTracker.freeze();
          // Child termination and reaping use real timers.
          t.mock.timers.reset();
        },
      });
      t.mock.timers.tick(299);
      if (timedOutAfter === undefined) t.mock.timers.tick(1);
      const result = await running;
      assert.equal(timedOutAfter, 300);
      assert.equal(result.timedOut, true);
      assert.match(result.error ?? "", /timed out after 3000ms/);
      assert.equal(result.activeRuntimeMs, BUDGET_MS);
      const record = okRecord(sessionFile);
      assert.equal(record.retired, true);
      assert.equal(record.activeRuntimeMs, result.activeRuntimeMs);
    });
  }

  it("refuses without spawning when the record shows the budget exhausted", async () => {
    const { root, sessionFile } = setup("exhausted");
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, "", "utf-8");
    seedSessionRecord(sessionFile, { activeRuntimeMs: BUDGET_MS });
    const result = await run(root, sessionFile, "runner-exhausted", 400);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.error ?? "", /Refusing to launch child: Agent 'worker' has exhausted/);
    assert.equal(startedMockPiPids(mockPi).length, 0, "Pi must not be spawned");
    const record = okRecord(sessionFile);
    assert.equal(record.retired, true);
    assert.equal(record.lease, undefined, "the lease is released");
    assert.equal(record.cleanFinal?.generation, record.generation);
  });

  it("refuses without spawning when the record is at or above 80% context", async () => {
    const { root, sessionFile } = setup("context");
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, "", "utf-8");
    seedSessionRecord(sessionFile, {
      activeRuntimeMs: 100,
      contextUsage: { contextTokens: 95_000, contextWindow: 100_000, contextPercent: 95 },
    });
    const result = await run(root, sessionFile, "runner-context", 0);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.error ?? "", /Refusing to launch child: Durable resume blocked/);
    assert.equal(startedMockPiPids(mockPi).length, 0, "Pi must not be spawned");
    const record = okRecord(sessionFile);
    assert.equal(record.retired, false, "context pressure does not retire the session");
    assert.equal(record.lease, undefined);
    assert.equal(record.cleanFinal?.generation, record.generation);
  });
});
