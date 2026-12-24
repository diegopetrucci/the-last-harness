import assert from "node:assert/strict";
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import ts from "typescript";

import { makeTempDir } from "./test-fixture-helpers.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const jiti = createJiti(import.meta.url);
const shared = await jiti.import("../extensions/shared/model-context-window-policy-keys.ts");

const KEY_EXPORTS = Object.freeze([
  "MODEL_CONTEXT_WINDOW_POLICY_KEY_NAME",
  "MODEL_CONTEXT_WINDOW_POLICY_STATE_KEY_NAME",
]);

function sourceFile(path, source) {
  return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
}

function symbolForStringLiterals(path, source) {
  const keys = [];
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "Symbol" &&
      node.expression.name.text === "for" &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      keys.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile(path, source));
  return keys;
}

function keyRestatements(root) {
  const names = KEY_EXPORTS.map((name) => shared[name]);
  const hits = [];
  const patterns = [
    "extensions/the-last-harness.ts",
    "extensions/the-last-harness/**/*.ts",
    "tests/the-last-harness-context-cap.test.mjs",
  ];

  for (const pattern of patterns) {
    for (const path of globSync(pattern, { cwd: root })) {
      if (path.endsWith(".d.ts")) continue;
      const source = readFileSync(join(root, path), "utf8");
      if (!names.some((name) => source.includes(name))) continue;
      function visit(node) {
        if (ts.isStringLiteralLike(node) && names.includes(node.text)) {
          hits.push(`${path} restates ${node.text}`);
        }
        ts.forEachChild(node, visit);
      }
      visit(sourceFile(path, source));
    }
  }
  return hits;
}

test("context-cap policy keys stay aligned with the subagent model-info handoff", () => {
  for (const exportName of KEY_EXPORTS) {
    assert.equal(
      typeof shared[exportName],
      "string",
      `extensions/shared/model-context-window-policy-keys.ts must export ${exportName}`,
    );
  }

  const modelInfoPath = "extensions/subagents/src/shared/model-info.ts";
  const modelInfoKeys = symbolForStringLiterals(
    modelInfoPath,
    readFileSync(join(repoRoot, modelInfoPath), "utf8"),
  );
  for (const exportName of KEY_EXPORTS) {
    assert.ok(
      modelInfoKeys.includes(shared[exportName]),
      `${exportName} drifted: ${modelInfoPath} must keep Symbol.for(${JSON.stringify(shared[exportName])})`,
    );
  }
});

test("primary consumers import shared context-window policy key names instead of restating them", () => {
  const hits = keyRestatements(repoRoot);
  assert.deepEqual(
    hits,
    [],
    [
      "Import context-window policy key names from extensions/shared/model-context-window-policy-keys.ts.",
      ...hits,
    ].join("\n"),
  );
});

test("policy-key guard finds new nested primary literals and skips generated files and fixtures", (t) => {
  const root = makeTempDir("tlh-context-policy-key-guard-", t);
  const dir = join(root, "extensions", "the-last-harness", "nested");
  mkdirSync(dir, { recursive: true });
  const keyName = shared.MODEL_CONTEXT_WINDOW_POLICY_KEY_NAME;
  const source = `const key = Symbol.for("${keyName}");\n`;
  writeFileSync(join(dir, "consumer.ts"), source);
  writeFileSync(join(dir, "consumer.js"), source);
  writeFileSync(join(dir, "other.ts"), `// "${keyName}"\nconst name = "${keyName}-other";`);
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "tests", "fixture.ts"), source);

  assert.deepEqual(keyRestatements(root), [
    `${join("extensions", "the-last-harness", "nested", "consumer.ts")} restates ${keyName}`,
  ]);
});
