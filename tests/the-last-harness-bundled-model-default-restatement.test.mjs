import assert from "node:assert/strict";
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import ts from "typescript";

import { currentPackagedModelIds } from "./support/bundled-agent-defaults.mjs";
import { makeTempDir } from "./test-fixture-helpers.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function restatedPackagedModelIds(source, ids) {
  return ids.filter((id) => {
    const pattern = new RegExp(`(?<![A-Za-z0-9._-])${escapeRegExp(id)}(?![A-Za-z0-9._-])`);
    return pattern.test(source);
  });
}

function modelRestatements(root, ids) {
  const sources = new Map();
  const consumers = new Set();
  for (const path of globSync("tests/**/*.mjs", { cwd: root })) {
    const source = readFileSync(join(root, path), "utf8");
    sources.set(path, source);
    const readsFrontmatter =
      source.includes("tlhModelDefaults") &&
      /\b(?:loadPrimaryAgents|loadSubagentMetadata)\s*\(/.test(source);
    if (!readsFrontmatter && !source.includes("bundled-agent-defaults.mjs")) continue;
    const { importedFiles } = ts.preProcessFile(source);
    if (
      !readsFrontmatter &&
      !importedFiles.some(({ fileName }) => fileName.endsWith("/bundled-agent-defaults.mjs"))
    )
      continue;
    consumers.add(path);
    for (const { fileName } of importedFiles) {
      if (fileName.startsWith(".")) consumers.add(join(dirname(path), fileName));
    }
  }

  const hits = [];
  for (const relativePath of consumers) {
    const source = sources.get(relativePath);
    if (!source) continue;
    for (const id of restatedPackagedModelIds(source, ids)) {
      hits.push(`${relativePath} restates current packaged model ID ${id}`);
    }
  }

  return hits;
}

test("tests that consume packaged model defaults do not restate current packaged model IDs", () => {
  const ids = currentPackagedModelIds();
  assert.ok(ids.length > 0, "packaged agents must declare model IDs in frontmatter");

  const hits = modelRestatements(repoRoot, ids);
  assert.deepEqual(
    hits,
    [],
    [
      "Derive packaged model IDs from agents/**/*.md via tests/support/bundled-agent-defaults.mjs.",
      ...hits,
    ].join("\n"),
  );
});

test("model guard finds new packaged-default tests and their helpers but skips unrelated fixtures", (t) => {
  const root = makeTempDir("tlh-default-guard-", t);
  const dir = join(root, "tests", "nested");
  mkdirSync(dir, { recursive: true });
  const id = "fixture-model";
  writeFileSync(
    join(dir, "consumer.test.mjs"),
    `import { packagedProviderDefault } from "../support/bundled-agent-defaults.mjs";
     import { agent } from "./helper.mjs";
     assert.equal(packagedProviderDefault(agent.name, "provider").ref, "provider/${id}");`,
  );
  writeFileSync(
    join(dir, "helper.mjs"),
    `export const agent = { tlhModelDefaults: [{ id: "${id}" }] };`,
  );
  writeFileSync(
    join(dir, "direct.test.mjs"),
    `assert.equal(loadPrimaryAgents().get("a").tlhModelDefaults[0].id, "${id}");`,
  );
  writeFileSync(
    join(dir, "other.test.mjs"),
    `const fixture = { tlhModelDefaults: [{ id: "${id}" }] };`,
  );

  assert.deepEqual(
    modelRestatements(root, [id]).sort(),
    ["consumer.test.mjs", "direct.test.mjs", "helper.mjs"].map(
      (file) => `${join("tests", "nested", file)} restates current packaged model ID ${id}`,
    ),
  );
});
