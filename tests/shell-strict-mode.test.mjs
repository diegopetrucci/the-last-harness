import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

// Documented exception: sourced helper libraries are loaded by
// scripts/check-installer-smoke.sh, which already sets strict mode.
const SOURCED_LIBRARY_PREFIX = "scripts/installer-smoke/";

const trackedShellFiles = execFileSync("git", ["ls-files", "*.sh"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);

test("tracked shell scripts use bash and strict mode", () => {
  assert.ok(trackedShellFiles.length > 0);
  const problems = [];
  for (const file of trackedShellFiles) {
    const lines = readFileSync(file, "utf8").split("\n");
    if (lines[0] !== "#!/usr/bin/env bash")
      problems.push(`${file}: first line must be a bash shebang`);
    if (file.startsWith(SOURCED_LIBRARY_PREFIX)) continue;
    if (!lines.some((line) => line.trim() === "set -euo pipefail")) {
      problems.push(`${file}: missing set -euo pipefail`);
    }
  }
  assert.deepEqual(problems, []);
});
