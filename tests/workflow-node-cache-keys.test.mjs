import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { MIN_NODE_VERSIONS } from "../scripts/tlh-install.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflowsDir = resolve(repoRoot, ".github/workflows");
const NODE_MODULES_CACHE_KEY_RE =
  /key:\s*node-modules-\$\{\{\s*runner\.os\s*\}\}-\$\{\{\s*runner\.arch\s*\}\}-([0-9]+\.[0-9]+\.[0-9]+)-/g;
const NODE_MODULES_PATH_RE = /^\s*path:\s*node_modules\s*$/m;

function installerNode24Minimum() {
  const node24 = MIN_NODE_VERSIONS.find((version) => version.startsWith("24."));
  assert.ok(node24, "MIN_NODE_VERSIONS must include a Node 24 minimum");
  return node24;
}

function workflowFiles() {
  return readdirSync(workflowsDir)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort()
    .map((name) => join(workflowsDir, name));
}

test("workflow node_modules cache keys use the installer Node 24 minimum", () => {
  const node24 = installerNode24Minimum();
  const expectedPrefix = `key: node-modules-\${{ runner.os }}-\${{ runner.arch }}-${node24}-`;
  const seenKeys = [];

  for (const path of workflowFiles()) {
    const source = readFileSync(path, "utf8");
    const versions = [...source.matchAll(NODE_MODULES_CACHE_KEY_RE)].map((match) => match[1]);
    const cachesNodeModules = NODE_MODULES_PATH_RE.test(source);

    if (cachesNodeModules) {
      assert.ok(
        versions.length > 0,
        `${path} caches node_modules and must key that cache with ${expectedPrefix}`,
      );
    }

    for (const version of versions) {
      seenKeys.push(`${path}:${version}`);
      assert.equal(
        version,
        node24,
        `${path}: node_modules cache keys must equal the installer Node 24 minimum ${node24}`,
      );
    }
  }

  assert.ok(
    seenKeys.length > 0,
    "at least one workflow must cache node_modules with the installer Node 24 minimum",
  );
});
