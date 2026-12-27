import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const repoRoot = resolve(import.meta.dirname, "..");
const installStateScript = join(repoRoot, "scripts", "tlh-install-state.mjs");

function tempFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "tlh-install-state-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  const statePath = join(agentDir, "tlh", "install-state.json");
  const binDir = join(dir, "bin");
  return { dir, agentDir, statePath, binDir };
}

function runInstallState(fixture, extraArgs = []) {
  return execFileSync(
    process.execPath,
    [
      installStateScript,
      "--state-path",
      fixture.statePath,
      "--repo",
      "diegopetrucci/the-last-harness",
      "--ref",
      "main",
      "--track",
      "ref",
      "--package-source",
      "git:github.com/diegopetrucci/the-last-harness@main",
      "--package-source-is-default",
      "true",
      "--raw-base",
      "https://raw.githubusercontent.com/diegopetrucci/the-last-harness/main",
      "--agent-dir",
      fixture.agentDir,
      "--bin-dir",
      fixture.binDir,
      "--wrapper-name",
      "tlh",
      ...extraArgs,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

test("tlh-install-state dry-run reports the write without creating install-state.json", (t) => {
  const fixture = tempFixture(t);

  const output = runInstallState(fixture, ["--pi-installed-by-tlh", "false", "--dry-run"]);

  assert.match(output, /Would write tlh update metadata:/);
  assert.equal(existsSync(fixture.statePath), false);
});

test("tlh-install-state accepts a hyphen-leading installed commit subject", (t) => {
  const fixture = tempFixture(t);

  runInstallState(fixture, ["--commit-subject=-Record the installed commit subject"]);

  assert.equal(readJson(fixture.statePath).commitSubject, "-Record the installed commit subject");
});

test("tlh-install-state normalizes a full main-track commit SHA", (t) => {
  const fixture = tempFixture(t);
  const commitSha = "A".repeat(40);

  runInstallState(fixture, ["--commit-sha", `  ${commitSha}  `]);

  assert.equal(readJson(fixture.statePath).commitSha, "a".repeat(40));
});

test("tlh-install-state omits invalid or non-main commit SHAs", (t) => {
  const cases = [
    ["not-a-sha"],
    ["a".repeat(39)],
    ["g".repeat(40)],
    ["a".repeat(40), "--ref", "feature/footer"],
    ["a".repeat(40), "--package-source-is-default", "false"],
  ];

  for (const commitShaArgs of cases) {
    const fixture = tempFixture(t);
    runInstallState(fixture, ["--commit-sha", ...commitShaArgs]);
    assert.equal(readJson(fixture.statePath).commitSha, undefined, commitShaArgs.join(" "));
  }
});

test("tlh-install-state preserves install-state file mode when overwriting", (t) => {
  const fixture = tempFixture(t);
  mkdirSync(join(fixture.agentDir, "tlh"), { recursive: true });
  writeFileSync(fixture.statePath, "{}\n", { mode: 0o640 });
  chmodSync(fixture.statePath, 0o640);

  runInstallState(fixture, ["--pi-installed-by-tlh", "true"]);

  const state = readJson(fixture.statePath);
  assert.equal(state.repo, "diegopetrucci/the-last-harness");
  assert.equal(state.piInstalledByTlh, true);
  assert.equal(lstatSync(fixture.statePath).mode & 0o777, 0o640);
});

test("tlh-install-state refuses to write install-state outside the isolated tlh profile", (t) => {
  const fixture = tempFixture(t);
  const outsideStatePath = join(fixture.dir, "outside-install-state.json");

  const result = spawnSync(
    process.execPath,
    [
      installStateScript,
      "--state-path",
      outsideStatePath,
      "--repo",
      "diegopetrucci/the-last-harness",
      "--ref",
      "main",
      "--track",
      "ref",
      "--package-source",
      "git:github.com/diegopetrucci/the-last-harness@main",
      "--package-source-is-default",
      "true",
      "--raw-base",
      "https://raw.githubusercontent.com/diegopetrucci/the-last-harness/main",
      "--agent-dir",
      fixture.agentDir,
      "--bin-dir",
      fixture.binDir,
      "--wrapper-name",
      "tlh",
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing unsafe TLH install state/);
  assert.equal(existsSync(outsideStatePath), false);
});

test("the state writer rejects tracks the updater cannot read", (t) => {
  const fixture = tempFixture(t);
  assert.throws(() => runInstallState(fixture, ["--track", "made-up"]), /Unsupported update track/);
  assert.equal(existsSync(fixture.statePath), false);
});
test("pinned targets require an available release installer, including non-semver tags", async () => {
  const { verifyPinnedInstaller } = await import("../scripts/lib/tlh-install-utils.mjs");
  const probe = async (url, options) => {
    assert.equal(options.method, "HEAD");
    assert.match(
      url,
      /^https:\/\/github.com\/test\/example\/releases\/download\/(main|spring%2Fpreview)\/install.sh$/,
    );
    return new Response(null, { status: url.includes("/main/") ? 404 : 200 });
  };
  await assert.rejects(verifyPinnedInstaller("test/example", "main", probe), /Use --track ref/);
  await verifyPinnedInstaller("test/example", "spring/preview", probe);
});
