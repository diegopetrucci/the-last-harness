import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import {
  isDocsOnlyChange,
  isDocsPath,
  MACOS_CHECKS,
  needsMacos,
} from "../scripts/ci-macos-scope.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = join(repoRoot, "scripts/ci-macos-scope.mjs");

function createRepo(t) {
  const root = mkdtempSync(join(tmpdir(), "tlh-macos-scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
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
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  const commit = (files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), content);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "change");
    return git("rev-parse", "HEAD");
  };
  const eventPath = (event) => {
    const path = join(root, "event.json");
    writeFileSync(path, JSON.stringify(event));
    return path;
  };
  git("init", "-q", "-b", "main");
  commit({ "docs/guide.md": "guide\n", "src/code.js": "code\n" });
  return { root, cwd, git, commit, eventPath };
}

test("only docs paths count as docs", () => {
  for (const path of [
    "README.md",
    "AGENTS.md",
    "docs/install.md",
    "docs/images/a.png",
    "release-notes/next.md",
    ".gnosis/entries.jsonl",
  ]) {
    assert.ok(isDocsPath(path), path);
  }
  for (const path of [
    "agents/primary/a.md",
    "prompts/a.md",
    "skills/x/SKILL.md",
    "tests/a.md",
    ".github/pull_request_template.md",
    "extensions/docs/a.js",
    "docs",
    "package.json",
  ]) {
    assert.ok(!isDocsPath(path), path);
  }
  assert.ok(isDocsOnlyChange(["README.md", "docs/a.md"]));
  assert.ok(!isDocsOnlyChange(["README.md", "src/a.js"]));
  assert.ok(!isDocsOnlyChange([]));
});

test("push diffs cover every pushed commit and both sides of a rename", (t) => {
  const { git, commit, cwd, eventPath } = createRepo(t);
  t.mock.method(console, "error", () => {});
  const head = () => git("rev-parse", "HEAD");
  const api = () => {
    throw new Error("no API in this test");
  };
  const needed = (before) =>
    needsMacos({ eventName: "push", eventPath: eventPath({ before, after: head() }), cwd, api });

  let before = head();
  commit({ "docs/guide.md": "new guide\n", "README.md": "readme\n" });
  assert.equal(needed(before), false);

  before = head();
  commit({ "src/code.js": "new code\n" });
  commit({ "README.md": "newer readme\n" });
  assert.equal(needed(before), true, "a code commit earlier in the push counts");

  before = head();
  git("mv", "src/code.js", "docs/code.js");
  commit({});
  assert.equal(needed(before), true, "rename into docs");

  before = head();
  git("mv", "docs/code.js", "src/moved.js");
  commit({});
  assert.equal(needed(before), true, "rename out of docs");

  before = head();
  commit({});
  assert.equal(needed(before), true, "empty diff");
});

// A code push whose merged PR passed every macOS check on the same tree. Each
// test case changes one fact.
function createMergedPush(t) {
  const { git, commit, cwd, eventPath } = createRepo(t);
  const before = git("rev-parse", "HEAD");
  const after = commit({ "src/code.js": "merged code\n" });
  const headSha = "a".repeat(40);
  const repository = "owner/repo";
  const pull = { number: 7, merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: after };
  const facts = {
    pulls: [{ ...pull, head: { sha: headSha } }],
    tree: git("rev-parse", `${after}^{tree}`),
    comparison: { behind_by: 0, merge_base_commit: { sha: before } },
    events: [{ event: "merged" }, { event: "closed" }],
    runs: MACOS_CHECKS.map((name) => ({
      name,
      status: "completed",
      conclusion: "success",
      app: { slug: "github-actions" },
    })),
  };
  const api = (path) => {
    const responses = {
      [`repos/${repository}/commits/${after}/pulls?per_page=100`]: facts.pulls,
      [`repos/${repository}/git/commits/${headSha}`]: { tree: { sha: facts.tree } },
      [`repos/${repository}/compare/${before}...${headSha}`]: facts.comparison,
      [`repos/${repository}/issues/7/events?per_page=100`]: facts.events,
      [`repos/${repository}/commits/${headSha}/check-runs?per_page=100`]: {
        total_count: facts.totalCount ?? facts.runs.length,
        check_runs: facts.runs,
      },
    };
    assert.ok(path in responses, path);
    return responses[path];
  };
  const event = { before, after, repository: { full_name: repository } };
  const needed = (override = api) =>
    needsMacos({ eventName: "push", eventPath: eventPath(event), cwd, api: override });
  return { facts, needed };
}

test("a push skips macOS when its merged PR passed it on the same tree", (t) => {
  t.mock.method(console, "error", () => {});
  const { facts, needed } = createMergedPush(t);
  assert.equal(needed(), false);

  facts.runs.push({ ...facts.runs[0], conclusion: "failure", app: { slug: "other" } });
  assert.equal(needed(), false, "another app's failure is ignored");
});

test("a push runs macOS unless every condition is proven", async (t) => {
  t.mock.method(console, "error", () => {});
  const setRun = (changes) => (facts) => Object.assign(facts.runs[1], changes);
  const setPull = (changes) => (facts) => Object.assign(facts.pulls[0], changes);
  const cases = {
    "tree mismatch": (facts) => (facts.tree = "b".repeat(40)),
    "head behind the pushed parent": (facts) => (facts.comparison.behind_by = 1),
    "comparison of another base": (facts) => (facts.comparison.merge_base_commit.sha = "d"),
    "unexpected comparison shape": (facts) => (facts.comparison = { message: "Not Found" }),
    "base changed": (facts) => facts.events.push({ event: "base_ref_changed" }),
    "base changed automatically": (facts) =>
      facts.events.push({ event: "automatic_base_change_succeeded" }),
    "full events page": (facts) => (facts.events = Array(100).fill({ event: "labeled" })),
    "unexpected events shape": (facts) => (facts.events = { message: "Not Found" }),
    "unexpected event shape": (facts) => facts.events.push({}),
    "check missing": (facts) => facts.runs.splice(1, 1),
    "check cancelled": setRun({ conclusion: "cancelled" }),
    "check skipped": setRun({ conclusion: "skipped" }),
    "check neutral": setRun({ conclusion: "neutral" }),
    "check pending": setRun({ status: "in_progress", conclusion: null }),
    "check queued": setRun({ status: "queued", conclusion: null }),
    "check from another app": setRun({ app: { slug: "other" } }),
    "one of two runs failed": (facts) =>
      facts.runs.push({ ...facts.runs[1], conclusion: "failure" }),
    "check run pagination gap": (facts) => (facts.totalCount = 101),
    "no PR": (facts) => (facts.pulls = []),
    "PR not merged": setPull({ merged_at: null }),
    "PR merge commit differs": setPull({ merge_commit_sha: "c".repeat(40) }),
    "PR head missing": setPull({ head: null }),
    "full PR page": (facts) => (facts.pulls = Array(100).fill(facts.pulls[0])),
    "unexpected shape": (facts) => (facts.pulls = { message: "Not Found" }),
  };
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, (t) => {
      const { facts, needed } = createMergedPush(t);
      change(facts);
      assert.equal(needed(), true);
    });
  }
  await t.test("API error", (t) => {
    const { needed } = createMergedPush(t);
    const failing = () => {
      throw new Error("HTTP 502");
    };
    assert.equal(needed(failing), true);
  });
});

test("pull request diffs use the merge commit's base", (t) => {
  const { git, commit, cwd, eventPath } = createRepo(t);
  git("checkout", "-q", "-b", "pr");
  const headSha = commit({ "docs/guide.md": "pr guide\n" });
  git("checkout", "-q", "main");
  commit({ "src/code.js": "main moved on\n" });
  git("merge", "-q", "--no-ff", "-m", "merge", "pr");
  t.mock.method(console, "error", () => {});
  const needed = (sha, { base = "main", defaultBranch = "main" } = {}) =>
    needsMacos({
      eventName: "pull_request",
      eventPath: eventPath({
        pull_request: { head: { sha }, base: { ref: base } },
        repository: { default_branch: defaultBranch },
      }),
      cwd,
    });

  assert.equal(needed(headSha), false);
  assert.equal(needed("0".repeat(40)), true, "not the expected merge commit");
  assert.equal(needed(headSha, { base: "release" }), true, "targets another branch");
  assert.equal(needed(headSha, { base: null }), true, "no base ref");
  assert.equal(needed(headSha, { defaultBranch: null }), true, "no default branch");
  assert.equal(needed(headSha, { base: null, defaultBranch: null }), true, "neither field");
  const bare = eventPath({ pull_request: { head: { sha: headSha } } });
  assert.equal(needsMacos({ eventName: "pull_request", eventPath: bare, cwd }), true);

  git("checkout", "-q", "-b", "mixed");
  commit({ "src/code.js": "pr code\n" });
  const mixedSha = commit({ "docs/guide.md": "later docs\n" });
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", "merge", "mixed");
  assert.equal(needed(mixedSha), true, "a code commit earlier in the pull request counts");
});

test("errors and unknown events run macOS", (t) => {
  const { root, commit, git, cwd, eventPath } = createRepo(t);
  const before = git("rev-parse", "HEAD");
  const after = commit({ "README.md": "readme\n" });
  t.mock.method(console, "error", () => {});

  const valid = eventPath({ before, after });
  assert.equal(needsMacos({ eventName: "workflow_dispatch", eventPath: valid, cwd }), true);
  assert.equal(needsMacos({ eventName: "push", eventPath: join(root, "missing"), cwd }), true);
  assert.equal(needsMacos({ eventName: "push", eventPath: valid, cwd: root }), true);
  const unknownBefore = eventPath({ before: "0".repeat(40), after });
  assert.equal(needsMacos({ eventName: "push", eventPath: unknownBefore, cwd }), true);
});

test("the script writes its answer to the job output", (t) => {
  const { root, commit, git, cwd, eventPath } = createRepo(t);
  const before = git("rev-parse", "HEAD");
  const after = commit({ "README.md": "readme\n" });
  const output = join(root, "output");
  execFileSync(process.execPath, [scriptPath], {
    cwd,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "push",
      GITHUB_EVENT_PATH: eventPath({ before, after }),
      GITHUB_OUTPUT: output,
    },
    stdio: "ignore",
  });
  assert.equal(readFileSync(output, "utf8"), "macos=false\n");
});

test("ci.yml gates only the macOS jobs, under their literal names, and fails open", () => {
  const { jobs } = parse(readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8"));
  const macosJobs = Object.values(jobs).filter((job) => job["runs-on"] === "macos-latest");

  assert.deepEqual(
    macosJobs.map((job) => job.name),
    [
      "Non-test validation (macos-latest)",
      "Tests (macos-latest, shard 1/2)",
      "Tests (macos-latest, shard 2/2)",
    ],
  );
  for (const job of macosJobs) {
    assert.equal(job.strategy, undefined, "a skipped matrix job reports its unexpanded name");
    assert.equal(job.needs, "macos-scope");
    assert.equal(job.if, "${{ !cancelled() && needs.macos-scope.outputs.macos != 'false' }}");
  }
  assert.deepEqual(
    macosJobs.map((job) => job.name),
    MACOS_CHECKS,
  );
  assert.equal(jobs["macos-scope"].outputs.macos, "${{ steps.scope.outputs.macos }}");
  assert.deepEqual(jobs["macos-scope"].permissions, {
    contents: "read",
    "pull-requests": "read",
    checks: "read",
  });

  assert.deepEqual(jobs["validation-macos"].steps, jobs.validation.steps);
  for (const shard of [1, 2]) {
    const expected = JSON.stringify(jobs.tests.steps).replaceAll("${{ matrix.shard }}", shard);
    assert.deepEqual(jobs[`tests-macos-shard-${shard}`].steps, JSON.parse(expected));
  }

  for (const [id, job] of Object.entries(jobs)) {
    if (macosJobs.includes(job)) continue;
    assert.equal(job.needs, undefined, `${id} must not depend on the scope job`);
    assert.equal(job.if, undefined, `${id} must always run`);
    assert.ok(!job.strategy?.matrix.os?.includes("macos-latest"), id);
  }
});
