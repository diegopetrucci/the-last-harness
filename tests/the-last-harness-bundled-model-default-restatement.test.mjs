import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { currentPackagedModelIds } from "./support/bundled-agent-defaults.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

const RESTATEMENT_FILES = Object.freeze([
  "tests/hermetic-core-workflow.test.mjs",
  "tests/the-last-harness-model-default-frontmatter.test.mjs",
  "tests/the-last-harness-model-effort-notice.test.mjs",
  "tests/the-last-harness-model-effort-test-helpers.mjs",
]);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function restatedPackagedModelIds(source, ids) {
  return ids.filter((id) => {
    const pattern = new RegExp(`(?<![A-Za-z0-9._-])${escapeRegExp(id)}(?![A-Za-z0-9._-])`);
    return pattern.test(source);
  });
}

test("tests that consume packaged model defaults do not restate current packaged model IDs", () => {
  const ids = currentPackagedModelIds();
  assert.ok(ids.length > 0, "packaged agents must declare model IDs in frontmatter");

  const hits = [];
  for (const relativePath of RESTATEMENT_FILES) {
    const source = readFileSync(join(repoRoot, relativePath), "utf8");
    for (const id of restatedPackagedModelIds(source, ids)) {
      hits.push(`${relativePath} restates current packaged model ID ${id}`);
    }
  }

  assert.deepEqual(
    hits,
    [],
    [
      "Derive packaged model IDs from agents/**/*.md via tests/support/bundled-agent-defaults.mjs.",
      ...hits,
    ].join("\n"),
  );
});
