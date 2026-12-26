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
const shared = await jiti.import("../extensions/shared/project-agent-provenance.ts");
const primaryAgent = await import("../extensions/the-last-harness-primary-agent.mjs");

function primaryRoleUnionMembers(path, source) {
  const members = [];
  visitSource(path, source, (node) => {
    if (
      ts.isTypeAliasDeclaration(node) &&
      node.name.text === "TlhPrimaryAgentSelection" &&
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

function restatedPrimaryRoleArrays(root) {
  const roles = [...shared.PACKAGED_PRIMARY_AGENT_ROLES];
  return primaryRestatements(root, (node) => {
    if (ts.isArrayLiteralExpression(node)) {
      const values = node.elements.filter(ts.isStringLiteralLike).map((element) => element.text);
      if (
        values.length === roles.length &&
        values.every((value, index) => value === roles[index])
      ) {
        return "PACKAGED_PRIMARY_AGENT_ROLES";
      }
    }
    if (ts.isUnionTypeNode(node)) {
      const values = node.types
        .filter((member) => ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal))
        .map((member) => member.literal.text);
      if (
        values.length === roles.length &&
        values.every((value, index) => value === roles[index])
      ) {
        return "PACKAGED_PRIMARY_AGENT_ROLES";
      }
    }
  });
}

test("primary selectable roles and cycle stay aligned with the packaged roster", () => {
  assert.deepEqual(
    [...primaryAgent.SELECTABLE_PRIMARY_AGENTS],
    [...shared.PACKAGED_PRIMARY_AGENT_ROLES],
  );
  assert.deepEqual([...primaryAgent.PRIMARY_AGENT_CYCLE], [...shared.PACKAGED_PRIMARY_AGENT_ROLES]);
  assert.ok(
    shared.PACKAGED_PRIMARY_AGENT_ROLES.includes(primaryAgent.DEFAULT_PRIMARY_AGENT),
    "DEFAULT_PRIMARY_AGENT must be a packaged primary role",
  );

  const typesPath = "extensions/the-last-harness/types.ts";
  const typesSource = readFileSync(join(repoRoot, typesPath), "utf8");
  const restatedUnion = primaryRoleUnionMembers(typesPath, typesSource);
  assert.deepEqual(
    restatedUnion,
    [],
    `${typesPath} must derive TlhPrimaryAgentSelection from PackagedPrimaryAgentRole`,
  );
  let derivedFromSharedRole = false;
  visitSource(typesPath, typesSource, (node) => {
    if (
      ts.isTypeAliasDeclaration(node) &&
      node.name.text === "TlhPrimaryAgentSelection" &&
      ts.isTypeReferenceNode(node.type) &&
      ts.isIdentifier(node.type.typeName) &&
      node.type.typeName.text === "PackagedPrimaryAgentRole"
    ) {
      derivedFromSharedRole = true;
    }
  });
  assert.equal(
    derivedFromSharedRole,
    true,
    `${typesPath} must alias TlhPrimaryAgentSelection to PackagedPrimaryAgentRole`,
  );
});

test("primary consumers import the packaged primary roster instead of restating it", () => {
  const hits = restatedPrimaryRoleArrays(repoRoot);
  assert.deepEqual(
    hits,
    [],
    [
      "Import PACKAGED_PRIMARY_AGENT_ROLES from extensions/shared/project-agent-provenance.ts.",
      ...hits,
    ].join("\n"),
  );
});

test("primary-roster guard covers TS and MJS arrays regardless of quoting", (t) => {
  const root = makeTempDir("tlh-primary-roster-guard-", t);
  const source = `const roles = ${JSON.stringify([...shared.PACKAGED_PRIMARY_AGENT_ROLES])};\n`;
  const targets = writePrimaryScanFixture(root, source);
  writeFileSync(
    join(root, "extensions", "the-last-harness", "other.ts"),
    `// ${JSON.stringify([...shared.PACKAGED_PRIMARY_AGENT_ROLES])}\nconst roles = ["architect"];\n`,
  );

  const unionPath = join("extensions", "the-last-harness", "roles.ts");
  writeFileSync(
    join(root, unionPath),
    `type Roles = ${shared.PACKAGED_PRIMARY_AGENT_ROLES.map((role) => `"${role}"`).join(" | ")};\n`,
  );
  targets.push(unionPath);

  assert.deepEqual(
    restatedPrimaryRoleArrays(root).sort(),
    targets.map((path) => `${path} restates PACKAGED_PRIMARY_AGENT_ROLES`).sort(),
  );
});
