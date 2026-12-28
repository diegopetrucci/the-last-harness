import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { it } from "node:test";
import { parsePersistedAsyncStatus } from "../../src/runs/background/async-status-boundary.ts";
import { writeNormalizedLifecycleStatus } from "../../src/runs/shared/lifecycle-state.ts";
import type { AsyncStatus } from "../../src/shared/types.ts";

const status: AsyncStatus = {
  lifecycleArtifactVersion: 1,
  runId: "projection",
  mode: "single",
  state: "complete",
  startedAt: 10,
  steps: [{ agent: "worker", status: "complete" }],
};
it("rejects malformed control fields and contradictory current status", () => {
  for (const fields of [
    { currentStep: 8 },
    { currentStep: -1 },
    { currentStep: 0.5 },
    { endedAt: 2 },
    { timedOut: "false" },
    { steps: [{ agent: "worker", status: "running" }] },
    { steps: [{ agent: "worker", status: "complete", timedOut: "false" }] },
  ])
    assert.throws(() => parsePersistedAsyncStatus({ ...status, ...fields }, "run", "status.json"));
  assert.doesNotThrow(() =>
    parsePersistedAsyncStatus(
      {
        ...status,
        mode: "parallel",
        state: "paused",
        steps: [{ agent: "peer", status: "pending" }],
      },
      "run",
      "status.json",
    ),
  );
});
it("clamps clock rollback before publishing and refuses a terminal writer with live children", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tlh-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const written = writeNormalizedLifecycleStatus(dir, { ...status, endedAt: 1 });
  assert.equal(written.endedAt, 10);
  assert.throws(() =>
    writeNormalizedLifecycleStatus(dir, {
      ...status,
      steps: [{ agent: "worker", status: "running" }],
    }),
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8")).steps[0].status,
    "complete",
  );
});
