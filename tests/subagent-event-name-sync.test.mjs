import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const repoRoot = resolve(import.meta.dirname, "..");
const jiti = createJiti(import.meta.url);
const shared = await jiti.import("../extensions/shared/subagent-restore-contract.ts");
const subagents = await jiti.import("../extensions/subagents/src/shared/types.ts");
const primaryAuth = await jiti.import(
  "../extensions/the-last-harness/primary-agent-runtime-auth.ts",
);

const EVENT_EXPORTS = Object.freeze([
  "SUBAGENT_ASYNC_STARTED_EVENT",
  "SUBAGENT_ASYNC_COMPLETE_EVENT",
  "SUBAGENT_CONTROL_EVENT",
  "SUBAGENT_ASYNC_RESTORED_EVENT",
]);

const PRIMARY_CONSUMERS = Object.freeze([
  "extensions/the-last-harness/activity-tracker.ts",
  "extensions/the-last-harness/primary-agent-runtime-auth.ts",
]);

test("primary and subagent runtimes share the same async event names", () => {
  for (const exportName of EVENT_EXPORTS) {
    assert.equal(
      typeof shared[exportName],
      "string",
      `extensions/shared/subagent-restore-contract.ts must export ${exportName}`,
    );
    assert.equal(
      shared[exportName],
      subagents[exportName],
      `${exportName} drifted between extensions/shared/subagent-restore-contract.ts and extensions/subagents/src/shared/types.ts`,
    );
  }

  assert.equal(
    primaryAuth.SUBAGENT_ASYNC_COMPLETE_EVENT,
    shared.SUBAGENT_ASYNC_COMPLETE_EVENT,
    "primary-agent-runtime-auth.ts must re-export the shared complete event name",
  );
});

test("primary consumers import shared subagent event names instead of restating them", () => {
  const hits = [];
  for (const relativePath of PRIMARY_CONSUMERS) {
    const source = readFileSync(join(repoRoot, relativePath), "utf8");
    for (const exportName of EVENT_EXPORTS) {
      const eventName = shared[exportName];
      if (typeof eventName === "string" && source.includes(`"${eventName}"`)) {
        hits.push(`${relativePath} restates ${eventName}`);
      }
    }
  }

  assert.deepEqual(
    hits,
    [],
    [
      "Import subagent event names from extensions/shared/subagent-restore-contract.ts.",
      ...hits,
    ].join("\n"),
  );
});
