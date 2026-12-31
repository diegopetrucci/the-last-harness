import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { checkChangelogReleaseOnly } from "../scripts/check-changelog-release-only.mjs";

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const CHANGELOG =
  "# Changelog\n\n## Unreleased\n\n## [1.0.0] - 2026-01-01\n\n### Fixed\n\n- Old fix.\n";

function git(cwd, ...args) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function repo({ commit = true, changelog = CHANGELOG, version = "1.0.0" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tlh-changelog-check-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(join(root, "package.json"), JSON.stringify({ version }));
  writeFileSync(join(root, "CHANGELOG.md"), changelog);
  if (commit) {
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "base");
    git(root, "checkout", "-q", "-b", "feature");
  }
  return root;
}

const edit = (root, fn) =>
  writeFileSync(join(root, "CHANGELOG.md"), fn(readFileSync(join(root, "CHANGELOG.md"), "utf8")));
const bump = (root) =>
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.1.0" }));

test("distinguishes an empty changelog diff from a failed git diff", () => {
  const root = repo();
  assert.equal(checkChangelogReleaseOnly({ cwd: root, env: {} }).status, "pass");

  edit(root, (s) => `${s}- New entry.\n`);
  writeFileSync(join(root, ".git", "index"), "broken index");
  const result = checkChangelogReleaseOnly({ cwd: root, env: {} });
  assert.equal(result.status, "fail");
  assert.match(result.message, /git diff/);
});

test("fails when the base commit has no package.json", () => {
  const root = repo({ commit: false });
  git(root, "add", "CHANGELOG.md");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "feature");
  edit(root, (s) => `${s}- New entry.\n`);
  const result = checkChangelogReleaseOnly({ cwd: root, env: {} });
  assert.equal(result.status, "fail");
  assert.match(result.message, /base.*package\.json/);
});

test("a missing or invalid working version cannot qualify as a release", () => {
  const root = repo();
  edit(root, (s) => `${s}- New entry.\n`);
  const manifest = join(root, "package.json");
  rmSync(manifest);
  for (const text of [
    undefined,
    "{",
    "{}",
    '{"version":42}',
    '{"version":" "}',
    '{"version":"bad"}',
  ]) {
    if (text !== undefined) writeFileSync(manifest, text);
    const result = checkChangelogReleaseOnly({ cwd: root, env: {} });
    assert.equal(result.status, "fail", text ?? "missing package.json");
    assert.match(result.message, /working.*package\.json/);
  }
});

test("fails when an entry is added without a version bump", () => {
  const root = repo();
  edit(root, (s) => `${s}- New entry.\n`);
  const result = checkChangelogReleaseOnly({ cwd: root, env: {} });
  assert.equal(result.status, "fail");
  assert.match(result.message, /docs\/releasing\.md#changelog-entry-rules/);
});

for (const heading of ["## Unreleased", "## [Unreleased]", "## \\[Unreleased\\]"]) {
  test(`rejects a new line under ${heading} without a version bump`, () => {
    const root = repo({ changelog: CHANGELOG.replace("## Unreleased", heading) });
    edit(root, (s) => s.replace(heading, `${heading}\n\nNote: something.`));
    assert.equal(checkChangelogReleaseOnly({ cwd: root, env: {} }).status, "fail");
  });
}

for (const setting of ["color.ui", "color.diff"]) {
  test(`rejects a new bullet with ${setting}=always`, () => {
    const root = repo();
    git(root, "config", setting, "always");
    edit(root, (s) => `${s}- New entry.\n`);
    assert.equal(checkChangelogReleaseOnly({ cwd: root, env: {} }).status, "fail");
  });
}

test("passes an in-place line edit without a version bump", () => {
  const root = repo();
  edit(root, (s) => s.replace("Old fix.", "Old fix (typo fixed)."));
  assert.equal(checkChangelogReleaseOnly({ cwd: root, env: {} }).status, "pass");
});

test("passes a correction of an existing Unreleased bullet", () => {
  const base =
    "# Changelog\n\n## Unreleased\n\n- Existing entry.\n\n## [1.0.0] - 2026-01-01\n\n- Old fix.\n";
  const root = repo({ changelog: base });
  edit(root, (s) => s.replace("Existing entry.", "Existing entry (corrected)."));
  assert.equal(checkChangelogReleaseOnly({ cwd: root, env: {} }).status, "pass");
});

test("fails when a bullet is added in one hunk and another is deleted elsewhere", () => {
  const root = repo();
  edit(root, (s) =>
    s.replace("## Unreleased\n", "## Unreleased\n\n- Sneaky entry.\n").replace("- Old fix.\n", ""),
  );
  assert.equal(checkChangelogReleaseOnly({ cwd: root, env: {} }).status, "fail");
});

test("ignores diff.interHunkContext when a bullet is added and another deleted", () => {
  const root = repo();
  git(root, "config", "diff.interHunkContext", "10");
  edit(root, (s) =>
    s.replace("## Unreleased\n", "## Unreleased\n\n- Sneaky entry.\n").replace("- Old fix.\n", ""),
  );
  assert.equal(checkChangelogReleaseOnly({ cwd: root, env: {} }).status, "fail");
});

test("passes entries added together with a version bump", () => {
  const root = repo();
  edit(root, (s) => `${s}- New entry.\n`);
  bump(root);
  assert.equal(checkChangelogReleaseOnly({ cwd: root, env: {} }).status, "pass");
});

test("only a numeric version increase exempts new entries from review", () => {
  const root = repo({ version: "1.9.4" });
  const check = () => checkChangelogReleaseOnly({ cwd: root, env: {} }).status;
  const setVersion = (version) =>
    writeFileSync(join(root, "package.json"), JSON.stringify({ version }));

  setVersion("0.99.99");
  edit(root, (s) => s.replace("Old fix.", "Corrected fix."));
  assert.equal(check(), "pass");
  edit(root, (s) => s + "- New entry.\n");
  for (const version of ["0.99.99", "1.8.99", "1.9.3", "01.09.04"]) {
    setVersion(version);
    assert.equal(check(), "fail", version);
  }
  for (const version of ["1.9.5", "1.10.0", "2.0.0"]) {
    setVersion(version);
    assert.equal(check(), "pass", version);
  }
});

test("skips when no base ref exists", () => {
  const root = repo({ commit: false });
  const result = checkChangelogReleaseOnly({ cwd: root, env: {} });
  assert.equal(result.status, "skip");
});
