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
const shared = await jiti.import("../extensions/shared/thinking-levels.ts");
const constants = await jiti.import("../extensions/the-last-harness/constants.ts");
const modelInfo = await jiti.import("../extensions/subagents/src/shared/model-info.ts");

function thinkingLevelUnionMembers(path, source) {
  const members = [];
  visitSource(path, source, (node) => {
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
  });
  return members;
}

function restatedThinkingLevelArrays(root) {
  const levels = [...shared.THINKING_LEVELS];
  return primaryRestatements(root, (node) => {
    if (!ts.isArrayLiteralExpression(node)) return;
    const values = node.elements.filter(ts.isStringLiteralLike).map((element) => element.text);
    if (
      values.length === levels.length &&
      values.every((value, index) => value === levels[index])
    ) {
      return "THINKING_LEVELS";
    }
  });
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

test("thinking-level guard covers TS and MJS arrays regardless of quoting", (t) => {
  const root = makeTempDir("tlh-thinking-levels-guard-", t);
  const source = `const levels = ${JSON.stringify([...shared.THINKING_LEVELS])};\n`;
  const targets = writePrimaryScanFixture(root, source);
  writeFileSync(
    join(root, "extensions", "the-last-harness", "other.ts"),
    `// ${JSON.stringify([...shared.THINKING_LEVELS])}\nconst levels = ["off", "minimal"];\n`,
  );

  const singleQuoted = join("extensions", "the-last-harness.ts");
  writeFileSync(join(root, singleQuoted), source.replaceAll('"', "'"));
  targets.push(singleQuoted);
  assert.deepEqual(
    restatedThinkingLevelArrays(root).sort(),
    targets.map((path) => `${path} restates THINKING_LEVELS`).sort(),
  );
});
