import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { makeTempDir } from "./install-stage1-test-helpers.mjs";
import { repoRoot, scrubInstallerEnv } from "./install-stage1-core-test-helpers.mjs";

test("uninstall.sh reads piInstalledByTlh=true followed by a large trailing field (no producer|grep -q SIGPIPE)", (t) => {
  const root = makeTempDir();
  const homeDir = join(root, "home");
  const legacyBin = join(homeDir, ".local", "bin");
  const agentDir = join(root, "agent");
  const binDir = join(root, "bin");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(agentDir, "tlh"), { recursive: true });
  mkdirSync(legacyBin, { recursive: true });
  // The true flag appears early; the trailing field (well above pipe capacity) keeps
  // any upstream producer writing after grep -q has matched and exited.
  writeFileSync(
    join(agentDir, "tlh", "install-state.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        repo: "diegopetrucci/the-last-harness",
        piInstalledByTlh: true,
        padding: "x".repeat(512 * 1024),
      },
      null,
      2,
    ),
  );
  writeFileSync(join(legacyBin, "pi"), "#!/bin/sh\nprintf '0.83.0\\n'\n", "utf8");
  chmodSync(join(legacyBin, "pi"), 0o755);

  const result = spawnSync(
    "bash",
    [join(repoRoot, "uninstall.sh"), "--dry-run", "--agent-dir", agentDir, "--bin-dir", binDir],
    {
      cwd: repoRoot,
      env: scrubInstallerEnv({ HOME: homeDir }),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const output = `${result.stdout}\n${result.stderr}`;

  assert.equal(result.status, 0, `dry-run failed:\n${output}`);
  assert.match(output, /force-include-pi/, "install-state must be read as piInstalledByTlh=true");
  assert.equal(existsSync(join(legacyBin, "pi")), true, "dry-run must not remove legacy pi");
});
