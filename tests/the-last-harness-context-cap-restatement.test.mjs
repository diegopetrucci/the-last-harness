import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

import { makeTempDir } from "./test-fixture-helpers.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const jiti = createJiti(import.meta.url);
const { DEFAULT_CONTEXT_CAP_TOKENS } = await jiti.import(
  "../extensions/the-last-harness/context-cap.ts",
);

const CONTEXT_CAP_TEST = "tests/the-last-harness-context-cap.test.mjs";

function capRestatementNeedles(cap) {
  const compact = `${Math.round(cap / 1000)}k`;
  return [String(cap), cap.toLocaleString("en-US").replaceAll(",", "_"), compact];
}

function restatedDefaultCap(source, cap) {
  return capRestatementNeedles(cap).filter((needle) => source.includes(needle));
}

test("context-cap tests derive the default cap from DEFAULT_CONTEXT_CAP_TOKENS", () => {
  assert.equal(typeof DEFAULT_CONTEXT_CAP_TOKENS, "number");
  const source = readFileSync(join(repoRoot, CONTEXT_CAP_TEST), "utf8");
  assert.match(
    source,
    /DEFAULT_CONTEXT_CAP_TOKENS/,
    `${CONTEXT_CAP_TEST} must import DEFAULT_CONTEXT_CAP_TOKENS from extensions/the-last-harness/context-cap.ts`,
  );

  const hits = restatedDefaultCap(source, DEFAULT_CONTEXT_CAP_TOKENS);
  assert.deepEqual(
    hits,
    [],
    [
      `Import DEFAULT_CONTEXT_CAP_TOKENS from extensions/the-last-harness/context-cap.ts instead of restating ${hits.join(", ")}.`,
      ...hits.map((hit) => `${CONTEXT_CAP_TEST} restates ${hit}`),
    ].join("\n"),
  );
});

test("context-cap restatement guard finds a hardcoded default cap", (t) => {
  const root = makeTempDir("tlh-context-cap-guard-", t);
  const path = join(root, "consumer.test.mjs");
  writeFileSync(path, `const CAP = ${DEFAULT_CONTEXT_CAP_TOKENS};\n`);
  const hits = restatedDefaultCap(readFileSync(path, "utf8"), DEFAULT_CONTEXT_CAP_TOKENS);
  assert.deepEqual(hits, [String(DEFAULT_CONTEXT_CAP_TOKENS)]);
});
