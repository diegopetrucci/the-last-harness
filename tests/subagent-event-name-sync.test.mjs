import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import ts from "typescript";

import { primaryRestatements, writePrimaryScanFixture } from "./support/primary-source-scan.mjs";
import { makeTempDir } from "./test-fixture-helpers.mjs";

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

function eventRestatements(root) {
  const events = EVENT_EXPORTS.map((name) => shared[name]);
  return primaryRestatements(root, (node) => {
    if (ts.isStringLiteralLike(node) && events.includes(node.text)) {
      return node.text;
    }
  });
}

test("primary consumers import shared subagent event names instead of restating them", () => {
  const hits = eventRestatements(repoRoot);
  assert.deepEqual(
    hits,
    [],
    [
      "Import subagent event names from extensions/shared/subagent-restore-contract.ts.",
      ...hits,
    ].join("\n"),
  );
});

test("event guard covers primary TS and MJS files but skips generated files and fixtures", (t) => {
  const root = makeTempDir("tlh-event-guard-", t);
  const event = shared.SUBAGENT_CONTROL_EVENT;
  const source = `bus.on('${event}', handler);`;
  const targets = writePrimaryScanFixture(root, source);
  writeFileSync(
    join(root, "extensions", "the-last-harness", "other.ts"),
    `// "${event}"\nconst name = "${event}-other";`,
  );

  assert.deepEqual(
    eventRestatements(root).sort(),
    targets.map((path) => `${path} restates ${event}`).sort(),
  );
});
