import assert from "node:assert/strict";
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import ts from "typescript";

import { makeTempDir } from "./test-fixture-helpers.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const jiti = createJiti(import.meta.url);
const shared = await jiti.import("../extensions/shared/thinking-levels.ts");
const constants = await jiti.import("../extensions/the-last-harness/constants.ts");
const modelInfo = await jiti.import("../extensions/subagents/src/shared/model-info.ts");

function sourceFile(path, source) {
  return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
}

function thinkingLevelUnionMembers(path, source) {
  const members = [];
  function visit(node) {
    if (
      ts.isTypeAliasDeclaration(node) &&
      node.name.text === "ThinkingLevel" &&
      ts.isUnionTypeNode(node.type)
    ) {
      for (const member of node.type.types) {
        if (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal)) {
          members.push(member.literal.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile(path, source));
  return members;
}

function restatedThinkingLevelArrays(root) {
  const levels = [...shared.THINKING_LEVELS];
  const hits = [];
  const patterns = ["extensions/the-last-harness.ts", "extensions/the-last-harness/**/*.ts"];

  for (const pattern of patterns) {
    for (const path of globSync(pattern, { cwd: root })) {
      if (path.endsWith(".d.ts")) continue;
      const source = readFileSync(join(root, path), "utf8");
      if (!levels.every((level) => source.includes(`"${level}"`))) continue;
      function visit(node) {
        if (ts.isArrayLiteralExpression(node)) {
          const values = node.elements
            .filter((element) => ts.isStringLiteralLike(element))
            .map((element) => element.text);
          if (
            values.length === levels.length &&
            values.every((value, index) => value === levels[index])
          ) {
            hits.push(`${path} restates THINKING_LEVELS`);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(sourceFile(path, source));
    }
  }
  return hits;
}

test("primary and subagent runtimes share the same thinking levels", () => {
  assert.deepEqual([...shared.THINKING_LEVELS], [...modelInfo.THINKING_LEVELS]);
  assert.deepEqual([...constants.THINKING_LEVELS], [...shared.THINKING_LEVELS]);

  const typesPath = "extensions/the-last-harness/types.ts";
  assert.deepEqual(
    thinkingLevelUnionMembers(typesPath, readFileSync(join(repoRoot, typesPath), "utf8")),
    [...shared.THINKING_LEVELS],
    `${typesPath} ThinkingLevel union drifted from extensions/shared/thinking-levels.ts`,
  );
});

test("primary consumers import shared thinking levels instead of restating them", () => {
  const hits = restatedThinkingLevelArrays(repoRoot);
  assert.deepEqual(
    hits,
    [],
    ["Import THINKING_LEVELS from extensions/shared/thinking-levels.ts.", ...hits].join("\n"),
  );
});

test("thinking-level guard finds new nested primary arrays and skips generated files and fixtures", (t) => {
  const root = makeTempDir("tlh-thinking-levels-guard-", t);
  const dir = join(root, "extensions", "the-last-harness", "nested");
  mkdirSync(dir, { recursive: true });
  const source = `const levels = ${JSON.stringify([...shared.THINKING_LEVELS])};\n`;
  writeFileSync(join(dir, "consumer.ts"), source);
  writeFileSync(join(dir, "consumer.js"), source);
  writeFileSync(
    join(dir, "other.ts"),
    `// ${JSON.stringify([...shared.THINKING_LEVELS])}\nconst levels = ["off", "minimal"];\n`,
  );
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "tests", "fixture.ts"), source);

  assert.deepEqual(restatedThinkingLevelArrays(root), [
    `${join("extensions", "the-last-harness", "nested", "consumer.ts")} restates THINKING_LEVELS`,
  ]);
});
