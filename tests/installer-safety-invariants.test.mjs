// Installer safety invariants not owned by a more specific test file:
//  - installer/uninstaller refuse targets under the normal Pi config (~/.pi)
//  - an unmanaged wrapper is only overwritten with --force
// (Installer-spawned pi commands carrying the isolated PI_CODING_AGENT_DIR are
// asserted by assertPiCommands in install-stage1-default-extensions.test.mjs.)
// Everything runs against temp HOME/agent-dir/bin-dir; never the real home.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { makeTempDir } from "./install-stage1-test-helpers.mjs";
import { repoRoot, runInstaller, scrubInstallerEnv } from "./install-stage1-core-test-helpers.mjs";

function setup(t, prefix) {
  const root = makeTempDir(prefix);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, "home");
  mkdirSync(join(homeDir, ".pi", "agent"), { recursive: true });
  return { root, homeDir, env: scrubInstallerEnv({ HOME: homeDir }) };
}

const output = (r) => `${r.stdout}\n${r.stderr}`;

for (const [label, pick] of [
  ["agent-dir", (h, r) => ({ agent: join(h, ".pi", "agent"), bin: join(r, "bin") })],
  ["bin-dir", (h, r) => ({ agent: join(r, "agent"), bin: join(h, ".pi", "agent") })],
]) {
  test(`installer refuses ${label} under ~/.pi/agent and writes nothing`, (t) => {
    const { root, homeDir, env } = setup(t, "tlh-safety-install-");
    const { agent, bin } = pick(homeDir, root);
    const result = runInstaller(["--agent-dir", agent, "--bin-dir", bin, "--dry-run"], env);
    assert.notEqual(result.status, 0, output(result));
    assert.match(
      output(result),
      /refusing to place The Last Harness .* under normal Pi config root/,
    );
  });

  test(`uninstaller refuses ${label} under ~/.pi/agent and removes nothing`, (t) => {
    const { root, homeDir, env } = setup(t, "tlh-safety-uninstall-");
    const { agent, bin } = pick(homeDir, root);
    const sentinel = join(homeDir, ".pi", "agent", "sentinel");
    writeFileSync(sentinel, "keep");
    const result = spawnSync(
      "bash",
      [join(repoRoot, "uninstall.sh"), "--agent-dir", agent, "--bin-dir", bin],
      { cwd: repoRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    assert.notEqual(result.status, 0, output(result));
    assert.match(output(result), /refusing to operate: .* inside normal Pi config root/);
    assert.equal(readFileSync(sentinel, "utf8"), "keep");
  });
}

function runWrapper(root, env, extra) {
  return spawnSync(
    process.execPath,
    [
      join(repoRoot, "scripts/tlh-wrapper.mjs"),
      "--agent-dir",
      join(root, "agent"),
      "--bin-dir",
      join(root, "bin"),
      "--wrapper-name",
      "tlh",
      "--package-root",
      repoRoot,
      "--quiet",
      ...extra,
    ],
    { cwd: repoRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

test("wrapper overwrite of an unmanaged file requires --force", (t) => {
  const { root, env } = setup(t, "tlh-safety-wrapper-");
  const wrapper = join(root, "bin", "tlh");
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(wrapper, "#!/bin/sh\necho user-owned\n");

  const refused = runWrapper(root, env, []);
  assert.notEqual(refused.status, 0, output(refused));
  assert.match(output(refused), /not managed by this installer; use --force/);
  assert.match(readFileSync(wrapper, "utf8"), /user-owned/);

  const dry = runWrapper(root, env, ["--dry-run"]);
  assert.match(output(dry), /would not overwrite unmanaged existing wrapper/);
  assert.match(readFileSync(wrapper, "utf8"), /user-owned/);

  const forced = runWrapper(root, env, ["--force"]);
  assert.equal(forced.status, 0, output(forced));
  assert.doesNotMatch(readFileSync(wrapper, "utf8"), /user-owned/);
  assert.ok(existsSync(wrapper));
});
