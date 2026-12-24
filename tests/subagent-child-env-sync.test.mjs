import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import ts from "typescript";

import { primaryRestatements, writePrimaryScanFixture } from "./support/primary-source-scan.mjs";
import { makeTempDir } from "./test-fixture-helpers.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const jiti = createJiti(import.meta.url);
const shared = await jiti.import("../extensions/shared/subagent-child-env.ts");
const piArgs = await jiti.import("../extensions/subagents/src/runs/shared/pi-args.ts");
const safety = await jiti.import("../extensions/the-last-harness-subagent-safety.mjs");

const ENV_EXPORTS = Object.freeze([
  "SUBAGENT_CHILD_ENV",
  "SUBAGENT_CHILD_AGENT_ENV",
  "SUBAGENT_PROJECT_AGENT_GUIDANCE_ENV",
]);

test("primary and subagent runtimes share the same child-session env names", () => {
  for (const exportName of ENV_EXPORTS) {
    assert.equal(
      typeof shared[exportName],
      "string",
      `extensions/shared/subagent-child-env.ts must export ${exportName}`,
    );
    assert.equal(
      shared[exportName],
      piArgs[exportName],
      `${exportName} drifted between extensions/shared/subagent-child-env.ts and extensions/subagents/src/runs/shared/pi-args.ts`,
    );
  }

  assert.equal(
    safety.SUBAGENT_CHILD_ENV,
    shared.SUBAGENT_CHILD_ENV,
    "the-last-harness-subagent-safety.mjs must re-export the shared child env name",
  );
});

function envRestatements(root) {
  const names = ENV_EXPORTS.map((name) => shared[name]);
  return primaryRestatements(root, (node) => {
    if ((ts.isStringLiteralLike(node) || ts.isIdentifier(node)) && names.includes(node.text)) {
      return node.text;
    }
  });
}

test("primary consumers import shared child-session env names instead of restating them", () => {
  const hits = envRestatements(repoRoot);
  assert.deepEqual(
    hits,
    [],
    ["Import child-session env names from extensions/shared/subagent-child-env.ts.", ...hits].join(
      "\n",
    ),
  );
});

test("env-name guard covers primary TS and MJS files but skips generated files and fixtures", (t) => {
  const root = makeTempDir("tlh-child-env-guard-", t);
  const envName = shared.SUBAGENT_CHILD_ENV;
  const source = `const flag = process.env.${envName};\n`;
  const targets = writePrimaryScanFixture(root, source);
  writeFileSync(
    join(root, "extensions", "the-last-harness", "other.ts"),
    `// "${envName}"\nconst name = "${envName}-other";`,
  );

  assert.deepEqual(
    envRestatements(root).sort(),
    targets.map((path) => `${path} restates ${envName}`).sort(),
  );
});
