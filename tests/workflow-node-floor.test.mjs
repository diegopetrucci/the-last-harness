import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
test("Node setup in workflows exercises the oldest supported runtime", () => {
  const workflows = new URL("../.github/workflows/", import.meta.url);
  const { engines } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const floor = engines.node.match(/\d+\.\d+\.\d+/)?.[0];
  assert.ok(floor);
  for (const file of readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name))) {
    const source = readFileSync(new URL(file, workflows), "utf8");
    const setups = source.match(/uses:\s*actions\/setup-node@/g)?.length ?? 0;
    if (!setups) continue;
    const versions = [...source.matchAll(/^ +node-version:\s*['"]?([\d.]+)/gm)].map(
      (match) => match[1],
    );
    assert.deepEqual(versions, Array(setups).fill(floor), file);
  }
});
