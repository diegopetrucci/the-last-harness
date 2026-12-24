import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

export function visitSource(path, source, check) {
  function visit(node) {
    check(node);
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest));
}

export function primaryRestatements(root, restatedName, extraPaths = []) {
  const patterns = [
    "extensions/the-last-harness*.{ts,mjs}",
    "extensions/the-last-harness/**/*.{ts,mjs}",
    ...extraPaths,
  ];
  const hits = [];
  for (const path of globSync(patterns, { cwd: root })) {
    if (path.endsWith(".d.ts")) continue;
    visitSource(path, readFileSync(join(root, path), "utf8"), (node) => {
      const name = restatedName(node);
      if (name) hits.push(`${path} restates ${name}`);
    });
  }
  return hits;
}

export function writePrimaryScanFixture(root, source) {
  const dir = join("extensions", "the-last-harness", "nested");
  mkdirSync(join(root, dir), { recursive: true });
  mkdirSync(join(root, "tests"));
  const targets = [
    join("extensions", "the-last-harness-primary-tools.mjs"),
    join(dir, "consumer.mjs"),
    join(dir, "consumer.ts"),
  ];
  const ignored = [
    join(dir, "consumer.d.ts"),
    join(dir, "consumer.js"),
    join("tests", "fixture.ts"),
  ];
  for (const path of [...targets, ...ignored]) writeFileSync(join(root, path), source);
  return targets;
}
