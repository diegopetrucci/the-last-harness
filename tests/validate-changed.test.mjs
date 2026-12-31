import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { runWithTmpdirGuard } from "../scripts/run-test-tmpdir-guard.mjs";
import { listChangedFiles, main, selectPlan } from "../scripts/validate-changed.mjs";
import { projectSequentialChecks } from "../scripts/validation-checks.mjs";
import { makeTempDir } from "./test-fixture-helpers.mjs";

// Fixture names are deliberately fake: a real doc or helper name here would
// make validate:changed select this file whenever the real one changes.
const FIXTURE = {
  "docs/zz-guide.md": "guide\n",
  "tests/alpha.test.mjs": 'import "./support/zz-shared.mjs";\n',
  "tests/beta.test.mjs": 'const doc = join("docs", "zz-guide.md");\n',
  "tests/gamma.test.mjs": 'spawn(new URL("./support/zz-child.mjs", import.meta.url));\n',
  "tests/support/zz-shared.mjs": 'export * from "./zz-deep.mjs";\n',
  "tests/support/zz-deep.mjs": "export const deep = 1;\n",
  "tests/support/zz-child.mjs": "process.exit(0);\n",
};

function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function plan(t, paths, extra = {}) {
  const cwd = makeTempDir("tlh-validate-changed-", t);
  write(cwd, { ...FIXTURE, ...extra });
  return selectPlan({ cwd, listChanged: () => paths });
}

function reducedTests(result) {
  assert.equal(result.mode, "reduced", result.reason);
  return result.tests;
}

test("docs-only changes select the tests that name the doc", (t) => {
  assert.deepEqual(reducedTests(plan(t, ["docs/zz-guide.md"])), ["tests/beta.test.mjs"]);
  assert.deepEqual(reducedTests(plan(t, ["docs/zz-unnamed.md"])), []);
});

test(".gnosis/, release-notes/ and root Markdown changes get the reduced plan", (t) => {
  for (const path of [".gnosis/zz-entry.md", "release-notes/zz-note.md", "ZZ-ROOT.md"]) {
    assert.deepEqual(reducedTests(plan(t, [path])), [], path);
  }
});

test("product Markdown and nested READMEs elsewhere get the full plan", (t) => {
  for (const path of [
    "agents/zz-agent.md",
    "prompts/zz-prompt.md",
    "skills/zz-skill/SKILL.md",
    "extensions/zz/README.md",
  ]) {
    const result = plan(t, [path]);
    assert.equal(result.mode, "full", path);
    assert.match(result.reason, /neither docs-only/, path);
  }
});

test("a doc named only by an imported helper selects the helper's importer", (t) => {
  const extra = {
    "tests/epsilon.test.mjs": 'import "./support/zz-reader.mjs";\n',
    "tests/support/zz-reader.mjs": 'export const doc = "zz-indirect.md";\n',
  };
  assert.deepEqual(reducedTests(plan(t, ["docs/zz-indirect.md"], extra)), [
    "tests/epsilon.test.mjs",
  ]);
});

test("test-only changes select the changed tests", (t) => {
  assert.deepEqual(reducedTests(plan(t, ["tests/alpha.test.mjs"])), ["tests/alpha.test.mjs"]);
});

test("mixed docs and test changes select both", (t) => {
  assert.deepEqual(reducedTests(plan(t, ["docs/zz-guide.md", "tests/alpha.test.mjs"])), [
    "tests/alpha.test.mjs",
    "tests/beta.test.mjs",
  ]);
});

test("a changed helper selects its importers transitively", (t) => {
  assert.deepEqual(reducedTests(plan(t, ["tests/support/zz-deep.mjs"])), ["tests/alpha.test.mjs"]);
});

test("an imported helper that is also spawned selects both users", (t) => {
  const extra = { "tests/delta.test.mjs": 'import "./support/zz-child.mjs";\n' };
  assert.deepEqual(reducedTests(plan(t, ["tests/support/zz-child.mjs"], extra)), [
    "tests/delta.test.mjs",
    "tests/gamma.test.mjs",
  ]);
});

for (const [name, paths, reason, extra] of [
  ["a helper without importers", ["tests/support/zz-child.mjs"], /no discoverable importer/],
  [
    "a helper used by an untraceable helper",
    ["tests/support/zz-deep.mjs"],
    /cannot tell which tests/,
    { "tests/support/zz-orphan.mjs": 'import "./zz-deep.mjs";\n' },
  ],
  ["a deleted test", ["tests/zz-gone.test.mjs"], /deleted tests\/ file/],
  ["a source change", ["docs/zz-guide.md", "scripts/zz.mjs"], /neither docs-only/],
  ["a subagent test change", ["extensions/subagents/test/unit/zz.test.ts"], /neither docs-only/],
  ["no changes", [], /no changed files/],
  ["a shell script under docs/", ["docs/zz.sh"], /lint:sh covers/],
]) {
  test(`${name} selects the full plan`, (t) => {
    const result = plan(t, paths, extra);
    assert.equal(result.mode, "full");
    assert.match(result.reason, reason);
  });
}

test("git failure selects the full plan", (t) => {
  const result = selectPlan({ cwd: makeTempDir("tlh-validate-changed-nogit-", t) });
  assert.equal(result.mode, "full");
  assert.match(result.reason, /could not determine the changes/);
});

test("changed files cover commits, the index, the worktree, untracked files and renames", (t) => {
  const cwd = makeTempDir("tlh-validate-changed-git-", t);
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, stdio: "ignore" },
    );
  const commit = () => {
    git("add", "-A");
    git("commit", "-q", "-m", "change");
  };
  git("init", "-q", "-b", "main");
  write(cwd, { renamed: "rename me\n", staged: "a\n", unstaged: "a\n", removed: "r\n" });
  commit();
  assert.throws(() => listChangedFiles({ cwd }), "no origin/main means no merge-base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "-b", "topic");
  write(cwd, { committed: "c\n" });
  git("mv", "renamed", "new-name");
  commit();
  write(cwd, { staged: "b\n" });
  git("add", "staged");
  // Reverted in the worktree but still staged.
  write(cwd, { staged: "a\n", unstaged: "b\n", "dir/untracked": "u\n" });
  rmSync(join(cwd, "removed"));

  assert.deepEqual(listChangedFiles({ cwd }), [
    "committed",
    "dir/untracked",
    "new-name",
    "removed",
    "renamed",
    "staged",
    "unstaged",
  ]);
});

async function runMain(paths, { run = () => 0, testStatus = 0, fullStatus = 0, cwd }) {
  const calls = { checks: [], tests: [], full: 0, log: [] };
  const status = await main({
    cwd,
    listChanged: () => paths,
    run: (argv) => {
      calls.checks.push(argv);
      return run(argv);
    },
    runTests: async (options) => {
      calls.tests.push(options);
      return testStatus;
    },
    runFull: () => {
      calls.full += 1;
      return fullStatus;
    },
    log: (line) => calls.log.push(line),
  });
  return { status, ...calls };
}

test("the reduced plan runs the remaining manifest checks, then the selected tests", async (t) => {
  const cwd = makeTempDir("tlh-validate-changed-main-", t);
  write(cwd, FIXTURE);
  const result = await runMain(["tests/alpha.test.mjs"], { cwd, testStatus: 1 });
  const skippedIds = ["check-installer-smoke", "typecheck-runtime", "check-runtime", "lint-sh"];
  const expected = projectSequentialChecks().filter((check) => !skippedIds.includes(check.id));

  assert.equal(expected.length, projectSequentialChecks().length - 4);
  assert.deepEqual(
    result.checks,
    expected.map((check) => check.argv),
  );
  assert.deepEqual(result.tests, [
    { dot: true, testFiles: ["tests/alpha.test.mjs"], skipSubagentSuites: true },
  ]);
  assert.equal(result.status, 1);
  assert.equal(result.full, 0);
});

test("the reduced plan says when it skips tests and stops at a failing check", async (t) => {
  const cwd = makeTempDir("tlh-validate-changed-main-", t);
  write(cwd, FIXTURE);
  const skipped = await runMain(["docs/zz-unnamed.md"], { cwd });
  assert.equal(skipped.tests.length, 0);
  assert.match(skipped.log.join("\n"), /skipping the test step/);

  const failed = await runMain(["docs/zz-guide.md"], { cwd, run: () => 9 });
  assert.equal(failed.status, 9);
  assert.equal(failed.checks.length, 1);
  assert.equal(failed.tests.length, 0);
});

test("the full plan runs contributor validation only and returns its status", async () => {
  const result = await runMain([], { fullStatus: 7 });
  assert.equal(result.status, 7);
  assert.equal(result.full, 1);
  assert.equal(result.checks.length, 0);
  assert.equal(result.tests.length, 0);
});

test("the entry point exits with the full plan's status", (t) => {
  // No git repository here, so the copied script picks the full plan.
  const cwd = makeTempDir("tlh-validate-changed-entry-", t);
  write(cwd, {
    "scripts/run-validation.mjs":
      "export const runCommand = () => 0;\nexport const runContributorValidation = () => 7;\n",
  });
  for (const name of [
    "validate-changed.mjs",
    "run-test-tmpdir-guard.mjs",
    "ci-timing-reporter.mjs",
    "live-test-reporter.mjs",
    "test-concurrency.mjs",
    "validation-checks.mjs",
  ]) {
    copyFileSync(new URL(`../scripts/${name}`, import.meta.url), join(cwd, "scripts", name));
  }
  const result = spawnSync(process.execPath, ["scripts/validate-changed.mjs"], {
    cwd,
    encoding: "utf8",
  });

  assert.equal(result.status, 7, result.stderr);
  assert.match(result.stdout, /full plan/);
});

test("the guard runs an explicit file list without the subagent suites", async () => {
  const { EventEmitter } = await import("node:events");
  const calls = [];
  const spawn = (_command, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit("close", 0, null));
    return child;
  };
  const options = { spawn, skipSubagentSuites: true };
  assert.equal(await runWithTmpdirGuard({ ...options, testFiles: ["tests/zz.test.mjs"] }), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].at(-1), "tests/zz.test.mjs");
  assert.ok(!calls[0].includes("tests/**/*.test.mjs"));
  assert.equal(await runWithTmpdirGuard({ ...options, testFiles: [] }), 0);
  assert.equal(calls.length, 1);
});
