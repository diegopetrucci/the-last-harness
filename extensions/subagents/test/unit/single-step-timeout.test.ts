import { DISABLED_COMPACT_ARTIFACT_CONFIG as terminalArtifactConfig } from "../support/artifact-config-fixtures.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import * as path from "node:path";
import { runSingleStep } from "../../src/runs/background/single-step-execution.ts";
import { supportsOwnedProcessGroupCleanup } from "../../src/runs/shared/process-group-cleanup.ts";
import { scaleTestTimeout } from "../support/scale-timeout.ts";
import {
  createMockPi,
  createTempDir,
  makeRunnerStep,
  removeTempDir,
  type MockPi,
} from "../support/helpers.ts";

describe("single-step timeout persistence hardening", () => {
  let mockPi: MockPi;
  let tempDirs: string[];

  before(() => {
    mockPi = createMockPi();
    mockPi.install();
  });

  after(() => {
    mockPi.uninstall();
  });

  beforeEach(() => {
    mockPi.reset();
    tempDirs = [];
  });

  afterEach(async () => {
    await mockPi.cleanup();
    for (const dir of tempDirs.splice(0)) removeTempDir(dir);
  });

  it(
    "still aborts and terminates the child when timeout recording throws",
    { timeout: scaleTestTimeout(10_000) },
    async () => {
      const root = createTempDir("tlh-timeout-persistence-failure-");
      tempDirs.push(root);
      const completed = path.join(root, "completed");
      mockPi.onCall({ delay: 60_000, writeMarkerAfter: completed });
      const timeoutMs = 250;
      let timeoutRecordCalls = 0;

      const result = await runSingleStep(
        makeRunnerStep("slow", "Wait for the timeout.", {
          timeoutMs,
          timeoutOwner: "role",
        }),
        {
          cwd: root,
          sessionEnabled: false,
          artifactConfig: terminalArtifactConfig,
          id: "timeout-persistence-failure",
          flatIndex: 0,
          flatStepCount: 1,
          outputFile: path.join(root, "output.log"),
          startedAt: Date.now(),
          onTimeout: () => {
            timeoutRecordCalls += 1;
            throw new Error("status persistence failed");
          },
        },
        () => undefined,
      );

      assert.equal(timeoutRecordCalls, 1);
      assert.equal(result.timedOut, true);
      assert.equal(result.terminationReason, "timed_out");
      assert.equal(result.error, `Subagent timed out after ${timeoutMs}ms.`);
      assert.equal(fs.existsSync(completed), false, "child must not finish naturally");
      if (supportsOwnedProcessGroupCleanup()) {
        assert.equal(result.exitSignal, "SIGTERM");
        assert.equal(result.processCleanup?.terminated, true);
        const group = result.processCleanup?.processGroupId;
        assert.ok(group && group > 1);
        assert.throws(() => process.kill(-group, 0), { code: "ESRCH" });
      }
    },
  );
});
