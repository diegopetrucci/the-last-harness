#!/usr/bin/env node
/**
 * Fail when a branch adds CHANGELOG.md entries without a package.json version
 * bump. The changelog is written at release time (docs/releasing.md); in-place
 * edits of existing lines (link or typo fixes) are allowed.
 *
 * Compares the working tree (including uncommitted changes) with the
 * merge-base of HEAD and origin/main (fallback main). Skips with a notice when
 * no base exists or when running on main itself.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { compareVersionTriplets } from "./lib/tlh-install-utils.mjs";

const BASE_REFS = ["origin/main", "main"];
const BULLET_RE = /^\s*[-*] /;

function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout : null;
}

function readVersion(text) {
  try {
    const version = JSON.parse(text ?? "").version;
    return typeof version === "string" && /^\d+\.\d+\.\d+$/u.test(version) ? version : undefined;
  } catch {
    return undefined;
  }
}

/** Line range [start, end) (1-based) of the `## Unreleased` section. */
function unreleasedRange(changelog) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => /^##\s+(?:\\?\[)?Unreleased\b/i.test(line));
  if (start === -1) return null;
  let end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  if (end === -1) end = lines.length;
  return [start + 2, end + 1];
}

/**
 * @param {{ cwd?: string; env?: Record<string, string | undefined> }} [options]
 * @returns {{ status: "skip" | "pass" | "fail"; message: string }}
 */
export function checkChangelogReleaseOnly({ cwd = process.cwd(), env = process.env } = {}) {
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
  if (branch === "main" || env.GITHUB_REF_NAME === "main") {
    return { status: "skip", message: "on main; skipping." };
  }
  let base = null;
  for (const ref of BASE_REFS) {
    if (git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) === null) continue;
    const mergeBase = git(cwd, ["merge-base", "HEAD", ref])?.trim();
    if (mergeBase) {
      base = mergeBase;
      break;
    }
  }
  if (base === null) {
    return {
      status: "skip",
      message: "no origin/main or main base ref found; skipping.",
    };
  }

  const baseVersion = readVersion(git(cwd, ["show", `${base}:package.json`]));
  if (baseVersion === undefined) {
    return { status: "fail", message: "Cannot read a valid version from the base package.json." };
  }
  let workVersion;
  try {
    workVersion = readVersion(readFileSync(join(cwd, "package.json"), "utf8"));
  } catch {
    workVersion = undefined;
  }
  if (workVersion === undefined) {
    return {
      status: "fail",
      message: "Cannot read a valid version from the working tree package.json.",
    };
  }
  if (compareVersionTriplets(workVersion, baseVersion) === 1) {
    return {
      status: "pass",
      message: "package.json version increased; release commit.",
    };
  }

  const diff = git(cwd, [
    "diff",
    "--no-color",
    "-U0",
    "--inter-hunk-context=0",
    base,
    "--",
    "CHANGELOG.md",
  ]);
  if (diff === null) {
    return { status: "fail", message: "git diff failed while checking CHANGELOG.md." };
  }
  if (diff === "") return { status: "pass", message: "CHANGELOG.md unchanged." };

  let range = null;
  try {
    range = unreleasedRange(readFileSync(join(cwd, "CHANGELOG.md"), "utf8"));
  } catch {
    // CHANGELOG.md deleted in the working tree: nothing can be added.
  }
  // Per hunk, added bullets/content must be in-place replacements of removed lines.
  let violation = false;
  let hunk = null;
  const finish = () => {
    if (!hunk) return;
    if (hunk.addedBullets > hunk.removedBullets) violation = true;
    if (hunk.unreleasedAdds > hunk.removedLines) violation = true;
    hunk = null;
  };
  let newLine = 0;
  for (const line of diff.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      finish();
      hunk = {
        addedBullets: 0,
        removedBullets: 0,
        removedLines: 0,
        unreleasedAdds: 0,
      };
      newLine = Number(header[1]);
      continue;
    }
    if (!hunk || line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) {
      const text = line.slice(1);
      if (BULLET_RE.test(text)) hunk.addedBullets++;
      if (range && newLine >= range[0] && newLine < range[1] && text.trim() !== "") {
        hunk.unreleasedAdds++;
      }
      newLine++;
    } else if (line.startsWith("-")) {
      if (line.slice(1).trim() !== "") hunk.removedLines++;
      if (BULLET_RE.test(line.slice(1))) hunk.removedBullets++;
    }
  }
  finish();

  if (violation) {
    return {
      status: "fail",
      message:
        "CHANGELOG.md gains entries but package.json version did not increase. " +
        "CHANGELOG.md is written at release time, not in PRs: drop the entry " +
        "(see docs/releasing.md#changelog-entry-rules).",
    };
  }
  return { status: "pass", message: "CHANGELOG.md has only in-place edits." };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { status, message } = checkChangelogReleaseOnly();
  if (status === "fail") {
    console.error(`check-changelog-release-only: ${message}`);
    process.exit(1);
  }
  console.log(`check-changelog-release-only: ${status === "skip" ? "skipped, " : ""}${message}`);
}
