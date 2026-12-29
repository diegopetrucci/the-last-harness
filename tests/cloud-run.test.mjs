import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { makeTempDir } from "./test-fixture-helpers.mjs";

const runner = join(import.meta.dirname, "../scripts/cloud-run.sh");

function run(t, args, nodeOptions = "") {
  const cwd = makeTempDir("tlh-cloud-run-", t);
  const tmp = join(cwd, "tmp");
  mkdirSync(tmp);
  // CI needn't install Tini. Check its exact arguments before forwarding.
  writeFileSync(
    join(cwd, "tini"),
    `#!/bin/sh
[ "$1" = "-s" ] && [ "$2" = "--" ] || exit 99
shift 2
exec "$@"
`,
    { mode: 0o700 },
  );
  const env = {
    ...process.env,
    PATH: `${cwd}:${process.env.PATH}`,
    TMPDIR: tmp,
    NODE_OPTIONS: nodeOptions,
  };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync("bash", [runner, ...args], { cwd, env, encoding: "utf8" });
  assert.ifError(result.error);
  assert.deepEqual(readdirSync(tmp), []);
  return result;
}

test("cloud runner forwards exact arguments and exit status under a subreaper", (t) => {
  const args = ["a b", "*", "--flag", ""];
  const result = run(t, [
    process.execPath,
    "-e",
    "console.log(JSON.stringify(process.argv.slice(1))); process.exitCode = 17;",
    ...args,
  ]);
  assert.equal(result.status, 17, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
  assert.equal(result.stderr, "");
});

for (const pattern of ["pass", "failure"]) {
  test(`cloud runner stops when only the ${pattern} control runs`, (t) => {
    const result = run(t, ["echo", "unexpected"], `--test-name-pattern=${pattern}`);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /expected passing and failing controls/);
    assert.equal(result.stdout, "");
  });
}
