import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { parseShard } from "../scripts/run-ci-test-shard.mjs";

function jobs(workflow) {
  return parse(
    readFileSync(new URL(`../.github/workflows/${workflow}.yml`, import.meta.url), "utf8"),
  ).jobs;
}

const ci = jobs("ci");

test("each OS schedules a complete partition of the test suite", () => {
  for (const job of [ci["ubuntu-tests"], ci["macos-tests"], jobs("macos-ci-benchmark").benchmark]) {
    const { shard: ids } = job.strategy.matrix;
    const count = ids.length;
    assert.deepEqual(
      ids,
      Array.from({ length: count }, (_, i) => i + 1),
    );
    for (const id of ids) assert.equal(parseShard(`${id}/${count}`).shard, id);
    assert.ok(job.name.endsWith(`/${count})`));
    const commands = job.steps.flatMap(
      (step) => step.run?.match(/node scripts\/run-ci-test-shard\.mjs .*/g) ?? [],
    );
    assert.deepEqual(commands, [
      job === ci["ubuntu-tests"] || job === ci["macos-tests"]
        ? "node scripts/run-ci-test-shard.mjs ${{ matrix.shard }}/${{ strategy.job-total }}"
        : 'node scripts/run-ci-test-shard.mjs "${BENCHMARK_SHARD}/2" --lane-layout "${TLH_CI_LANE_LAYOUT}"',
    ]);
  }
  assert.throws(() => parseShard("9/8"));
});

test("both required Ubuntu checks depend on every Ubuntu shard, even on failure", () => {
  const gate = ci["test-status"];
  assert.equal(gate.name, "Tests (ubuntu-latest, shard ${{ matrix.shard }}/2)");
  assert.deepEqual(gate.strategy.matrix.shard, [1, 2]);
  assert.equal(gate.needs, "ubuntu-tests");
  assert.equal(gate.if, "always()");
  assert.equal(gate.steps[0].run, 'test "${{ needs.ubuntu-tests.result }}" = success');
});
