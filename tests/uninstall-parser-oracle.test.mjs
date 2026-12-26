/**
 * Oracle test: validates uninstall.sh's bash JSON parsers against JSON.parse.
 *
 * Two parsers under test:
 *  1. Runtime ownership-marker parser (Bash regex): reads
 *     <profile-root>/runtime/.tlh-runtime-owned — fields schemaVersion,
 *     packageName, runtimeAbsPath, origin.  Decides:
 *       origin=created  → "would remove private runtime: rm -rf"
 *       origin=migrated → "would remove migrated TLH pi from shared runtime (npm)"
 *       invalid/missing → "would skip pi/runtime removal"
 *
 *  2. Install-state parser (grep-based): reads
 *     <agent-dir>/tlh/install-state.json — field piInstalledByTlh.
 *     Returns "true" | "false" | "absent".
 *
 * For each matrix entry we:
 *   (a) Write fixtures into a fresh temp dir.
 *   (b) Run `bash uninstall.sh --dry-run --agent-dir … --bin-dir …`
 *       with a scrubbed HOME (no ~/.local/bin/pi) and minimal PATH.
 *   (c) Assert the emitted plan matches the JSON.parse-based oracle prediction.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const RUNTIME_MARKER_FILENAME = ".tlh-runtime-owned";

// ── Oracle ─────────────────────────────────────────────────────────────────────

/**
 * JSON.parse-based oracle for the runtime ownership marker.
 *
 * Returns one of three plan-class strings that must appear in the dry-run
 * output:
 *   "runtime"          → would remove private runtime: rm -rf
 *   "runtime-package"  → would remove migrated TLH pi from shared runtime (npm)
 *   "skip"             → would skip pi/runtime removal
 *
 * @param {string|null} markerContent  Raw file content, or null if file absent.
 * @param {string}      realRuntimeDir Resolved (physical) absolute path to the
 *                                     runtime dir — used to verify runtimeAbsPath.
 * @param {boolean}     hasPiLayout    Whether bin/pi and lib/node_modules/<pkg>
 *                                     are present inside the runtime dir.
 */
function oracleRuntimePlanClass(markerContent, realRuntimeDir, hasPiLayout) {
  if (markerContent === null) return "skip";
  let obj;
  try {
    obj = JSON.parse(markerContent);
  } catch {
    return "skip";
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return "skip";
  if (obj.schemaVersion !== 1) return "skip";
  if (obj.packageName !== PI_PACKAGE_NAME) return "skip";
  if (obj.origin !== "created" && obj.origin !== "migrated") return "skip";
  if (!obj.runtimeAbsPath) return "skip";
  if (obj.runtimeAbsPath !== realRuntimeDir) return "skip";
  if (!hasPiLayout) return "skip";
  return obj.origin === "created" ? "runtime" : "runtime-package";
}

/**
 * JSON.parse-based oracle for the install-state piInstalledByTlh field.
 *
 * Returns "true" | "false" | "absent".
 * CRLF line endings are tolerated: uninstall.sh greps the file directly and its
 * patterns stop at true/false, so a trailing CR on a line does not affect the match.
 *
 * @param {string|null} stateContent  Raw file content, or null if file absent.
 */
function oracleInstallState(stateContent) {
  if (stateContent === null) return "absent";
  // Valid CRLF JSON: drop the CRs (line-ending bytes) so JSON.parse sees the same logical content.
  const stripped = stateContent.replace(/\r/g, "");
  let obj;
  try {
    obj = JSON.parse(stripped);
  } catch {
    return "absent";
  }
  if (typeof obj !== "object" || obj === null) return "absent";
  if (obj.piInstalledByTlh === true) return "true";
  if (obj.piInstalledByTlh === false) return "false";
  return "absent";
}

// ── Fixture builders ───────────────────────────────────────────────────────────

/**
 * Build a minimal TLH fixture in a fresh temp dir.
 *
 * Layout:
 *   <root>/home/               — scrubbed HOME (no .local/bin/pi)
 *   <root>/profile/agent/      — agent dir (--agent-dir)
 *   <root>/profile/agent/tlh/install-state.json  — install-state (if provided)
 *   <root>/profile/runtime/    — runtime dir (if withRuntime)
 *   <root>/profile/runtime/.tlh-runtime-owned    — marker written by each case
 *   <root>/profile/runtime/bin/pi                — pi binary (if hasPiLayout)
 *   <root>/profile/runtime/lib/node_modules/<pkg>/  — pkg dir (if hasPiLayout)
 *   <root>/bin/                — empty bin dir (--bin-dir)
 */
function buildFixture(
  t,
  {
    installStateContent = JSON.stringify({ piInstalledByTlh: true }),
    withRuntime = false,
    hasPiLayout = true,
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "tlh-uninstall-oracle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const homeDir = join(root, "home");
  const profileDir = join(root, "profile");
  const agentDir = join(profileDir, "agent");
  const runtimeDir = join(profileDir, "runtime");
  const binDir = join(root, "bin");

  mkdirSync(homeDir, { recursive: true });
  mkdirSync(join(agentDir, "tlh"), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  // Always write install-state so uninstall.sh doesn't die on missing marker.
  writeFileSync(join(agentDir, "tlh", "install-state.json"), installStateContent, "utf8");

  if (withRuntime) {
    mkdirSync(runtimeDir, { recursive: true });
    if (hasPiLayout) {
      mkdirSync(join(runtimeDir, "bin"), { recursive: true });
      writeFileSync(join(runtimeDir, "bin", "pi"), "#!/usr/bin/env bash\necho pi\n", "utf8");
      mkdirSync(join(runtimeDir, "lib", "node_modules", PI_PACKAGE_NAME), { recursive: true });
    }
  }

  return { agentDir, binDir, homeDir, runtimeDir };
}

// ── Runner ─────────────────────────────────────────────────────────────────────

/**
 * Run `bash uninstall.sh --dry-run` against a fixture.
 * Scrubs HOME (no ~/.local/bin/pi), strips TLH_* vars, uses minimal PATH.
 */
function runDryRun({ agentDir, binDir, homeDir }) {
  const minimalPath = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter);
  const env = { HOME: homeDir, PATH: minimalPath };

  const result = spawnSync(
    "bash",
    ["uninstall.sh", "--dry-run", "--agent-dir", agentDir, "--bin-dir", binDir],
    {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  assert.equal(result.status, 0, `uninstall.sh failed:\n${result.stderr}`);
  return result.stdout;
}

// ── Plan-class matchers ────────────────────────────────────────────────────────

const PLAN_STRINGS = {
  runtime: "would remove private runtime: rm -rf",
  "runtime-package": "would remove migrated TLH pi from shared runtime (npm)",
  skip: "would skip pi/runtime removal",
};

function assertPlanClass(stdout, expectedClass, label) {
  const expected = PLAN_STRINGS[expectedClass];
  // Assert the expected plan-class string IS present.
  assert.ok(
    stdout.includes(expected),
    `[${label}] expected plan class "${expectedClass}" (string: "${expected}")\nActual stdout:\n${stdout}`,
  );
  // Assert MUTUAL EXCLUSIVITY: none of the other plan-class strings may appear.
  for (const [cls, str] of Object.entries(PLAN_STRINGS)) {
    if (cls === expectedClass) continue;
    assert.ok(
      !stdout.includes(str),
      `[${label}] unexpected plan class "${cls}" (string: "${str}") found alongside expected "${expectedClass}"\nActual stdout:\n${stdout}`,
    );
  }
}

// ── Matrix helpers ─────────────────────────────────────────────────────────────

/**
 * Build a valid compact marker JSON string.
 *
 * @param {string} realRuntimeDir  Physical absolute path to runtime dir.
 * @param {object} overrides       Fields to override in the default valid marker.
 */
function validMarker(realRuntimeDir, overrides = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    packageName: PI_PACKAGE_NAME,
    runtimeAbsPath: realRuntimeDir,
    origin: "created",
    ...overrides,
  });
}

// ── Tests: runtime marker parser ───────────────────────────────────────────────

function checkMarker(t, makeMarker, expectedPlan, hasPiLayout = true) {
  const fixture = buildFixture(t, { withRuntime: true, hasPiLayout });
  // Resolve /tmp symlinks before constructing a marker for this specific runtime.
  const realRuntimeDir = realpathSync(fixture.runtimeDir);
  const marker = makeMarker(realRuntimeDir);
  if (marker !== null) {
    writeFileSync(join(fixture.runtimeDir, RUNTIME_MARKER_FILENAME), marker, "utf8");
  }
  const plan = oracleRuntimePlanClass(marker, realRuntimeDir, hasPiLayout);
  assert.equal(plan, expectedPlan, "oracle sanity check");
  const stdout = runDryRun(fixture);
  assertPlanClass(stdout, plan, t.name);
  return stdout;
}

for (const { name, marker, plan = "skip", hasPiLayout } of [
  { name: "origin=created → runtime removal", marker: validMarker, plan: "runtime" },
  {
    name: "origin=migrated → runtime-package removal",
    marker: (dir) => validMarker(dir, { origin: "migrated" }),
    plan: "runtime-package",
  },
  { name: "missing marker file → skip", marker: () => null },
  { name: "empty marker file → skip", marker: () => "" },
  { name: "marker is plain text (not JSON) → skip", marker: () => "not json at all" },
  {
    name: "truncated JSON marker → skip",
    marker: () => `{"schemaVersion":1,"packageName":"${PI_PACKAGE_NAME}"`,
  },
  {
    name: "wrong schemaVersion (2) → skip",
    marker: (dir) => validMarker(dir, { schemaVersion: 2 }),
  },
  {
    name: "schemaVersion as string '1' → skip",
    marker: (dir) => validMarker(dir, { schemaVersion: "1" }),
  },
  {
    name: "wrong packageName → skip",
    marker: (dir) => validMarker(dir, { packageName: "@other/package" }),
  },
  {
    name: "unrecognised origin 'other' → skip",
    marker: (dir) => validMarker(dir, { origin: "other" }),
  },
  { name: "origin null → skip", marker: (dir) => validMarker(dir, { origin: null }) },
  {
    name: "runtimeAbsPath mismatch → skip",
    marker: (dir) => validMarker(dir, { runtimeAbsPath: "/some/other/runtime/path" }),
  },
  {
    name: "empty runtimeAbsPath → skip",
    marker: (dir) => validMarker(dir, { runtimeAbsPath: "" }),
  },
  { name: "valid marker but missing pi layout → skip", marker: validMarker, hasPiLayout: false },
  {
    name: "compact marker with one trailing newline → runtime removal",
    marker: (dir) => validMarker(dir) + "\n",
    plan: "runtime",
  },
  { name: "missing all fields → skip", marker: () => "{}" },
]) {
  test(`uninstall-oracle: ${name}`, (t) => {
    checkMarker(t, marker, plan, hasPiLayout);
  });
}

// ── Tests: install-state parser ────────────────────────────────────────────────

// No private runtime or legacy pi exists in these cases, so all plans skip removal.
for (const { name, content, expected, reason } of [
  {
    name: "install-state piInstalledByTlh=true (no runtime) → oracle=true, skip due to no runtime/legacy",
    content: JSON.stringify({ piInstalledByTlh: true }),
    expected: "true",
  },
  {
    name: "install-state piInstalledByTlh=false → oracle=false, skip",
    content: JSON.stringify({ piInstalledByTlh: false }),
    expected: "false",
    reason: "piInstalledByTlh=false",
  },
  {
    name: "install-state piInstalledByTlh absent (no field) → oracle=absent, skip",
    content: JSON.stringify({ someOtherField: true }),
    expected: "absent",
    reason: "absent",
  },
  {
    name: "malformed install-state JSON → oracle=absent, skip",
    content: "{ malformed json ",
    expected: "absent",
  },
  {
    name: "install-state with CRLF line endings, piInstalledByTlh=false → oracle=false, skip",
    content: '{\r\n  "piInstalledByTlh": false\r\n}\r\n',
    expected: "false",
    reason: "piInstalledByTlh=false",
  },
  {
    name: "install-state with CRLF line endings, piInstalledByTlh=true (no runtime) → oracle=true, skip no runtime",
    content: '{\r\n  "piInstalledByTlh": true\r\n}\r\n',
    expected: "true",
  },
]) {
  test(`uninstall-oracle: ${name}`, (t) => {
    const fixture = buildFixture(t, { installStateContent: content });
    assert.equal(oracleInstallState(content), expected, "oracle sanity check");
    const stdout = runDryRun(fixture);
    assertPlanClass(stdout, "skip", t.name);
    if (reason)
      assert.ok(stdout.includes(reason), `expected skip reason '${reason}'\nstdout:\n${stdout}`);
  });
}

test("uninstall-oracle: install-state missing (file absent) → oracle=absent, skip", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tlh-uninstall-oracle-absent-"));
  const homeDir = join(root, "home");
  const profileDir = join(root, "profile");
  const agentDir = join(profileDir, "agent"); // does NOT exist
  const binDir = join(root, "bin");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  // Do NOT create agentDir — install-state.json is absent.
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const stdout = runDryRun({ agentDir, binDir, homeDir });
  assert.equal(oracleInstallState(null), "absent", "oracle sanity check");
  assert.match(stdout, /Nothing to remove/);
});

for (const [label, malformedMarker] of [
  ["trailing comma", (marker) => `${marker.slice(0, -1)},}`],
  ["leading garbage", (marker) => `garbage${marker}`],
]) {
  test(`uninstall-oracle: marker with ${label} → skip`, (t) => {
    const stdout = checkMarker(t, (dir) => malformedMarker(validMarker(dir)), "skip");
    assert.ok(stdout.includes("ownership marker is not valid TLH marker JSON"));
  });
}
