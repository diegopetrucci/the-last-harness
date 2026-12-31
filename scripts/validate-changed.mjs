#!/usr/bin/env node
/**
 * `npm run validate:changed`: a reduced validation plan for diffs that only
 * touch docs or tests/, and full contributor validation for everything else.
 * Every doubtful case answers "full". VALIDATING.md owns the description.
 */

import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { runWithTmpdirGuard } from "./run-test-tmpdir-guard.mjs";
import { runCommand, runContributorValidation } from "./run-validation.mjs";
import { projectSequentialChecks } from "./validation-checks.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), "..");

export const REDUCED_SKIPPED_CHECK_IDS = Object.freeze([
  "check-installer-smoke",
  "typecheck-runtime",
  "check-runtime",
  "lint-sh",
]);

// agents/, prompts/ and skills/ Markdown is product code, so it is not listed here.
export function isDocsPath(path) {
  return /^(?:docs|release-notes|\.gnosis)\//.test(path) || /^[^/]+\.md$/.test(path);
}

/**
 * Files changed since the merge-base with `baseRef`: committed, staged,
 * unstaged and untracked. --no-renames keeps both sides of a rename.
 *
 * @returns {string[]} sorted repo-relative paths
 */
export function listChangedFiles({ cwd = repoRoot, baseRef = "origin/main" } = {}) {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  const base = git("merge-base", "HEAD", baseRef).trim();
  const diff = (...args) => git("diff", "--no-renames", "--name-only", "-z", ...args, "--");
  const output = [
    diff(base, "HEAD"),
    diff("--cached"),
    diff(),
    git("ls-files", "--others", "--exclude-standard", "-z"),
  ].join("");
  return [...new Set(output.split("\0").filter(Boolean))].sort();
}

/**
 * Find the root tests affected by changed tests/ files and docs. A file refers
 * to another when it imports it, or when its source contains its file name
 * (spawned helpers, docs read by tests). References are followed until they
 * reach *.test.mjs files.
 *
 * @returns {{ tests: string[] } | { fullReason: string }}
 */
function selectTests(cwd, paths) {
  const sources = new Map(
    globSync("tests/**/*.{mjs,js,cjs,ts,mts}", { cwd }).map((file) => {
      const path = file.split(sep).join("/");
      return [path, readFileSync(join(cwd, path), "utf8")];
    }),
  );
  const imports = new Map(
    [...sources].map(([file, source]) => [
      file,
      new Set(
        [...source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)].map(
          ([, specifier]) => posix.join(posix.dirname(file), specifier),
        ),
      ),
    ]),
  );
  const importers = (target) => [...imports].filter(([, set]) => set.has(target)).map(([f]) => f);
  const namers = (target) => {
    const name = basename(target).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(?<![\\w.-])${name}(?![\\w-])`);
    return [...sources]
      .filter(([file, source]) => file !== target && pattern.test(source))
      .map(([file]) => file);
  };
  const referrers = (target) => [...new Set([...importers(target), ...namers(target)])];
  const isTest = (file) => file.endsWith(".test.mjs") && sources.has(file);

  const queue = [];
  for (const path of paths) {
    if (path.startsWith("tests/")) {
      if (!existsSync(join(cwd, path))) return { fullReason: `deleted tests/ file: ${path}` };
      if (!isTest(path) && importers(path).length === 0) {
        return { fullReason: `no discoverable importer of changed helper: ${path}` };
      }
      queue.push(path);
    } else {
      queue.push(...namers(path));
    }
  }

  const seen = new Set();
  const tests = new Set();
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const next = referrers(file);
    if (isTest(file)) tests.add(file);
    else if (next.length === 0) {
      return { fullReason: `cannot tell which tests use helper: ${file}` };
    }
    queue.push(...next);
  }
  return { tests: [...tests].sort() };
}

/**
 * @returns {{ mode: "full"; reason: string; paths: string[] }
 *   | { mode: "reduced"; reason: string; paths: string[]; tests: string[] }}
 */
export function selectPlan({ cwd = repoRoot, baseRef, listChanged = listChangedFiles } = {}) {
  let paths = [];
  const full = (reason) => ({ mode: "full", reason, paths });
  try {
    paths = listChanged({ cwd, baseRef });
    if (paths.length === 0) return full("no changed files found");
    const shell = paths.find((path) => path.endsWith(".sh"));
    if (shell) return full(`lint:sh covers every shell script: ${shell}`);
    const other = paths.find((path) => !isDocsPath(path) && !path.startsWith("tests/"));
    if (other) return full(`neither docs-only nor under tests/: ${other}`);
    const selection = selectTests(cwd, paths);
    if ("fullReason" in selection) return full(selection.fullReason);
    const reason = "every changed path is docs-only or under tests/";
    return { mode: "reduced", reason, paths, tests: selection.tests };
  } catch (error) {
    return full(`could not determine the changes: ${error.message.trim()}`);
  }
}

/** @returns {Promise<number>} exit code */
export async function main({
  cwd = repoRoot,
  baseRef,
  listChanged,
  run = runCommand,
  runTests = runWithTmpdirGuard,
  runFull = runContributorValidation,
  log = console.log,
} = {}) {
  const plan = selectPlan({ cwd, baseRef, listChanged });
  log(`validate:changed: ${plan.mode} plan (${plan.reason})`);
  if (plan.mode === "full") return runFull();

  log(`Changed files:\n${plan.paths.map((path) => `  ${path}`).join("\n")}`);
  log(
    plan.tests.length > 0
      ? `Selected root tests:\n${plan.tests.map((path) => `  ${path}`).join("\n")}`
      : "No relevant root tests; skipping the test step.",
  );
  for (const check of projectSequentialChecks()) {
    if (REDUCED_SKIPPED_CHECK_IDS.includes(check.id)) continue;
    const status = run(check.argv);
    if (status !== 0) return status;
  }
  if (plan.tests.length === 0) return 0;
  return runTests({ dot: true, testFiles: plan.tests, skipSubagentSuites: true });
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  process.exitCode = await main();
}
