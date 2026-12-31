#!/usr/bin/env node
// Diagnostic only. Nothing here participates in validate:changed or CI selection.
import { globSync, lstatSync, readFileSync } from "node:fs";
import { join, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { main as focus } from "./run-focused-tests.mjs";
import { suiteConfigs } from "./run-subagents-tests.mjs";
import { repoRoot } from "./run-test-tmpdir-guard.mjs";
import { runCommand, runContributorValidation } from "./run-validation.mjs";
import { isDocsPath, listChangedFiles, selectPlan } from "./validate-changed.mjs";

const subagents = "extensions/subagents/test/";
function isTest(path) {
  return (
    (path.startsWith("tests/") && path.endsWith(".test.mjs")) ||
    (path.endsWith(".test.ts") &&
      Object.keys(suiteConfigs).some((suite) => posix.dirname(path) === subagents + suite))
  );
}

function isRuntime(path) {
  return (
    (path.startsWith("extensions/") && !path.startsWith(subagents)) ||
    /^scripts\/(?:lib\/|tlh-|merge-)/u.test(path)
  );
}

function unsupported(path) {
  if (/^(?:agents|prompts|skills)\//u.test(path)) return "product content";
  if (/(?:loader|preload|decoy-home|isolate-temp-root)\.[cm]?[jt]s$/u.test(path))
    return "shared loader or preload";
  if (!/\.[cm]?[jt]s$/u.test(path) || path.endsWith(".d.ts"))
    return "configuration or unmodelled file";
  if (!isRuntime(path) && !path.startsWith("tests/") && !path.startsWith(subagents))
    return "tooling or unknown dependency";
}

// Literal paths cover static imports, re-exports, import(), Jiti, URL and spawn
// arguments. Keep bare filenames too for join(dir, "helper.mjs"). Never load
// changed modules while planning.
function reverseReferences(cwd) {
  const edges = new Map();
  function add(target, consumer) {
    if (!edges.has(target)) edges.set(target, new Set());
    edges.get(target).add(consumer);
  }
  const sources = new Set(
    globSync("{tests,extensions,scripts}/**/*.{mjs,js,cjs,ts,mts,cts}", { cwd })
      .map((name) => name.split(sep).join("/"))
      .sort(),
  );
  for (const file of sources) {
    if (!lstatSync(join(cwd, file)).isFile()) continue;
    const source = readFileSync(join(cwd, file), "utf8");
    for (const [, ref] of source.matchAll(/["'`}]([\w./-]+\.[cm]?[jt]s)(?=["'`?#])/gu)) {
      const target = ref.startsWith(".") ? posix.join(posix.dirname(file), ref) : ref;
      // A suffix in a template or path fragment may lack its directory.
      add(sources.has(target) || sources.has(twin(target)) ? target : posix.basename(target), file);
    }
  }
  return edges;
}

// Node's .js -> .ts loader and generated outputs give one module two names.
function twin(path) {
  return path.replace(/([jt])s$/u, (_, kind) => (kind === "j" ? "ts" : "js"));
}

// Directory scans have no literal edge to the changed file. Add them on top
// of traced tests, never as the only evidence that a helper is covered.
function discoveredBy(path) {
  const scans = [];
  if (path.startsWith("tests/") && path.endsWith(".mjs"))
    scans.push("tests/the-last-harness-bundled-model-default-restatement.test.mjs");
  if (path.startsWith("extensions/") && isRuntime(path)) {
    scans.push("tests/package-runtime-smoke.test.mjs");
    if (path.startsWith("extensions/the-last-harness"))
      scans.push("tests/support/primary-source-scan.mjs");
  }
  if (path.startsWith("scripts/")) scans.push("tests/tlh-wrapper-program-resume-test-helpers.mjs");
  return scans;
}

function trace(path, edges, selected, via = []) {
  // Map iteration visits new entries once, even for cyclic imports.
  const queue = new Map([[path, [...via, path]]]);
  let found = false;
  for (const [file, chain] of queue) {
    if (isTest(file)) {
      found = true;
      if (!selected.has(file) || selected.get(file).length > chain.length)
        selected.set(file, chain);
    }
    for (const alias of [file, twin(file)]) {
      for (const key of [alias, posix.basename(alias)]) {
        for (const consumer of edges.get(key) ?? []) {
          if (!queue.has(consumer)) {
            const prefix = alias === file ? chain : [...chain, alias];
            queue.set(consumer, [...prefix, consumer]);
          }
        }
      }
    }
  }
  return found;
}

export function planChangedTests({ cwd = repoRoot, listChanged = listChangedFiles } = {}) {
  const full = (reason) => ({ mode: "full", reason });
  try {
    const changed = listChanged({ cwd });
    if (!changed.length) return full("no changed files");
    const docs = changed.filter((path) => isDocsPath(path) && !path.endsWith(".sh"));
    const paths = changed.filter((path) => !docs.includes(path));
    if (!paths.length) return { mode: "docs" };
    for (const path of paths) {
      const reason = unsupported(path);
      if (reason) return full(`${reason}: ${path}`);
      if (!lstatSync(join(cwd, path), { throwIfNoEntry: false })?.isFile())
        return full(`missing or non-regular file: ${path}`);
    }

    const selected = new Map();
    if (docs.length) {
      const plan = selectPlan({ cwd, listChanged: () => docs });
      if (plan.mode === "full") return full(plan.reason);
      for (const test of plan.tests) selected.set(test, [docs.join(", "), "docs selector", test]);
    }
    const edges = reverseReferences(cwd);
    for (const path of paths) {
      if (!trace(path, edges, selected)) return full(`no test traced to ${path}`);
    }
    const scanned = new Set();
    for (const path of paths) {
      for (const scanner of discoveredBy(path)) {
        if (scanned.has(scanner)) continue;
        scanned.add(scanner);
        if (!lstatSync(join(cwd, scanner), { throwIfNoEntry: false })) continue;
        if (isTest(scanner)) {
          if (!selected.has(scanner)) selected.set(scanner, [path, "directory scan", scanner]);
          continue;
        }
        if (!trace(scanner, edges, selected, [path, "directory scan"]))
          return full(`unresolved directory scan: ${scanner}`);
      }
    }
    return { mode: "focus", checkRuntime: paths.some(isRuntime), selected };
  } catch (error) {
    return full(`cannot determine changed tests: ${error.message}`);
  }
}

export async function main(
  args,
  {
    cwd,
    listChanged,
    runFocus = focus,
    runFull = runContributorValidation,
    run = runCommand,
    log = console.log,
  } = {},
) {
  const { values } = parseArgs({ args, options: { print: { type: "boolean" } } });
  const plan = planChangedTests({ cwd, listChanged });
  log("[test:changed] Diagnostic only. Run npm run validate:changed before handoff.");
  if (plan.mode === "docs") {
    log("Docs only. Use npm run validate:changed.");
    return values.print ? 0 : run(["npm", "run", "validate:changed"]);
  }
  if (plan.mode === "full") {
    log(`Full validation: ${plan.reason}`);
    return values.print ? 0 : runFull();
  }
  const files = [...plan.selected.keys()].sort();
  if (plan.checkRuntime)
    log("Runtime changed. Check generated mirrors with npm run check:runtime first.");
  for (const file of files) log(`  ${plan.selected.get(file).join(" -> ")}`);
  if (values.print) return 0;
  if (plan.checkRuntime) {
    const status = run(["npm", "run", "check:runtime"]);
    if (status !== 0) return status;
  }
  return runFocus(files);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`[test:changed] ${error.message}`);
    process.exitCode = 2;
  }
}
