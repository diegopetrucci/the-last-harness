import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createEventBus, createMockPi, createTempDir, removeTempDir } from "../support/helpers.ts";
import type { MockPi } from "../support/helpers.ts";
import {
  ASYNC_DIR,
  assertPidExited,
  teardownAsyncTestTempDir,
  trackAsyncLaunchEvents,
  waitForMarker,
  waitForMockPiCall,
  waitForPidsToExit,
} from "../support/async-execution-helpers.ts";
import { scaleTestTimeout } from "../support/scale-timeout.ts";
import { getAsyncConfigPath, SUBAGENT_ASYNC_STARTED_EVENT } from "../../src/shared/types.ts";

describe("async execution mock-call waits", () => {
  let tempDir: string;
  let mockPi: MockPi;

  before(() => {
    mockPi = createMockPi();
    mockPi.install();
  });

  after(() => {
    mockPi.uninstall();
  });

  beforeEach(() => {
    tempDir = createTempDir();
    mockPi.reset();
  });

  afterEach(() => {
    removeTempDir(tempDir);
  });

  it("returns an expected call while terminal-aware polling is enabled", async () => {
    const terminalResultPath = path.join(tempDir, "result.json");
    const callPath = path.join(mockPi.dir, `call-${Date.now()}-${process.pid}-expected.json`);
    fs.writeFileSync(
      callPath,
      JSON.stringify({ args: ["--mode", "json"], systemPrompts: [] }),
      "utf-8",
    );

    const call = await waitForMockPiCall(mockPi, 0, scaleTestTimeout(1_000), {
      terminalResultPath,
    });
    assert.deepEqual(call.args, ["--mode", "json"]);
  });

  it("reports a terminal result immediately when the expected call never appears", async () => {
    const terminalResultPath = path.join(tempDir, "result.json");
    fs.writeFileSync(
      terminalResultPath,
      JSON.stringify({
        state: "failed",
        timedOut: true,
        error: "Subagent timed out before mock startup",
        summary: "startup timeout",
      }),
      "utf-8",
    );
    const originalSetTimeout = globalThis.setTimeout;
    let pollingAttempted = false;
    Object.defineProperty(globalThis, "setTimeout", {
      configurable: true,
      writable: true,
      value: (..._args: Parameters<typeof setTimeout>) => {
        pollingAttempted = true;
        throw new Error("unexpected polling wait");
      },
    });
    try {
      await assert.rejects(
        waitForMockPiCall(mockPi, 0, scaleTestTimeout(10_000), { terminalResultPath }),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          assert.match(message, /reached terminal state before recorded mock pi call 0/);
          assert.match(message, /state=failed/);
          assert.match(message, /timedOut=true/);
          assert.match(message, /Subagent timed out before mock startup/);
          return true;
        },
      );
    } finally {
      Object.defineProperty(globalThis, "setTimeout", {
        configurable: true,
        writable: true,
        value: originalSetTimeout,
      });
    }
    assert.equal(
      pollingAttempted,
      false,
      "terminal-aware detection must fail before scheduling a polling wait",
    );
  });

  it("keeps the ordinary polling expiry when no terminal result is supplied", async () => {
    await assert.rejects(
      waitForMockPiCall(mockPi, 0, scaleTestTimeout(100)),
      /Timed out waiting for recorded mock pi call 0/,
    );
  });
});

describe("async temp-dir teardown", () => {
  let tempDir: string;
  let mockPi: MockPi;
  let configPaths: string[];
  let extraTempDirs: string[];
  /** Fixture-owned children, kept as handles so an observed exit needs no pid probe. */
  let children: ChildProcess[];

  before(() => {
    mockPi = createMockPi();
    mockPi.install();
  });

  after(() => {
    mockPi.uninstall();
  });

  beforeEach(() => {
    tempDir = createTempDir();
    configPaths = [];
    extraTempDirs = [];
    children = [];
    mockPi.reset();
  });

  afterEach(() => {
    for (const child of children.splice(0)) killFixtureChild(child);
    for (const configPath of configPaths.splice(0)) fs.rmSync(configPath, { force: true });
    for (const dir of extraTempDirs.splice(0)) removeTempDir(dir);
    removeTempDir(tempDir);
  });

  // A stand-in for the detached async runner: detached so the group signal the
  // helper sends on POSIX reaches it the same way it reaches the real runner.
  function spawnFakeRunner(options: { ignoreSigterm?: boolean } = {}): number {
    const script = options.ignoreSigterm
      ? 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 120_000);'
      : "setTimeout(() => {}, 120_000);";
    return spawnDetached(script);
  }

  function spawnDetached(script: string): number {
    const child: ChildProcess = spawn(process.execPath, ["-e", script], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    const pid = child.pid;
    assert.ok(typeof pid === "number" && pid > 0, "expected a fake process pid");
    children.push(child);
    return pid;
  }

  function isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return !(error instanceof Error && (error as NodeJS.ErrnoException).code === "ESRCH");
    }
  }

  function killFixtureChild(child: ChildProcess): void {
    // Teardown usually reaps these first. A handle that already reports the exit
    // is never signalled: the bare pid may already belong to another process.
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGKILL");
  }

  // Mirrors the production launch path, which emits the started event with the
  // runner pid synchronously after spawn.
  function emitLaunch(paths: string[], launch: { id: string; pid: number; cwd: string }): void {
    const events = trackAsyncLaunchEvents(createEventBus(), paths);
    events.emit(SUBAGENT_ASYNC_STARTED_EVENT, {
      lifecycleArtifactVersion: 1,
      id: launch.id,
      pid: launch.pid,
      mode: "parallel",
      cwd: launch.cwd,
      asyncDir: path.join(ASYNC_DIR, launch.id),
    });
  }

  function newRunDir(label: string): string {
    return path.join(ASYNC_DIR, `${label}-${process.pid}-${randomUUID()}`);
  }

  it("reaps a runner tracked from its launch event before it writes any run artifact", async () => {
    const id = `teardown-launch-${randomUUID()}`;
    const pid = spawnFakeRunner();
    // The runner unlinks its config before its first status write, so neither
    // file exists here: launch-time tracking is the only reaping evidence.
    emitLaunch([tempDir], { id, pid, cwd: tempDir });
    assert.equal(fs.existsSync(path.join(ASYNC_DIR, id)), false);

    await teardownAsyncTestTempDir(tempDir, mockPi);

    assert.equal(fs.existsSync(tempDir), false, "expected the temp dir to be removed");
    await waitForPidsToExit([pid], "tracked async runner", scaleTestTimeout(5_000));
  });

  it("reaps only the runner launched for this temp dir", async () => {
    const foreignTempDir = createTempDir("pi-subagent-test-foreign-");
    extraTempDirs.push(foreignTempDir);
    const ownPid = spawnFakeRunner();
    const foreignPid = spawnFakeRunner();
    emitLaunch([tempDir], { id: `teardown-owned-${randomUUID()}`, pid: ownPid, cwd: tempDir });
    emitLaunch([foreignTempDir], {
      id: `teardown-foreign-${randomUUID()}`,
      pid: foreignPid,
      cwd: foreignTempDir,
    });

    await teardownAsyncTestTempDir(tempDir, mockPi);

    assert.equal(fs.existsSync(tempDir), false, "expected the temp dir to be removed");
    await waitForPidsToExit([ownPid], "tracked async runner", scaleTestTimeout(5_000));
    assert.ok(
      isPidAlive(foreignPid),
      "a runner launched for another temp dir must not be signalled",
    );
    assert.ok(fs.existsSync(foreignTempDir), "expected the foreign temp dir to survive");
  });

  it("escalates to SIGKILL for a runner that ignores SIGTERM", async () => {
    const pid = spawnFakeRunner({ ignoreSigterm: true });
    emitLaunch([tempDir], { id: `teardown-stubborn-${randomUUID()}`, pid, cwd: tempDir });

    await teardownAsyncTestTempDir(tempDir, mockPi);

    assert.equal(fs.existsSync(tempDir), false, "expected the temp dir to be removed");
    await waitForPidsToExit([pid], "SIGTERM-ignoring async runner", scaleTestTimeout(5_000));
  });

  it("does not wait for a run that never publishes a status record", async () => {
    // The spawn-failure shape: a run config exists but no runner ever wrote
    // status.json. Teardown must not pay a fixed status-publication wait.
    const runId = `teardown-nostatus-${randomUUID()}`;
    const asyncDir = newRunDir("teardown-nostatus");
    const configPath = getAsyncConfigPath(runId);
    configPaths.push(configPath);
    fs.mkdirSync(asyncDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ id: runId, cwd: tempDir, asyncDir }), "utf-8");
    const startedAt = Date.now();

    await teardownAsyncTestTempDir(tempDir, mockPi);

    const elapsedMs = Date.now() - startedAt;
    assert.equal(fs.existsSync(tempDir), false, "expected the temp dir to be removed");
    assert.ok(
      elapsedMs < scaleTestTimeout(5_000),
      `teardown waited for a status publication that never came (${elapsedMs}ms)`,
    );
  });

  it("probes an exited runner pid once and then retires it", async () => {
    // A runner that finished on its own can leave descendants in its process
    // group, so teardown keeps tracking the group. The leader pid itself is
    // gone and its number may already belong to another process: it must be
    // probed once to learn that and then never probed or signalled again.
    const scratchDir = createTempDir();
    extraTempDirs.push(scratchDir);
    const descendantPidFile = path.join(scratchDir, "descendant.pid");
    // Removing scratchDir in afterEach also releases the descendant on failure.
    const descendantScript = `
      const fs = require("node:fs");
      setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(scratchDir)})) process.exit(0);
      }, 100);
      setTimeout(() => process.exit(0), 120_000);
    `;
    const leaderPid = spawnDetached(
      [
        `const { spawn } = require("node:child_process");`,
        `const fs = require("node:fs");`,
        `const descendant = spawn(process.execPath, ["-e", ${JSON.stringify(descendantScript)}], {`,
        `  stdio: "ignore",`,
        `});`,
        `fs.writeFileSync(${JSON.stringify(descendantPidFile)}, String(descendant.pid));`,
        `descendant.unref();`,
      ].join("\n"),
    );
    await waitForPidsToExit([leaderPid], "finished async runner", scaleTestTimeout(5_000));
    const descendantPid = Number(fs.readFileSync(descendantPidFile, "utf-8"));
    assert.ok(Number.isInteger(descendantPid) && descendantPid > 0, "expected a descendant pid");
    emitLaunch([tempDir], { id: `teardown-retired-${randomUUID()}`, pid: leaderPid, cwd: tempDir });

    const killAttempts: Array<{ target: number; signal?: string | number }> = [];
    const originalKill = process.kill;
    process.kill = (target: number, signal?: string | number) => {
      killAttempts.push(signal === undefined ? { target } : { target, signal });
      return originalKill(target, signal);
    };
    try {
      await teardownAsyncTestTempDir(tempDir, mockPi);
    } finally {
      process.kill = originalKill;
    }

    if (process.platform !== "win32") assertPidExited(descendantPid, "runner descendant");
    assert.deepEqual(
      killAttempts.filter((attempt) => attempt.target === leaderPid),
      [{ target: leaderPid, signal: 0 }],
      "expected the exited leader pid to be probed once and then retired",
    );
    assert.equal(fs.existsSync(tempDir), false, "expected the temp dir to be removed");
  });

  it("retires a runner observed exiting before teardown, including its empty group", async () => {
    const pid = spawnDetached("process.exit(0)");
    emitLaunch([tempDir], { id: `teardown-observed-${randomUUID()}`, pid, cwd: tempDir });
    await waitForPidsToExit([pid], "finished runner");

    const attempts: number[] = [];
    const originalKill = process.kill;
    process.kill = (target, signal) => {
      if (Math.abs(target) !== pid) return originalKill(target, signal);
      attempts.push(target);
      throw Object.assign(new Error("retired"), { code: "ESRCH" });
    };
    try {
      await teardownAsyncTestTempDir(tempDir, mockPi);
    } finally {
      process.kill = originalKill;
    }
    assert.deepEqual(attempts, []);
  });

  it("ignores historical mock calls and retires exited owner records across cleanup scans", async () => {
    const unrelated = spawnFakeRunner();
    const exited = spawnDetached("process.exit(0)");
    await waitForPidsToExit([exited], "old mock child");
    fs.writeFileSync(path.join(mockPi.dir, `call-1-${unrelated}-old.json`), "{}");
    fs.writeFileSync(
      path.join(mockPi.dir, `owner-${exited}.json`),
      JSON.stringify({ pid: exited, state: "ready" }),
    );

    const attempts: Array<[number, string | number | undefined]> = [];
    const originalKill = process.kill;
    process.kill = (target, signal) => {
      if (target !== unrelated && target !== exited) return originalKill(target, signal);
      attempts.push([target, signal]);
      throw Object.assign(new Error("retired"), { code: "ESRCH" });
    };
    try {
      await teardownAsyncTestTempDir(tempDir, mockPi);
    } finally {
      process.kill = originalKill;
    }
    assert.deepEqual(attempts, [[exited, 0]]);
    assert.ok(isPidAlive(unrelated));
  });

  it("preserves emergency expiry evidence even when no child remains", async () => {
    const marker = path.join(mockPi.dir, "emergency-exit-123.json");
    fs.writeFileSync(marker, "{}");
    try {
      await assert.rejects(mockPi.cleanup(), /descendant emergency expiry observed/);
      assert.throws(() => mockPi.reset(), /refusing to delete/);
      assert.ok(fs.existsSync(marker));
    } finally {
      fs.rmSync(marker, { force: true });
      await mockPi.cleanup();
    }
  });

  it("reaps a late mock and stubborn descendants before call publication", async () => {
    mockPi.onCall({
      spawnStubbornDescendants: true,
      stubbornDescendantCallMarker: path.join(tempDir, "never-release"),
      ignoreSigint: true,
      ignoreSigterm: true,
    });
    let leaderPid: number | undefined;
    let descendants: number[] = [];
    const observedMockPi: MockPi = {
      ...mockPi,
      async cleanup() {
        await mockPi.cleanup();
        if (leaderPid !== undefined) return;
        assert.ok(fs.existsSync(tempDir), "temp dir must survive the first empty scan");
        const script = fileURLToPath(new URL("../support/mock-pi-script.mjs", import.meta.url));
        const child = spawn(process.execPath, [script], { stdio: "ignore" });
        children.push(child);
        leaderPid = child.pid;
        assert.ok(leaderPid);
        const record = path.join(mockPi.dir, `descendants-${leaderPid}.json`);
        await waitForMarker(record);
        const { childPid, grandchildPid } = JSON.parse(fs.readFileSync(record, "utf8")) as {
          childPid: number;
          grandchildPid: number;
        };
        descendants = [childPid, grandchildPid];
        assert.ok(descendants.every(isPidAlive));
        assert.equal(mockPi.callCount(), 0);
      },
    };

    const originalKill = process.kill;
    process.kill = (target, signal) => {
      assert.equal(signal, 0, "cleanup must only probe recorded mock PIDs");
      return originalKill(target, signal);
    };
    try {
      await teardownAsyncTestTempDir(tempDir, observedMockPi);
    } finally {
      process.kill = originalKill;
    }

    assertPidExited(leaderPid, "late mock pi child");
    for (const pid of descendants) assertPidExited(pid, "stubborn descendant");
    assert.equal(fs.existsSync(tempDir), false, "expected the temp dir to be removed");
  });
});
