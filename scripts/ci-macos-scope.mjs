// Decides whether CI needs its macOS jobs. Dependency-free: CI runs it without `npm ci`.
// Every doubtful case answers "run macOS": a skipped required check counts as passed.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

function baseRevision(eventName, event, cwd) {
  if (eventName === "push") return event.before;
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
    return "HEAD^1";
  }
  throw new Error(`Unknown event: ${eventName}`);
}

export function needsMacos({ eventName, eventPath, cwd = process.cwd() }) {
  try {
    const event = JSON.parse(readFileSync(eventPath, "utf8"));
    const base = baseRevision(eventName, event, cwd);
    // --no-renames lists both sides of a rename.
    const diff = git(cwd, "diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--");
    return !isDocsOnlyChange(diff.split("\0").filter(Boolean));
  } catch (error) {
    console.error(`ci-macos-scope: running macOS jobs: ${error.message}`);
    return true;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = `macos=${needsMacos({
    eventName: process.env.GITHUB_EVENT_NAME,
    eventPath: process.env.GITHUB_EVENT_PATH,
  })}\n`;
  process.stdout.write(output);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
}
