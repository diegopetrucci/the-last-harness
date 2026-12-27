import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./test-fixture-helpers.mjs";
import { __testing } from "../extensions/the-last-harness/gnosis.js";

test("installer and runtime require both Gnosis help commands and prefer the managed binary", (t) => {
  const dir = makeTempDir("tlh-gn-parity-", t);
  const original = process.env.PATH;
  t.after(() => {
    process.env.PATH = original;
    __testing.resetForTests();
  });
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const gn = join(bin, "gn");
  process.env.PATH = bin;
  const check = () =>
    execFileSync(process.execPath, ["scripts/tlh-gnosis.mjs", "validate", "--agent-dir", dir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  for (const allowed of ["plan", "review", "plan|review"]) {
    writeFileSync(
      gn,
      `#!/bin/sh
[ "$1" = help ] || exit 1
case "$2" in ${allowed}) exit 0;; *) exit 1;; esac
`,
      { mode: 0o755 },
    );
    __testing.resetForTests();
    const valid = allowed.includes("|");
    if (valid) assert.equal(check(), gn);
    else assert.throws(check);
    assert.equal(__testing.shouldAppendGnosisPromptForAgentDir(dir), valid);
  }
});
