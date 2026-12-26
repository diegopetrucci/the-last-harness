import { DISABLED_COMPACT_ARTIFACT_CONFIG as artifactConfig } from "../support/artifact-config-fixtures.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { Writable } from "node:stream";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { runPiStreaming } from "../../src/runs/background/pi-streaming.ts";
import { runSingleStep } from "../../src/runs/background/single-step-execution.ts";
import { startedMockPiPids, waitForMockPiCall } from "../support/async-execution-helpers.ts";
import {
  createMockPi,
  createTempDir,
  makeRunnerStep,
  removeTempDir,
  type MockPi,
} from "../support/helpers.ts";
import { scaleTestTimeout } from "../support/scale-timeout.ts";

const HELPER = path.resolve(import.meta.dirname, "../support/live-child-crash-runner.ts");

function groupAlive(groupId: number): boolean {
  try {
    process.kill(-groupId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Bounded wait until no process remains in the process group. */
async function waitForGroupGone(groupId: number, label: string): Promise<void> {
  const deadline = Date.now() + scaleTestTimeout(10_000);
  while (groupAlive(groupId)) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${label} (group ${groupId})`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("runner containment of live child process groups", () => {
  let mockPi: MockPi;
  let tempDirs: string[];

  before(() => {
    mockPi = createMockPi();
    mockPi.install();
  });
  after(() => mockPi.uninstall());
  beforeEach(() => {
    mockPi.reset();
    tempDirs = [];
  });
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) removeTempDir(dir);
  });

  it("stops the child when the output log cannot be opened", async () => {
    const root = createTempDir("tlh-log-open-");
    tempDirs.push(root);
    mockPi.onCall({ delay: 30_000 });
    const result = await runPiStreaming([], root, path.join(root, "missing", "out.log"), () => {});

    assert.equal(result.exitCode, 1);
    assert.match(result.error ?? "", /Failed to write child output: ENOENT/);
    if (process.platform !== "win32") {
      assert.ok(result.processGroupId);
      await waitForGroupGone(result.processGroupId, "child process group");
    }
  });

  it("reports a failed output log flush even when the child succeeds", async (t) => {
    const root = createTempDir("tlh-log-flush-");
    tempDirs.push(root);
    mockPi.onCall({ output: "done" });
    const sink = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        setImmediate(callback, new Error("ENOSPC"));
      },
    });
    const mock = t.mock.method(fs, "createWriteStream", () => sink);
    syncBuiltinESMExports();
    t.after(() => {
      mock.mock.restore();
      syncBuiltinESMExports();
    });

    const result = await runPiStreaming([], root, path.join(root, "out.log"), () => {});
    assert.equal(result.finalOutput, "done");
    assert.equal(result.exitCode, 1);
    assert.match(result.error ?? "", /Failed to write child output: ENOSPC/);
  });

  for (const { failure, childError } of [
    { failure: "EDQUOT: disk quota exceeded, write" },
    { failure: "ETIMEDOUT: connection timed out, write" },
    { failure: "ENOSPC", childError: "provider quota exceeded" },
  ]) {
    it(`does not retry a model after a log flush failure (${failure})`, async (t) => {
      const root = createTempDir("tlh-log-retry-");
      tempDirs.push(root);
      const outputFile = path.join(root, "output.log");
      mockPi.onCall(childError ? { stderr: childError, exitCode: 1 } : { output: "done" });
      mockPi.onCall({ output: "unexpected retry" });
      const original = fs.createWriteStream;
      let opens = 0;
      const mock = t.mock.method(
        fs,
        "createWriteStream",
        (...[file, options]: Parameters<typeof fs.createWriteStream>) => {
          if (file !== outputFile || ++opens > 1) return original(file, options);
          return new Writable({
            write(_chunk, _encoding, callback) {
              callback();
            },
            final(callback) {
              setImmediate(callback, new Error(failure));
            },
          });
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
      });

      const result = await runSingleStep(
        makeRunnerStep("worker", "Do the work once.", {
          modelCandidates: ["test/primary", "test/backup"],
        }),
        {
          cwd: root,
          sessionEnabled: false,
          artifactConfig,
          id: "log-retry",
          flatIndex: 0,
          flatStepCount: 1,
          outputFile,
        },
        () => {},
      );

      assert.equal(mockPi.callCount(), 1);
      assert.equal(opens, 1);
      assert.deepEqual(result.attemptedModels, ["test/primary"]);
      assert.equal(result.exitCode, 1);
      assert.equal(result.error, childError ?? `Failed to write child output: ${failure}`);
      if (!childError) assert.equal(result.finalOutput, "done");
    });
  }

  it(
    "fails the run and kills the child group when a child-event status write throws ENOSPC",
    { timeout: scaleTestTimeout(30_000) },
    async () => {
      mockPi.onCall({
        jsonl: [{ type: "tool_execution_start", toolName: "read", args: { path: "a.txt" } }],
        ignoreSigint: true,
        ignoreSigterm: true,
        keepAliveAfterFinalMessageMs: 60_000,
      });
      const root = createTempDir("tlh-child-event-enospc-");
      tempDirs.push(root);
      let writes = 0;

      const pending = runSingleStep(
        makeRunnerStep("worker", "Emit a tool event."),
        {
          cwd: root,
          sessionEnabled: false,
          artifactConfig,
          id: "child-event-enospc",
          flatIndex: 0,
          flatStepCount: 1,
          outputFile: path.join(root, "output.log"),
          startedAt: Date.now(),
          onChildEvent: () => {
            writes += 1;
            throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
              code: "ENOSPC",
            });
          },
        },
        () => undefined,
      );
      let result: Awaited<typeof pending> | undefined;
      try {
        await waitForMockPiCall(mockPi, 0);
        result = await pending;
      } finally {
        // Fixture cleanup on every path, including a failed assertion above.
        for (const pid of startedMockPiPids(mockPi)) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            void 0;
          }
        }
      }

      assert.equal(writes, 1, "later events must not retry the failing write");
      assert.notEqual(result.exitCode, 0);
      assert.match(result.error ?? "", /Failed to persist child event: ENOSPC/);
      const childPid = startedMockPiPids(mockPi)[0]!;
      await waitForGroupGone(childPid, "child process group");
    },
  );

  it(
    "kills live owned child groups when the runner dies from an uncaught error",
    { timeout: scaleTestTimeout(30_000) },
    async () => {
      const root = createTempDir("tlh-uncaught-runner-");
      tempDirs.push(root);
      const pidFile = path.join(root, "child.pid");
      const { PI_SUBAGENT_PI_BINARY: _binary, ...env } = process.env;
      const runner = spawn(
        process.execPath,
        [
          "--experimental-strip-types",
          "--no-warnings",
          HELPER,
          pidFile,
          path.join(root, "out.log"),
        ],
        { env, stdio: ["ignore", "ignore", "pipe"] },
      );
      let stderr = "";
      runner.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      const exited = new Promise<number | null>((resolve) => runner.once("exit", resolve));
      let childPid: number | undefined;
      try {
        const code = await Promise.race([
          exited,
          new Promise<never>((_, reject) => {
            const timer = setTimeout(
              () => reject(new Error("runner did not exit")),
              scaleTestTimeout(15_000),
            );
            timer.unref();
          }),
        ]);
        assert.notEqual(code, 0);
        assert.match(stderr, /simulated uncaught runner failure/);
        childPid = Number(fs.readFileSync(pidFile, "utf-8"));
        assert.ok(childPid > 0);
        await waitForGroupGone(childPid, "orphaned child process group");
      } finally {
        if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL");
        if (childPid) {
          try {
            process.kill(-childPid, "SIGKILL");
          } catch {
            void 0;
          }
        }
      }
    },
  );
});
