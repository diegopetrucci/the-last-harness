import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const repoRoot = resolve(import.meta.dirname, "..");
const packageJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));

test("npm run lint fails on unused eslint-disable directives", (t) => {
  assert.match(packageJson.scripts.lint, /--report-unused-disable-directives-severity=error/);

  const fixtureRoot = mkdtempSync(join(tmpdir(), "tlh-unused-disable-"));
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  const unusedPath = join(fixtureRoot, "unused.ts");
  const cleanPath = join(fixtureRoot, "clean.ts");
  writeFileSync(
    unusedPath,
    "// eslint-disable-next-line no-unused-vars\nexport const value = 1;\n",
  );
  writeFileSync(cleanPath, "export const value = 1;\n");

  const result = spawnSync(
    join(repoRoot, "node_modules/.bin/oxlint"),
    [
      "--config",
      join(repoRoot, ".oxlintrc.json"),
      "--deny-warnings",
      "--report-unused-disable-directives-severity=error",
      "--format",
      "json",
      unusedPath,
      cleanPath,
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );

  assert.equal(result.error, undefined, result.error?.message);
  assert.notEqual(result.status, 0, result.stdout || result.stderr);
  const report = JSON.parse(result.stdout);
  const unused = report.diagnostics.filter((diagnostic) =>
    diagnostic.filename.endsWith("unused.ts"),
  );
  const clean = report.diagnostics.filter((diagnostic) => diagnostic.filename.endsWith("clean.ts"));
  assert.equal(clean.length, 0);
  assert.ok(
    unused.some((diagnostic) => diagnostic.message.includes("Unused eslint-disable directive")),
    JSON.stringify(unused),
  );
});
