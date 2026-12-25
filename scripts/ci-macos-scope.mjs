// Decides whether CI needs its macOS jobs. Dependency-free: CI runs it without `npm ci`.
// Every doubtful case answers "run macOS": a skipped required check counts as passed.
//
// macOS is skipped for a docs-only pull request or push, and for a push of a merged
// pull request's merge commit whose tree already passed every macOS check on the PR.
// An equal tree is not enough: PR CI tests a merge of the base and the head but records
// its checks on the head, so the head must also contain the pushed commit's first
// parent and the PR's base must never have changed.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Must match the macOS job names in .github/workflows/ci.yml.
export const MACOS_CHECKS = [
  "Non-test validation (macos-latest)",
  "Tests (macos-latest, shard 1/2)",
  "Tests (macos-latest, shard 2/2)",
];

// agents/, prompts/ and skills/ Markdown is product code, so it is not listed here.
export function isDocsPath(path) {
  return /^(?:docs|release-notes|\.gnosis)\//.test(path) || /^[^/]+\.md$/.test(path);
}

export function isDocsOnlyChange(paths) {
  return paths.length > 0 && paths.every(isDocsPath);
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function ghApi(path) {
  const stdout = execFileSync("gh", ["api", "--method", "GET", path], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  return JSON.parse(stdout);
}

function isDocsOnlyDiff(cwd, base, head) {
  // --no-renames lists both sides of a rename.
  const diff = git(cwd, "diff", "--no-renames", "--name-only", "-z", base, head, "--");
  return isDocsOnlyChange(diff.split("\0").filter(Boolean));
}

function assertSha(value, label) {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) {
    throw new Error(`${label} is not a commit SHA`);
  }
}

// Returns the number of the merged PR that already tested this commit's tree on
// macOS, and throws with the reason when there is none.
function testedPullRequest({ repository, sha, cwd, api }) {
  if (typeof repository !== "string") throw new Error("the event names no repository");

  const pulls = api(`repos/${repository}/commits/${sha}/pulls?per_page=100`);
  if (!Array.isArray(pulls) || pulls.length >= 100) {
    throw new Error("cannot list every pull request for the commit");
  }
  const merged = pulls.filter((pull) => pull.merged_at && pull.merge_commit_sha === sha);
  if (merged.length !== 1) throw new Error(`${sha} is not the merge commit of one merged PR`);
  const [{ number, head }] = merged;
  const label = `PR #${number}`;
  assertSha(head?.sha, `${label} head`);

  const tree = git(cwd, "rev-parse", "--verify", `${sha}^{tree}`).trim();
  if (api(`repos/${repository}/git/commits/${head.sha}`)?.tree?.sha !== tree) {
    throw new Error(`${label}: the pushed tree differs from the PR head tree`);
  }
  const parent = git(cwd, "rev-parse", "--verify", `${sha}^1`).trim();
  const comparison = api(`repos/${repository}/compare/${parent}...${head.sha}`);
  if (comparison?.behind_by !== 0 || comparison.merge_base_commit?.sha !== parent) {
    throw new Error(`${label}: cannot show the PR head contains ${parent}`);
  }
  const events = api(`repos/${repository}/issues/${number}/events?per_page=100`);
  if (
    !Array.isArray(events) ||
    events.length >= 100 ||
    !events.every((item) => typeof item?.event === "string")
  ) {
    throw new Error(`${label}: cannot list every issue event`);
  }
  const baseChanges = ["base_ref_changed", "automatic_base_change_succeeded"];
  if (events.some((item) => baseChanges.includes(item.event))) {
    throw new Error(`${label}: the base branch changed`);
  }

  const checks = api(`repos/${repository}/commits/${head.sha}/check-runs?per_page=100`);
  if (!Array.isArray(checks?.check_runs) || checks.total_count !== checks.check_runs.length) {
    throw new Error(`${label}: cannot list every check run`);
  }
  for (const name of MACOS_CHECKS) {
    const runs = checks.check_runs.filter(
      (run) => run.name === name && run.app?.slug === "github-actions",
    );
    const failed = runs.find((run) => run.status !== "completed" || run.conclusion !== "success");
    if (runs.length === 0 || failed) {
      const state = failed ? (failed.conclusion ?? failed.status) : "missing";
      throw new Error(`${label}: check "${name}" is ${state}`);
    }
  }
  return number;
}

// Returns why macOS can be skipped, and throws with the reason when it cannot.
function skipReason({ eventName, event, cwd, api }) {
  if (eventName === "pull_request") {
    // Retargeting a PR does not rerun CI, so only PRs targeting the default branch may skip.
    const defaultBranch = event.repository?.default_branch;
    if (!defaultBranch || event.pull_request.base?.ref !== defaultBranch) {
      throw new Error("pull request does not target the default branch");
    }
    // The checkout is GitHub's merge commit, so its first parent is the exact base.
    if (git(cwd, "rev-parse", "HEAD^2").trim() !== event.pull_request.head.sha) {
      throw new Error("HEAD is not the pull request merge commit");
    }
    if (isDocsOnlyDiff(cwd, "HEAD^1", "HEAD")) return "docs-only change";
    throw new Error("not a docs-only change");
  }
  if (eventName === "push") {
    const { before, after } = event;
    assertSha(before, "before");
    assertSha(after, "after");
    // Checked first because it needs no API call.
    if (isDocsOnlyDiff(cwd, before, after)) return "docs-only change";
    const repository = event.repository?.full_name;
    const number = testedPullRequest({ repository, sha: after, cwd, api });
    return `PR #${number} passed the macOS checks on the same tree`;
  }
  throw new Error(`Unknown event: ${eventName}`);
}

export function needsMacos({ eventName, eventPath, cwd = process.cwd(), api = ghApi }) {
  try {
    const event = JSON.parse(readFileSync(eventPath, "utf8"));
    const reason = skipReason({ eventName, event, cwd, api });
    console.error(`ci-macos-scope: skipping macOS jobs: ${reason}`);
    return false;
  } catch (error) {
    console.error(`ci-macos-scope: running macOS jobs: ${error.message}`);
    return true;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // TEMPORARY EXPERIMENT, never merge: replay #1006's push with the CI token, then force the skip.
  const after = "3eda784c";
  const cwd = process.cwd();
  const event = {
    before: git(cwd, "rev-parse", `${after}^1`).trim(),
    after: git(cwd, "rev-parse", after).trim(),
    repository: { full_name: process.env.GITHUB_REPOSITORY },
  };
  const eventPath = resolve(process.env.RUNNER_TEMP ?? "/tmp", "probe-event.json");
  writeFileSync(eventPath, JSON.stringify(event));
  console.log(`probe: macos=${needsMacos({ eventName: "push", eventPath })} (expected false)`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "macos=false\n");
}
