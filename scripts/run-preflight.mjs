#!/usr/bin/env node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LANES, selectLanes } from "./run-ci-validation.mjs";
import { runLanes } from "./run-lane.mjs";

// Two concurrent lanes. In particular, lint and format finish before ShellCheck
// can install its binary into node_modules.
export const preflightLanes = selectLanes(LANES, ["--lanes=lint,pkg"]);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const baseHomeDir = mkdtempSync(join(tmpdir(), "tlh-preflight-"));
  process.once("exit", () => rmSync(baseHomeDir, { recursive: true, force: true }));
  console.log("[preflight] Diagnostic only. Finish with npm run validate:changed.");
  process.exitCode = await runLanes(preflightLanes, { cwd, baseHomeDir });
}
