import assert from "node:assert/strict";
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import ts from "typescript";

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
  const hits = [];
  for (const path of globSync("extensions/the-last-harness{.ts,/**/*.ts}", { cwd: root })) {
    if (path.endsWith(".d.ts")) continue;
    const source = readFileSync(join(root, path), "utf8");
    if (!events.some((event) => source.includes(event))) continue;
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
    function visit(node) {
      if (ts.isStringLiteralLike(node) && events.includes(node.text)) {
        hits.push(`${path} restates ${node.text}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return hits;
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

test("event guard finds new nested primary source literals and skips generated files and fixtures", (t) => {
  const root = makeTempDir("tlh-event-guard-", t);
  const dir = join(root, "extensions", "the-last-harness", "nested");
  mkdirSync(dir, { recursive: true });
  const event = shared.SUBAGENT_CONTROL_EVENT;
  const source = `bus.on('${event}', handler);`;
  writeFileSync(join(dir, "consumer.ts"), source);
  writeFileSync(join(dir, "consumer.js"), source);
  writeFileSync(join(dir, "other.ts"), `// "${event}"\nconst name = "${event}-other";`);
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "tests", "fixture.ts"), source);

  assert.deepEqual(eventRestatements(root), [
    `${join("extensions", "the-last-harness", "nested", "consumer.ts")} restates ${event}`,
  ]);
});
