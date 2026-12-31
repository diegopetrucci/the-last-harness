#!/usr/bin/env node
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  watch,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  buildChildEnv,
  buildTestCommandArgs,
  findInheritedSelectionFilter,
  parseTapSummary,
  suiteConfigs,
  validateTapSummary,
} from "./run-subagents-tests.mjs";
import {
  decoyHomeArgs,
  repoRoot,
  runGuardedCommands,
  signalExitCode,
} from "./run-test-tmpdir-guard.mjs";
import { liveReporterArgs } from "./live-test-reporter.mjs";
import { testConcurrencyArgs } from "./test-concurrency.mjs";

function selectFiles(paths) {
  if (!paths.length) throw new Error("Specify at least one test file (see VALIDATING.md).");
  const root = [];
  const subagents = [];
  for (const file of new Set(paths.map((path) => resolve(repoRoot, path)))) {
    const name = relative(repoRoot, file);
    const isRoot = name.startsWith(`tests${sep}`) && name.endsWith(".test.mjs");
    const isSubagent =
      name.endsWith(".test.ts") &&
      Object.values(suiteConfigs).some(({ directory }) => directory === dirname(file));
    if (
      (!isRoot && !isSubagent) ||
      /[?*[\]{}]/u.test(name) ||
      !existsSync(file) ||
      !statSync(file).isFile() ||
      realpathSync(file) !== file
    ) {
      throw new Error(`Expected an exact root or subagent test file: ${name}`);
    }
    (isRoot ? root : subagents).push(file);
  }
  return { root, subagents };
}

function checkResults(reports, files) {
  const totals = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  let wrappers = 0;
  for (const path of reports) {
    const output = readFileSync(path, "utf8");
    const summary = parseTapSummary(output);
    for (const key of Object.keys(totals)) totals[key] += summary[key];
    // Node reports a passing file wrapper for an empty file or a pattern miss.
    // Only the latter reliably has a 1..0 plan. We pass exact absolute paths.
    for (const [, name] of output.matchAll(/^ok \d+ - (.+)$/gmu)) {
      if (files.includes(name)) wrappers++;
    }
  }
  const selectedTests = totals.tests - wrappers;
  validateTapSummary("focus", totals, {
    diagnostic: true,
    selectedTests,
    selectedPasses: totals.pass - wrappers,
  });
  return selectedTests;
}

async function runOnce(paths, pattern) {
  const { root, subagents } = selectFiles(paths);
  const files = [...root, ...subagents];
  const filter = pattern ? ` (name pattern ${JSON.stringify(pattern)})` : "";
  console.log(
    `[test:focus] Diagnostic only${filter} — ${files.map((f) => relative(repoRoot, f)).join(", ")}`,
  );
  const dir = mkdtempSync(join(tmpdir(), "tlh-focus-"));
  const reports = [];
  let canRemove = true;
  try {
    const agent = join(dir, "agent");
    mkdirSync(agent);
    const env = buildChildEnv({ ...process.env, HOME: dir, USERPROFILE: dir }, agent);
    const options = (name) => {
      const report = join(dir, `${name}.tap`);
      reports.push(report);
      return [...liveReporterArgs(report), ...(pattern ? [`--test-name-pattern=${pattern}`] : [])];
    };
    const commands = [];
    if (root.length) {
      commands.push([
        process.execPath,
        ...decoyHomeArgs,
        "--test",
        "--test-reporter=tap",
        ...testConcurrencyArgs({ env }),
        ...options("root"),
        ...root,
      ]);
    }
    if (subagents.length) {
      commands.push([
        process.execPath,
        ...buildTestCommandArgs({
          options: options("subagents"),
          files: subagents,
          env,
        }),
      ]);
    }
    const { exitCode, treeCleanupComplete } = await runGuardedCommands(commands, { env });
    if (!treeCleanupComplete) {
      canRemove = false;
      throw new Error(`Incomplete test teardown. Retaining ${dir} and stopping.`);
    }
    if (exitCode === 0) {
      try {
        const passed = checkResults(reports, files);
        console.log(`[test:focus] ${passed}/${passed} selected tests passed`);
        return 0;
      } catch (error) {
        console.error(`[test:focus] ${error.message}`);
      }
    }
    for (const path of reports) if (existsSync(path)) process.stdout.write(readFileSync(path));
    return exitCode || 1;
  } finally {
    if (canRemove) rmSync(dir, { recursive: true, force: true });
  }
}

// Watch directories so editor renames work. Coalesce saves during a run and
// start the next guard only after the previous process tree has been drained.
async function watchEdits(run) {
  const watchers = [];
  let dirty = true;
  let wake;
  let stopped;
  let timer;
  function changed(_event, name) {
    if (name && !/\.(?:[cm]?[jt]s|json)$/u.test(name)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      dirty = true;
      wake?.();
    }, 100);
  }
  function stop(signal) {
    stopped = signalExitCode(signal);
    wake?.();
  }
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  try {
    for (const signal of signals) process.on(signal, stop);
    for (const dir of ["tests", "scripts", "extensions"]) {
      const watcher = watch(join(repoRoot, dir), { recursive: true }, changed);
      watchers.push(watcher);
      watcher.on("error", (error) => {
        console.error(error.message);
        stopped = 1;
        wake?.();
      });
    }
    while (!stopped) {
      if (!dirty)
        await new Promise((resolve) => {
          wake = resolve;
        });
      if (stopped) break;
      dirty = false;
      const status = await run();
      if (!stopped) console.log(`[test:focus] Exit ${status}. Watching for changes...`);
    }
    return stopped;
  } finally {
    clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
    for (const signal of signals) process.off(signal, stop);
  }
}

export async function main(args = process.argv.slice(2)) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        watch: { type: "boolean" },
        "test-name-pattern": { type: "string", multiple: true },
      },
    });
    const patterns = values["test-name-pattern"];
    if (patterns && (patterns.length !== 1 || !patterns[0])) {
      throw new Error("Specify --test-name-pattern once with a non-empty pattern.");
    }
    const inherited = findInheritedSelectionFilter(process.env.NODE_OPTIONS, [
      "--test-shard",
      "--test-isolation",
      "--experimental-test-isolation",
      "--test-reporter",
      "--test-reporter-destination",
    ]);
    if (inherited) throw new Error(`Remove ${inherited} from NODE_OPTIONS before focusing tests.`);
    const run = () => runOnce(positionals, patterns?.[0]);
    return values.watch ? await watchEdits(run) : await run();
  } catch (error) {
    console.error(`[test:focus] ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
