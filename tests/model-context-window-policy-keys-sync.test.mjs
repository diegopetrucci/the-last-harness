import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import ts from "typescript";

import {
  primaryRestatements,
  visitSource,
  writePrimaryScanFixture,
} from "./support/primary-source-scan.mjs";
import { makeTempDir } from "./test-fixture-helpers.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const jiti = createJiti(import.meta.url);
const shared = await jiti.import("../extensions/shared/model-context-window-policy-keys.ts");

const KEY_EXPORTS = Object.freeze([
  "MODEL_CONTEXT_WINDOW_POLICY_KEY_NAME",
  "MODEL_CONTEXT_WINDOW_POLICY_STATE_KEY_NAME",
]);

function symbolForStringLiterals(path, source) {
  const keys = [];
  visitSource(path, source, (node) => {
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
  });
  return keys;
}

function keyRestatements(root) {
  const names = KEY_EXPORTS.map((name) => shared[name]);
  return primaryRestatements(
    root,
    (node) => {
      if (ts.isStringLiteralLike(node) && names.includes(node.text)) return node.text;
    },
    ["tests/the-last-harness-context-cap.test.mjs"],
  );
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

test("policy-key guard covers primary TS and MJS files but skips generated files and fixtures", (t) => {
  const root = makeTempDir("tlh-context-policy-key-guard-", t);
  const keyName = shared.MODEL_CONTEXT_WINDOW_POLICY_KEY_NAME;
  const source = `const key = Symbol.for("${keyName}");\n`;
  const targets = writePrimaryScanFixture(root, source);
  writeFileSync(
    join(root, "extensions", "the-last-harness", "other.ts"),
    `// "${keyName}"\nconst name = "${keyName}-other";`,
  );

  const contextTest = join("tests", "the-last-harness-context-cap.test.mjs");
  writeFileSync(join(root, contextTest), source);
  targets.push(contextTest);
  assert.deepEqual(
    keyRestatements(root).sort(),
    targets.map((path) => `${path} restates ${keyName}`).sort(),
  );
});
