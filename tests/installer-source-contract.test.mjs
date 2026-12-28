import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateReleaseInstaller } from "../scripts/generate-release-installer.mjs";
import { REPOSITORY } from "../scripts/lib/check-installer-performance-workspace.mjs";
import { DEFAULT_REPO } from "../scripts/lib/tlh-install-utils.mjs";
import { TLH_REPO } from "../extensions/the-last-harness/constants.js";
import { makeTempDir } from "./test-fixture-helpers.mjs";

test("installer, benchmark, recovery and runtime agree on the default repository", (t) => {
  const read = (name) => readFileSync(new URL("../" + name, import.meta.url), "utf8");
  const repo = new URL(JSON.parse(read("package.json")).homepage).pathname
    .slice(1)
    .replace(/\/$/, "");
  assert.equal(DEFAULT_REPO, repo);
  assert.equal(REPOSITORY, repo);
  assert.equal(TLH_REPO, repo);
  assert.ok(
    JSON.parse(read("config/settings.defaults.json")).packages.includes("git:github.com/" + repo),
  );
  const home = makeTempDir("tlh-default-repo-", t);
  const plan = execFileSync(
    process.execPath,
    [
      "scripts/tlh-recover-update.mjs",
      "--agent-dir",
      join(home, "agent"),
      "--track",
      "latest-release",
      "--dry-run",
    ],
    { encoding: "utf8", env: { HOME: home, PATH: process.env.PATH } },
  );
  assert.ok(
    plan.includes(`Installer: https://github.com/${repo}/releases/latest/download/install.sh`),
    plan,
  );
});

test("release assets use the selected repository for help, defaults and integrity checks", (t) => {
  const home = makeTempDir("tlh-release-repo-", t);
  const outputPath = join(home, "install.sh");
  for (const repo of [undefined, "example/fork"]) {
    const expected = repo ?? DEFAULT_REPO;
    generateReleaseInstaller({ outputPath, tag: "v1.2.3", repo });
    const env = { HOME: home, PATH: process.env.PATH };
    const help = execFileSync("bash", [outputPath, "--help"], { encoding: "utf8", env });
    assert.ok(help.includes(`https://github.com/${expected}/releases/latest/download/install.sh`));
    assert.ok(help.includes("Package source passed to `pi install`"));
    const preview = execFileSync("bash", [outputPath, "--dry-run"], { encoding: "utf8", env });
    assert.ok(preview.includes(`Package source: git:github.com/${expected}@v1.2.3`), preview);
    assert.ok(
      readFileSync(outputPath, "utf8").includes(`TLH_RELEASE_INTEGRITY_REPO="${expected}"`),
    );
  }
});
