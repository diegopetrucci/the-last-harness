import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertSupportedNodeRuntime,
  MIN_NODE_VERSIONS,
  NODE_REQUIREMENT_TEXT,
  nodeVersionMeetsMinimum,
} from "../scripts/tlh-install.mjs";

const REQUIREMENT = NODE_REQUIREMENT_TEXT;
const unsupported = (found) =>
  `${REQUIREMENT} is required (found ${found}). Install or upgrade Node.js, then rerun the installer.`;
const UNDETERMINED = `unable to determine Node.js version; The Last Harness requires ${REQUIREMENT}.`;

const [node24Min, node26Min] = MIN_NODE_VERSIONS;

function previousPatch(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  assert.ok(Number.isInteger(patch) && patch > 0, `cannot derive previous patch from ${version}`);
  return `${major}.${minor}.${patch - 1}`;
}

function majorMinor(version) {
  const [major, minor] = version.split(".");
  return `${major}.${minor}`;
}

function laterMinor(version) {
  const [major, minor] = version.split(".").map(Number);
  return `${major}.${minor + 1}.0`;
}

// Shared edge-case table: raw `node --version` output -> expected outcome.
// Both installers (stage-0 install.sh and stage-1 TypeScript) must agree on every row.
const laterNode24 = laterMinor(node24Min);
const ACCEPTED = [`v${node24Min}`, ` v${node24Min} `, `v${node26Min}\r\n`, "27.0.0", laterNode24];
const UNSUPPORTED = [
  [`v${previousPatch(node24Min)}`, `v${previousPatch(node24Min)}`],
  ["v25.9.0", "v25.9.0"],
  ["v26.12.0", "v26.12.0"],
  ["v26.12.1", "v26.12.1"],
  [`v${previousPatch(node26Min)}`, `v${previousPatch(node26Min)}`],
  ["v22.23.4", "v22.23.4"],
  [`v${node26Min}-nightly20261218`, `v${node26Min}-nightly20261218`],
  ["v27.0.0-pre", "v27.0.0-pre"],
  [" 27.0.0-rc.1\r\n", "v27.0.0-rc.1"],
];
const UNDETERMINED_INPUTS = [
  "",
  "garbage",
  `${node24Min}junk`,
  majorMinor(node24Min),
  `v${node24Min} junk`,
  `vv${node24Min}`,
];

test("stage-1 enforces the TLH Node runtime minimums", () => {
  for (const version of [
    "22.23.4",
    previousPatch(node24Min),
    "25.9.0",
    "26.12.1",
    previousPatch(node26Min),
  ]) {
    assert.equal(nodeVersionMeetsMinimum(version), false, version);
  }
  for (const version of [node24Min, laterNode24, node26Min, "27.0.0"]) {
    assert.equal(nodeVersionMeetsMinimum(version), true, version);
  }
});

test("stage-1 applies the shared Node version edge-case table", () => {
  for (const raw of ACCEPTED) {
    assert.doesNotThrow(() => assertSupportedNodeRuntime(raw), JSON.stringify(raw));
  }
  for (const [raw, found] of UNSUPPORTED) {
    assert.throws(
      () => assertSupportedNodeRuntime(raw),
      { message: unsupported(found) },
      JSON.stringify(raw),
    );
  }
  for (const raw of UNDETERMINED_INPUTS) {
    assert.throws(
      () => assertSupportedNodeRuntime(raw),
      { message: UNDETERMINED },
      JSON.stringify(raw),
    );
  }
});

test("stage-0 install.sh preflight agrees with stage-1 on the shared table", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const dir = mkdtempSync(path.join(tmpdir(), "tlh-stage0-node-"));
  try {
    // install.sh alone (no support root) so --dry-run stops after the preflight.
    copyFileSync(path.join(root, "install.sh"), path.join(dir, "install.sh"));
    const fakebin = path.join(dir, "fakebin");
    const home = path.join(dir, "home");
    spawnSync("mkdir", ["-p", fakebin, home]);
    writeFileSync(
      path.join(fakebin, "node"),
      `#!/usr/bin/env bash\nif [[ "\${1:-}" == "--version" ]]; then printf '%b' "\${FAKE_NODE_OUT-}"; exit 0; fi\nexit 99\n`,
    );
    chmodSync(path.join(fakebin, "node"), 0o755);

    const run = (raw) => {
      const result = spawnSync(
        "bash",
        [
          path.join(dir, "install.sh"),
          "--dry-run",
          "--agent-dir",
          path.join(dir, "agent"),
          "--bin-dir",
          path.join(dir, "bin"),
        ],
        {
          cwd: dir,
          encoding: "utf8",
          env: {
            PATH: `${fakebin}:${process.env.PATH}`,
            HOME: home,
            TLH_SKIP_GNOSIS_INSTALL: "1",
            FAKE_NODE_OUT: raw.replaceAll("\r", "\\r").replaceAll("\n", "\\n"),
          },
        },
      );
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    };

    for (const raw of ACCEPTED) {
      const { status, output } = run(raw);
      assert.equal(status, 0, `${JSON.stringify(raw)}: ${output}`);
      assert.doesNotMatch(output, /is required \(found|unable to determine Node/);
    }
    for (const [raw, found] of UNSUPPORTED) {
      const { status, output } = run(raw);
      assert.notEqual(status, 0, JSON.stringify(raw));
      assert.ok(output.includes(unsupported(found)), `${JSON.stringify(raw)}: ${output}`);
    }
    for (const raw of UNDETERMINED_INPUTS) {
      const { status, output } = run(raw);
      assert.notEqual(status, 0, JSON.stringify(raw));
      assert.ok(output.includes(UNDETERMINED), `${JSON.stringify(raw)}: ${output}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install-node-runtime tests derive current Node mins instead of restating them", () => {
  const source = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const hits = [];
  if (source.includes(NODE_REQUIREMENT_TEXT)) {
    hits.push("NODE_REQUIREMENT_TEXT");
  }
  for (const version of MIN_NODE_VERSIONS) {
    if (source.includes(version)) {
      hits.push(version);
    }
  }
  assert.deepEqual(
    hits,
    [],
    [
      "Derive Node mins from MIN_NODE_VERSIONS and NODE_REQUIREMENT_TEXT in scripts/tlh-install.mjs.",
      ...hits.map((hit) => `tests/install-node-runtime.test.mjs restates ${hit}`),
    ].join("\n"),
  );
});
