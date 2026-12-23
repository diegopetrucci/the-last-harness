import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { bundledProjectMcpJsonSource } from "./support/bundled-pins.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const stubPath = join(repoRoot, "scripts", "lib", "mcp-adapter-cutover.mjs");

test("retired mcp-adapter-cutover stub exits 0 silently for the old --startup-guard argv", () => {
  const result = spawnSync(
    process.execPath,
    [
      stubPath,
      "--startup-guard",
      "--agent-dir",
      join(repoRoot, "does-not-exist"),
      "--defaults",
      join(repoRoot, "config", "default-extensions.json"),
      "--cwd",
      repoRoot,
    ],
    { encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("retired mcp-adapter-cutover stub exits 0 with no arguments", () => {
  const result = spawnSync(process.execPath, [stubPath], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, "");
});

test("bundled defaults drop mcporter and ship project-mcp-json as a non-critical default", () => {
  const defaults = JSON.parse(
    readFileSync(join(repoRoot, "config", "default-extensions.json"), "utf8"),
  );
  assert.equal(
    defaults.some((entry) => entry.id === "mcporter" || /pi-mcp-adapter/.test(entry.source)),
    false,
  );
  const entry = defaults.find((item) => item.id === "project-mcp-json");
  assert.ok(entry, "project-mcp-json must be a bundled default");
  assert.equal(entry.source, bundledProjectMcpJsonSource);
  assert.notEqual(entry.critical, true);
});
