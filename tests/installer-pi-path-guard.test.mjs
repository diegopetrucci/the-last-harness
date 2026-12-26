// The ~/.pi path guards in install.sh and uninstall.sh, called directly with
// unresolved paths so the filesystem identity comparison is exercised (the
// scripts' own callers resolve most symlinks before reaching it).
// Everything runs against a temp HOME; never the real home.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { makeTempDir } from "./install-stage1-test-helpers.mjs";
import { repoRoot } from "./install-stage1-core-test-helpers.mjs";

function guardSource(script, suffix) {
  const forStage0 = suffix ? `_for${suffix}` : "";
  const source = readFileSync(join(repoRoot, script), "utf8");
  const functions = [
    "expand_path",
    `normalize_path${forStage0}`,
    `realpath_for_compare${suffix}`,
    `path_within_or_equal${suffix}`,
    `path_within_existing_identity${suffix}`,
    `path_is_protected_pi_config${suffix}`,
  ].map((name) => {
    const match = source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m"));
    assert.ok(match, `${script} is missing ${name}`);
    return match[0];
  });
  return `set -euo pipefail
${functions.join("\n")}
if path_is_protected_pi_config${suffix} "$1"; then echo refused; else echo allowed; fi`;
}

function setup(t) {
  const root = realpathSync(makeTempDir("tlh-pi-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  mkdirSync(home);
  return home;
}

function hardLinkSymlink(source, target) {
  // link(2) follows symlinks on macOS; ln -P links the symlink itself.
  return spawnSync("ln", ["-P", source, target]).status === 0;
}

for (const [script, suffix] of [
  ["install.sh", "_stage0"],
  ["uninstall.sh", ""],
]) {
  const source = guardSource(script, suffix);

  function assertGuard(home, expected, ...paths) {
    assertGuardWithEnv({}, home, expected, ...paths);
  }

  function assertGuardWithEnv(extraEnv, home, expected, ...paths) {
    for (const path of paths) {
      const result = spawnSync("bash", ["-c", source, "guard", path], {
        env: { PATH: process.env.PATH, HOME: home, ...extraEnv },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout.trim(), expected, path);
    }
  }

  test(`${script} guard: existing root, missing suffix, and unrelated paths`, (t) => {
    const home = setup(t);
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    mkdirSync(join(home, "other"));
    assertGuard(
      home,
      "refused",
      join(home, ".pi"),
      join(home, ".pi", "agent"),
      join(home, ".pi", "missing", "deeper"),
    );
    assertGuard(
      home,
      "allowed",
      home,
      join(home, "other"),
      join(home, "other", "missing"),
      join(home, ".pi-other"),
    );
  });

  test(`${script} guard: missing root`, (t) => {
    const home = setup(t);
    mkdirSync(join(home, "other"));
    assertGuard(home, "refused", join(home, ".pi", "agent"));
    assertGuard(home, "allowed", home, join(home, "other", "missing"));
  });

  test(`${script} guard: case alias of .pi`, (t) => {
    const home = setup(t);
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    if (!existsSync(join(home, ".PI"))) {
      t.skip("case-sensitive filesystem");
      return;
    }
    assertGuard(home, "refused", join(home, ".PI"), join(home, ".PI", "missing", "deeper"));
  });

  test(`${script} guard: symlinked component pointing at the protected root`, (t) => {
    const home = setup(t);
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    symlinkSync(join(home, ".pi"), join(home, "alias"));
    assertGuard(home, "refused", join(home, "alias", "agent", "missing"));
    // Deliberately stricter than the former lstat-based identity comparison.
    assertGuard(home, "refused", join(home, "alias"), join(home, "alias", "missing"));
  });

  test(`${script} guard: ~/.pi is itself a symlink to a directory`, (t) => {
    const home = setup(t);
    mkdirSync(join(home, "dotfiles", "agent"), { recursive: true });
    mkdirSync(join(home, "other"));
    symlinkSync(join(home, "dotfiles"), join(home, ".pi"));
    assertGuard(home, "refused", join(home, "dotfiles"), join(home, "dotfiles", "missing"));
    assertGuard(home, "allowed", join(home, "other"));
    // Deliberately stricter than the former lstat-based identity comparison.
    assertGuard(home, "refused", join(home, ".pi"), join(home, ".pi", "missing"));
  });

  test(`${script} guard: ~/.pi is a symlink to a file`, (t) => {
    const home = setup(t);
    writeFileSync(join(home, "file"), "");
    symlinkSync(join(home, "file"), join(home, ".pi"));
    assertGuard(home, "refused", join(home, ".pi"));
    // Only symlinks match a symlink root; the target itself was never refused.
    assertGuard(home, "allowed", join(home, "file"));
  });

  test(`${script} guard: ~/.pi is a dangling symlink`, (t) => {
    const home = setup(t);
    mkdirSync(join(home, "other"));
    symlinkSync(join(home, "gone"), join(home, ".pi"));
    symlinkSync(join(home, "gone"), join(home, "same-target"));
    assertGuard(home, "refused", join(home, ".pi"), join(home, ".pi", "agent"));
    assertGuard(home, "allowed", join(home, "other"), join(home, "same-target"));
    if (spawnSync("test", ["-L", join(home, ".PI")]).status === 0) {
      assertGuard(home, "refused", join(home, ".PI"), join(home, ".PI", "missing"));
    }
    if (hardLinkSymlink(join(home, ".pi"), join(home, "hardlink"))) {
      assertGuard(home, "refused", join(home, "hardlink"), join(home, "hardlink", "missing"));
    }
  });

  test(`${script} guard: hard link to a relative ~/.pi file symlink elsewhere`, (t) => {
    const home = setup(t);
    mkdirSync(join(home, "other"));
    writeFileSync(join(home, "file"), "");
    // Relative, so the hard link resolves to a different target than ~/.pi does.
    symlinkSync("file", join(home, ".pi"));
    const link = join(home, "other", "hardlink");
    if (!hardLinkSymlink(join(home, ".pi"), link)) {
      t.skip("cannot hard link a symlink");
      return;
    }
    assertGuard(home, "refused", link, join(link, "missing"));
  });

  test(`${script} guard: dangling root hard-linked under a path with a space`, (t) => {
    const home = setup(t);
    mkdirSync(join(home, "with space"));
    symlinkSync(join(home, "gone"), join(home, ".pi"));
    const link = join(home, "with space", "hardlink");
    if (!hardLinkSymlink(join(home, ".pi"), link)) {
      t.skip("cannot hard link a symlink");
      return;
    }
    // GNU ls quotes names containing spaces under this style; BSD ls ignores it.
    assertGuardWithEnv(
      { QUOTING_STYLE: "shell-escape" },
      home,
      "refused",
      link,
      join(link, "missing"),
    );
  });

  test(`${script} guard: unrelated dangling symlink component`, (t) => {
    const home = setup(t);
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    symlinkSync(join(home, "gone"), join(home, "dangling"));
    assertGuard(home, "allowed", join(home, "dangling"), join(home, "dangling", "missing"));
  });
}
