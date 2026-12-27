import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { parseShard } from "../scripts/run-ci-test-shard.mjs";

test("both test workflows schedule every shard accepted by the runner", () => {
  for (const workflow of ["ci", "macos-ci-benchmark"]) {
    const source = readFileSync(
      new URL(`../.github/workflows/${workflow}.yml`, import.meta.url),
      "utf8",
    );
    const matrix = source.match(/\n +shard:\s*\n((?: +-[ ]+\d+\s*\n)+)/)?.[1];
    assert.ok(matrix, workflow);
    const ids = matrix.match(/\d+/g).map(Number);
    const count = ids.length;
    assert.deepEqual(
      ids,
      Array.from({ length: count }, (_, i) => i + 1),
    );
    for (const id of ids) assert.equal(parseShard(`${id}/${count}`).shard, id);
    for (const pattern of [
      /name: .*shard .*?\/(\d+)/,
      /node scripts\/run-ci-test-shard\.mjs .*?\/(\d+)/,
    ]) {
      assert.equal(source.match(pattern)?.[1], String(count), workflow);
    }
  }
});
