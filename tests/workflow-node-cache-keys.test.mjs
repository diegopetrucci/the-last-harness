import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { MIN_NODE_VERSIONS } from "../scripts/tlh-install.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflowsDir = resolve(repoRoot, ".github/workflows");
const NODE_MODULES_CACHE_KEY_RE =
  /^node-modules-\$\{\{\s*runner\.os\s*\}\}-\$\{\{\s*runner\.arch\s*\}\}-([0-9]+\.[0-9]+\.[0-9]+)-/;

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

function checkCacheKeys(source, path) {
  const { jobs } = parse(source);
  const node24 = installerNode24Minimum();
  let count = 0;

  for (const [jobName, job] of Object.entries(jobs)) {
    for (const [index, step] of (job.steps ?? []).entries()) {
      if (!/^actions\/cache(?:\/(?:restore|save))?@/i.test(step.uses)) continue;
      const paths = String(step.with?.path ?? "").split("\n");
      if (!paths.some((line) => /^(?:\.\/)?node_modules\/?$/.test(line.trim()))) continue;

      const key = step.with.key;
      const version = NODE_MODULES_CACHE_KEY_RE.exec(key)?.[1];
      assert.equal(
        version,
        node24,
        `${path}: ${jobName} step ${index + 1} must key node_modules with the installer Node 24 minimum ${node24}, got ${key}`,
      );
      count++;
    }
  }
  return count;
}

test("workflow node_modules cache keys use the installer Node 24 minimum", () => {
  let count = 0;
  for (const path of workflowFiles()) {
    count += checkCacheKeys(readFileSync(path, "utf8"), path);
  }
  assert.ok(count > 0, "at least one workflow must cache node_modules");
});

test("a valid cache key cannot mask a stale, malformed or missing key in another job", () => {
  const prefix = "node-modules-${{ runner.os }}-${{ runner.arch }}-";
  const valid = `${prefix}${installerNode24Minimum()}-hash`;
  const workflow = (secondKey) => `
jobs:
  build:
    steps:
      - uses: actions/cache@v6
        with:
          path: node_modules
          key: ${valid}
  test:
    steps:
      - uses: actions/cache@v6
        with:
          path: "node_modules"
          ${secondKey}
`;
  assert.equal(checkCacheKeys(workflow(`key: "${valid}"`), "ci.yml"), 2);
  for (const key of [`key: "${prefix}22.19.0-hash"`, "key: malformed", ""]) {
    assert.throws(() => checkCacheKeys(workflow(key), "ci.yml"), /ci\.yml: test step 1/);
  }
});
