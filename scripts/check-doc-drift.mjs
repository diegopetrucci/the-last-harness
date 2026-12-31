#!/usr/bin/env node
/**
 * Detect documentation drift in git-tracked Markdown.
 *
 * 1. Every TLH release download URL in README.md and docs/*.md must
 *    equal the package.json version. `--fix` rewrites them (release step).
 * 2. Every backticked path under a repo top-level resource directory must exist,
 *    except the explicit allowlist below.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { DEFAULT_REPO } from "./lib/tlh-install-utils.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PATH_ROOTS = [
  "extensions",
  "scripts",
  "config",
  "tests",
  "agents",
  "skills",
  "prompts",
  "docs",
];

/** Runtime, upstream, or placeholder paths that are intentionally not in the repo. */
export const PATH_ALLOWLIST = new Set(["extensions/types.ts"]);

/** Files whose backticked paths are upstream Pi paths . */
export const PATH_EXEMPT_FILES = new Set(["docs/upstream-sync-inventory.md"]);

/** Current-facing docs only; CHANGELOG, agent prompts, and vendored skills are historical or out of scope. */
const SCOPE_RE = /^(?:[^/]+\.md|docs\/[^/]+\.md)$/;
const HISTORICAL = new Set(["CHANGELOG.md"]);

const SEMVER = String.raw`\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?`;
const RELEASE_PREFIX = `https://github.com/${DEFAULT_REPO}/releases/download/v`;
const URL_RE = new RegExp(`${RegExp.escape(RELEASE_PREFIX)}(${SEMVER})/`, "g");
const LABEL_RE = new RegExp(String.raw`\bTLH v(${SEMVER})\b`, "g");
const PATH_RE = new RegExp(`\`((?:${PATH_ROOTS.join("|")})/[^\`\\s]*)\``, "g");

export function findDrift({ files, version, exists }) {
  const problems = [];
  for (const [file, text] of files) {
    const urlScope = file === "README.md" || /^docs\/[^/]+\.md$/.test(file);
    text.split(/\r?\n/).forEach((line, index) => {
      const at = `${file}:${index + 1}`;
      if (urlScope) {
        for (const m of [...line.matchAll(URL_RE), ...line.matchAll(LABEL_RE)]) {
          if (m[1] !== version)
            problems.push(`${at}: release URL/label v${m[1]} != package version v${version}`);
        }
      }
      if (PATH_EXEMPT_FILES.has(file)) return;
      for (const m of line.matchAll(PATH_RE)) {
        const path = m[1].replace(/(?:[#:].*)?$/, "").replace(/[.,;]+$/, "");
        if (/[*<>{}$]|\.\.\./.test(path) || PATH_ALLOWLIST.has(path)) continue;
        if (!exists(path)) problems.push(`${at}: referenced path does not exist: ${path}`);
      }
    });
  }
  return problems;
}

export function fixReleaseReferences(text, version) {
  return text.replace(URL_RE, `${RELEASE_PREFIX}${version}/`).replace(LABEL_RE, `TLH v${version}`);
}

function main() {
  const version = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")).version;
  const tracked = execFileSync("git", ["ls-files", "-z", "--", "*.md"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split("\0")
    .filter((f) => SCOPE_RE.test(f) && !HISTORICAL.has(f) && existsSync(resolve(ROOT, f)));
  if (process.argv.includes("--fix")) {
    for (const f of tracked) {
      if (f !== "README.md" && !/^docs\/[^/]+\.md$/.test(f)) continue;
      const text = readFileSync(resolve(ROOT, f), "utf8");
      const next = fixReleaseReferences(text, version);
      if (next !== text) writeFileSync(resolve(ROOT, f), next);
    }
  }
  const files = tracked.map((f) => [f, readFileSync(resolve(ROOT, f), "utf8")]);
  const problems = findDrift({ files, version, exists: (p) => existsSync(resolve(ROOT, p)) });
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    console.error(`\n${problems.length} doc drift problem(s).`);
    process.exit(1);
  }
  console.log("Doc drift check passed.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
