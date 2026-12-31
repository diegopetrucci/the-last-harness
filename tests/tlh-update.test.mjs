import { pathToFileURL } from "node:url";
import {
  criticalGitSourceSpec,
  gitSourceInstallSource,
} from "../scripts/lib/tlh-install-package-source.mjs";
import { DEFAULT_VALID_UPDATE_TRACKS } from "../scripts/lib/tlh-install-paths.mjs";
import { runtimePiPathForAgent } from "../scripts/lib/tlh-install-runtime.mjs";
import { DEFAULT_REPO } from "../scripts/lib/tlh-install-utils.mjs";
import { classifyTlhInstallState } from "../extensions/the-last-harness/install-state.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";

import { withEnv } from "./test-fixture-helpers.mjs";
import { bundledMcporterVersion } from "./support/bundled-pins.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const updateScript = join(repoRoot, "scripts", "tlh-update.mjs");
const recoveryScript = join(repoRoot, "scripts", "tlh-recover-update.mjs");
const sdkPackageManagerScript = join(
  repoRoot,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "core",
  "package-manager.js",
);
const sdkGitScript = join(
  repoRoot,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "utils",
  "git.js",
);
const nativeMcpSource = "npm:@diegopetrucci/pi-mcp-adapter@5.0.0";
const legacyMcpSource = "npm:@diegopetrucci/pi-mcp-adapter@2.36.0";
const unpinnedMcpSource = "npm:@diegopetrucci/pi-mcp-adapter";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

/** Create a temporary isolated agent dir for a single test, cleaned up after. */
function createFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "tlh-update-test-"));
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, agentDir };
}

function writeInstallState(agentDir, state) {
  const stateDir = join(agentDir, "tlh");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "install-state.json"), JSON.stringify(state, null, 2));
}

function writeSettings(agentDir, settings) {
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings, null, 2));
}

/**
 * Build a clean child environment for tlh-update.mjs subprocesses.
 * Starts from process.env but strips TLH_* env vars and PI_OFFLINE so that
 * ambient developer/CI values don't make tests non-deterministic.
 * The caller-supplied `env` overrides (including PI_CODING_AGENT_DIR /
 * TLH_AGENT_DIR) are applied after the strip, so tests can still opt in to
 * any of these vars explicitly.
 */
const STRIPPED_VARS = [
  "TLH_REPO",
  "TLH_PACKAGE_SOURCE",
  "TLH_WRAPPER_NAME",
  "TLH_REF",
  "TLH_RAW_BASE",
  "TLH_UPDATE_TRACK",
  "PI_OFFLINE",
];

function buildChildEnv(agentDir, overrides = {}) {
  const base = { ...process.env };
  for (const key of STRIPPED_VARS) {
    delete base[key];
  }
  return { ...base, PI_CODING_AGENT_DIR: agentDir, TLH_AGENT_DIR: agentDir, ...overrides };
}

/** Run tlh-update.mjs expecting success; returns stdout. */
function runUpdate(agentDir, args = [], env = {}) {
  return execFileSync(process.execPath, [updateScript, ...args], {
    cwd: repoRoot,
    env: buildChildEnv(agentDir, env),
    encoding: "utf8",
  });
}

/** Run tlh-update.mjs without throwing; returns the full SpawnSyncReturns. */
function spawnUpdate(agentDir, args = [], env = {}, cwd = repoRoot) {
  return spawnSync(process.execPath, [updateScript, ...args], {
    cwd,
    env: buildChildEnv(agentDir, env),
    encoding: "utf8",
  });
}

function spawnRecovery(agentDir, args = [], env = {}, cwd = repoRoot) {
  return spawnSync(process.execPath, [recoveryScript, ...args], {
    cwd,
    env: buildChildEnv(agentDir, env),
    encoding: "utf8",
  });
}

function writeFakeRuntimePi(dir, logPath) {
  const piPath = join(dir, "runtime", "bin", "pi");
  mkdirSync(join(dir, "runtime", "bin"), { recursive: true });
  writeFileSync(
    piPath,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>${JSON.stringify(logPath)}\nexit 0\n`,
  );
  chmodSync(piPath, 0o755);
  return piPath;
}

function writeInstalledMcpMetadata(
  agentDir,
  version,
  packageName = "@diegopetrucci/pi-mcp-adapter",
) {
  const packageDir = join(agentDir, "npm", "node_modules", ...packageName.split("/"));
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({ name: packageName, version }, null, 2),
  );
}

function writeInstalledGitMetadata(agentDir, cachePath, version) {
  const packageDir = join(agentDir, "git", ...cachePath.split("/"));
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({ name: "pi-mcp-adapter", version }, null, 2),
  );
}

function writeDownloadedInstallerFixture(dir, body) {
  const installerPath = join(dir, "downloaded-installer.sh");
  writeFileSync(installerPath, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
  const fetchHookPath = join(dir, "fetch-hook.mjs");
  writeFileSync(
    fetchHookPath,
    `import { readFileSync } from "node:fs";\nglobalThis.fetch = async () => new Response(readFileSync(process.env.TLH_TEST_INSTALLER_PATH), { status: 200 });\n`,
  );
  return { installerPath, fetchHookPath };
}

function spawnPlainUpdate(agentDir, installerFixture, args = [], env = {}) {
  return spawnSync(
    process.execPath,
    ["--import", installerFixture.fetchHookPath, updateScript, ...args],
    {
      cwd: repoRoot,
      env: buildChildEnv(agentDir, {
        TLH_TEST_INSTALLER_PATH: installerFixture.installerPath,
        ...env,
      }),
      encoding: "utf8",
    },
  );
}

// ---------------------------------------------------------------------------
// 1. --dry-run plan rendering for each track
// ---------------------------------------------------------------------------

test("dry-run latest-release: shows Track and releases/latest URL", (t) => {
  const { agentDir } = createFixture(t);
  writeInstallState(agentDir, {
    schemaVersion: 1,
    repo: "diegopetrucci/the-last-harness",
    track: "latest-release",
    packageSourceIsDefault: true,
  });

  const output = runUpdate(agentDir, ["--dry-run"]);

  assert.match(output, /The Last Harness update plan/);
  assert.match(output, /Track: latest-release/);
  assert.match(output, /releases\/latest\/download\/install\.sh/);
});

test("plain update dry-run refuses migration under the normal Pi config root", (t) => {
  const { dir } = createFixture(t);
  const agentDir = join(dir, ".pi", "agent", "tlh-aohm-migration-test");
  const result = spawnUpdate(agentDir, ["--dry-run", "--track", "latest-release"], { HOME: dir });
  const output = `${result.stdout}\n${result.stderr}`;

  assert.equal(result.status, 0, output);
  assert.match(
    result.stderr,
    /refusing to migrate TLH subagent attention config under normal Pi config root/,
  );
  assert.doesNotMatch(output, /Would enforce TLH subagent attention config/);
});

test("dry-run pinned-tag with --ref: shows Track and releases/download URL", (t) => {
  const { agentDir } = createFixture(t);

  const output = runUpdate(agentDir, ["--dry-run", "--track", "pinned-tag", "--ref", "v1.2.3"]);

  assert.match(output, /Track: pinned-tag \(v1\.2\.3\)/);
  assert.match(output, /releases\/download\/v1\.2\.3\/install\.sh/);
});

test("dry-run ref with non-semver --ref: shows Track and raw.githubusercontent.com URL", (t) => {
  const { agentDir } = createFixture(t);

  const output = runUpdate(agentDir, ["--dry-run", "--track", "ref", "--ref", "my-feature-branch"]);

  assert.match(output, /Track: ref \(my-feature-branch\)/);
  assert.match(
    output,
    /raw\.githubusercontent\.com\/diegopetrucci\/the-last-harness\/my-feature-branch\/install\.sh/,
  );
});

// ---------------------------------------------------------------------------
// 2. State loading
// ---------------------------------------------------------------------------

test("state loaded from tlh/install-state.json: plan reflects repo, track, ref", (t) => {
  const { agentDir } = createFixture(t);
  writeInstallState(agentDir, {
    schemaVersion: 1,
    repo: "diegopetrucci/the-last-harness",
    track: "ref",
    ref: "stable-branch",
    packageSourceIsDefault: true,
  });

  const output = runUpdate(agentDir, ["--dry-run"]);

  assert.match(output, /Track: ref \(stable-branch\)/);
  assert.match(
    output,
    /raw\.githubusercontent\.com\/diegopetrucci\/the-last-harness\/stable-branch\/install\.sh/,
  );
});

test("state inferred from settings.json packages when no install-state.json: semver ref -> pinned-tag", (t) => {
  const { agentDir } = createFixture(t);
  writeSettings(agentDir, {
    packages: ["github.com/diegopetrucci/the-last-harness#v2.0.0"],
  });

  const output = runUpdate(agentDir, ["--dry-run"]);

  assert.match(output, /Track: pinned-tag \(v2\.0\.0\)/);
  assert.match(output, /releases\/download\/v2\.0\.0\/install\.sh/);
});

test("state inferred from settings.json packages when no install-state.json: branch ref -> ref track", (t) => {
  const { agentDir } = createFixture(t);
  writeSettings(agentDir, {
    packages: ["github.com/diegopetrucci/the-last-harness#feature-x"],
  });

  const output = runUpdate(agentDir, ["--dry-run"]);

  assert.match(output, /Track: ref \(feature-x\)/);
  assert.match(
    output,
    /raw\.githubusercontent\.com\/diegopetrucci\/the-last-harness\/feature-x\/install\.sh/,
  );
});

// ---------------------------------------------------------------------------
// 3. Error exits
// ---------------------------------------------------------------------------

test("error: unknown option exits non-zero with message", (t) => {
  const { agentDir } = createFixture(t);

  const result = spawnUpdate(agentDir, ["--unknown-flag-xyz"]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown option for tlh update/);
});

test("error: custom track exits non-zero with message", (t) => {
  const { agentDir } = createFixture(t);
  writeInstallState(agentDir, {
    schemaVersion: 1,
    repo: "diegopetrucci/the-last-harness",
    track: "custom",
    packageSourceIsDefault: true,
  });

  const result = spawnUpdate(agentDir, []);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /custom update track/);
});

test("error: undeterminable track (no state, no --track) exits non-zero", (t) => {
  const { agentDir } = createFixture(t);
  // No install-state.json, no settings.json, no --track flag

  const result = spawnUpdate(agentDir, []);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Could not determine update track/);
});

test("error: pinned-tag without --ref exits non-zero", (t) => {
  const { agentDir } = createFixture(t);

  const result = spawnUpdate(agentDir, ["--track", "pinned-tag"]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires a ref/);
});

test("error: ref track without --ref exits non-zero", (t) => {
  const { agentDir } = createFixture(t);

  const result = spawnUpdate(agentDir, ["--track", "ref"]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires a ref/);
});

test("error: custom-source override conflict (changesStoredCustomTarget) exits non-zero", (t) => {
  const { agentDir } = createFixture(t);
  writeInstallState(agentDir, {
    schemaVersion: 1,
    repo: "some-org/the-last-harness",
    track: "ref",
    ref: "main",
    packageSource: "github.com/some-org/the-last-harness@main",
    packageSourceIsDefault: false,
  });

  // Passing --track without --package-source on a custom-source install
  const result = spawnUpdate(agentDir, ["--track", "latest-release"]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /custom package source/);
});

test("error: unsupported repo value exits non-zero with message", (t) => {
  const { agentDir } = createFixture(t);

  // "not a repo" contains spaces and fails the /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/ check
  const result = spawnUpdate(agentDir, [
    "--repo",
    "not-a-valid/repo!!!",
    "--track",
    "latest-release",
    "--dry-run",
  ]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unsupported GitHub repo value/);
});

test("dry-run custom file source preserves the raw package source in update plans", (t) => {
  const { agentDir } = createFixture(t);
  const packageSource = `file:${repoRoot}`;
  writeInstallState(agentDir, {
    schemaVersion: 1,
    repo: "diegopetrucci/the-last-harness",
    track: "custom",
    packageSource,
    packageSourceIsDefault: false,
  });

  const output = runUpdate(agentDir, [
    "--dry-run",
    "--track",
    "ref",
    "--ref",
    "main",
    "--package-source",
    packageSource,
  ]);

  assert.match(output, /Track: ref \(main\)/);
  assert.match(
    output,
    new RegExp(`Package source: ${packageSource.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  );
  assert.match(
    output,
    new RegExp(`TLH_PACKAGE_SOURCE='${packageSource.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'`),
  );
});

// ---------------------------------------------------------------------------
// 4. Plain update post-step
// ---------------------------------------------------------------------------

test("normal and standalone recovery updates exclude cwd, managed bin and their aliases from PATH", (t) => {
  const { dir, agentDir } = createFixture(t);
  const recovery = join(dir, "recovery.mjs");
  copyFileSync(recoveryScript, recovery);
  const bin = join(agentDir, "bin");
  mkdirSync(bin);
  const alias = join(dir, "bin-link");
  const cwdAlias = join(dir, "cwd-link");
  symlinkSync(bin, alias);
  symlinkSync(dir, cwdAlias);
  const unsafe = ["", ".", dir, cwdAlias, bin, alias];
  const installer = writeDownloadedInstallerFixture(dir, 'printf "%s" "$PATH" > "$PATH_LOG"');
  for (const script of [updateScript, recovery]) {
    const log = join(dir, script === recovery ? "recovery-path" : "update-path");
    const run = (entries) =>
      spawnSync(
        process.execPath,
        ["--import", installer.fetchHookPath, script, "--track", "latest-release"],
        {
          cwd: dir,
          env: buildChildEnv(agentDir, {
            PATH: entries.join(delimiter),
            PATH_LOG: log,
            TLH_TEST_INSTALLER_PATH: installer.installerPath,
          }),
          encoding: "utf8",
        },
      );
    const blocked = run(unsafe);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /required command not found on sanitized PATH: bash/);
    const safe = ["/usr/bin", "/bin"];
    const result = run([...unsafe, ...safe]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(log, "utf8"), safe.join(delimiter));
  }
});

test("plain update enforces the subagent attention config after a successful installer", (t) => {
  const { dir, agentDir } = createFixture(t);
  const configDir = join(agentDir, "extensions", "subagent");
  const configPath = join(configDir, "config.json");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({
      control: {
        activeNoticeAfterMs: 1,
        failedToolAttemptsBeforeAttention: 3,
        needsAttentionAfterMs: 2,
        notifyOn: ["active_long_running", "needs_attention"],
      },
      userValue: "preserve",
    }) + "\n",
  );
  const installer = writeDownloadedInstallerFixture(dir, "");

  const result = spawnPlainUpdate(agentDir, installer, ["--track", "latest-release"]);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, output);
  assert.match(output, /Enforced TLH subagent attention config/);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
    control: { needsAttentionAfterMs: 180000, notifyOn: ["needs_attention"] },
    userValue: "preserve",
  });
  assert.equal(
    readdirSync(configDir).filter((entry) => entry.startsWith("config.json.backup-")).length,
    1,
    "successful plain update backs up a changed config",
  );
});

test("plain update does not create a second backup when the installer already converged config", (t) => {
  const { dir, agentDir } = createFixture(t);
  const configDir = join(agentDir, "extensions", "subagent");
  const configPath = join(configDir, "config.json");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({ control: { activeNoticeAfterMs: 1 }, userValue: "preserve" }) + "\n",
  );
  const convergedContent =
    JSON.stringify({
      control: { needsAttentionAfterMs: 180000, notifyOn: ["needs_attention"] },
      userValue: "preserve",
    }) + "\n";
  const installer = writeDownloadedInstallerFixture(
    dir,
    `agent_dir=""\nwhile (($# > 0)); do\n  if [[ "$1" == "--agent-dir" ]]; then\n    agent_dir="$2"\n    shift 2\n  else\n    shift\n  fi\ndone\nprintf '%s\\n' '${convergedContent.trim()}' > "$agent_dir/extensions/subagent/config.json"`,
  );

  const result = spawnPlainUpdate(agentDir, installer, ["--track", "latest-release"]);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, output);
  assert.equal(readFileSync(configPath, "utf8"), convergedContent);
  assert.equal(
    readdirSync(configDir).filter((entry) => entry.startsWith("config.json.backup-")).length,
    0,
    "a converged post-step creates no second backup",
  );
  assert.doesNotMatch(output, /Enforced TLH subagent attention config/);
});

test("plain update does not migrate config when the downloaded installer fails", (t) => {
  const { dir, agentDir } = createFixture(t);
  const configDir = join(agentDir, "extensions", "subagent");
  const configPath = join(configDir, "config.json");
  mkdirSync(configDir, { recursive: true });
  const originalContent =
    JSON.stringify({
      control: { activeNoticeAfterMs: 1, needsAttentionAfterMs: 2 },
      userValue: "preserve",
    }) + "\n";
  writeFileSync(configPath, originalContent);
  const installer = writeDownloadedInstallerFixture(dir, "exit 23");

  const result = spawnPlainUpdate(agentDir, installer, ["--track", "latest-release"]);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 23, output);
  assert.equal(readFileSync(configPath, "utf8"), originalContent);
  assert.equal(
    readdirSync(configDir).filter((entry) => entry.startsWith("config.json.backup-")).length,
    0,
    "a failed installer does not trigger the migration post-step",
  );
  assert.doesNotMatch(output, /Enforced TLH subagent attention config/);
});

// ---------------------------------------------------------------------------
// 5. --extensions path
// ---------------------------------------------------------------------------

test("--extensions: unsupported --track flag causes non-zero exit with message", (t) => {
  const { agentDir } = createFixture(t);

  const result = spawnUpdate(agentDir, ["--extensions", "--track", "latest-release"]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--extensions does not support/);
  assert.match(result.stderr, /--track/);
});

test("--extensions: protected normal-Pi config path causes non-zero exit with message", (t) => {
  const { dir } = createFixture(t);
  const protectedAgentDir = join(dir, ".pi", "agent");

  const result = spawnSync(
    process.execPath,
    [updateScript, "--extensions", "--dry-run", "--agent-dir", protectedAgentDir],
    {
      cwd: repoRoot,
      env: buildChildEnv(protectedAgentDir, { HOME: dir }),
      encoding: "utf8",
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /refusing to run The Last Harness extension update against normal Pi config root/,
  );
});

test("both extension update plans use the profile's private Pi executable", (t) => {
  const { dir } = createFixture(t);
  const agentDir = join(dir, "custom profile", "agent");
  mkdirSync(agentDir, { recursive: true });
  const piPath = runtimePiPathForAgent(agentDir);
  assert.equal(piPath, join(dir, "custom profile", "runtime", "bin", "pi"));
  for (const run of [spawnUpdate, spawnRecovery]) {
    const result = run(agentDir, ["--extensions", "--dry-run"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /The Last Harness extension update plan/);
    assert.ok(result.stdout.includes(`'${piPath}' 'update' '--extensions'`), result.stdout);
  }
});

test("--extensions holds legacy profile and project selections before invoking fake pi", (t) => {
  const { dir, agentDir } = createFixture(t);
  const project = join(dir, "project");
  const piLog = join(dir, "pi.log");
  mkdirSync(join(project, ".pi"), { recursive: true });
  writeSettings(agentDir, { packages: [legacyMcpSource] });
  writeSettings(join(project, ".pi"), { packages: [nativeMcpSource] });
  writeFakeRuntimePi(dir, piLog);

  const profileHeld = spawnUpdate(agentDir, ["--extensions"]);
  assert.notEqual(profileHeld.status, 0);
  assert.match(profileHeld.stderr, /MCP adapter extension update held/);
  assert.equal(existsSync(piLog), false);

  writeSettings(agentDir, { packages: [] });
  writeSettings(join(project, ".pi"), { packages: [legacyMcpSource] });
  const projectHeld = spawnUpdate(agentDir, ["--extensions"], {}, project);
  assert.notEqual(projectHeld.status, 0);
  assert.match(projectHeld.stderr, /MCP adapter extension update held/);
  assert.equal(existsSync(piLog), false);
});

test("--extensions and recovery hold project overrides with a shadowed unsafe global source", (t) => {
  const { dir, agentDir } = createFixture(t);
  const project = join(dir, "project");
  const piLog = join(dir, "pi.log");
  mkdirSync(join(project, ".pi"), { recursive: true });
  writeSettings(join(project, ".pi"), { packages: [nativeMcpSource] });
  writeFakeRuntimePi(dir, piLog);

  for (const globalSource of [legacyMcpSource, unpinnedMcpSource]) {
    writeSettings(agentDir, { packages: [globalSource] });
    const update = spawnUpdate(agentDir, ["--extensions"], {}, project);
    assert.notEqual(update.status, 0);
    assert.match(update.stderr, /MCP adapter extension update held/);
    assert.equal(existsSync(piLog), false);

    const recovery = spawnRecovery(agentDir, ["--extensions"], {}, project);
    assert.notEqual(recovery.status, 0);
    assert.match(recovery.stderr, /MCP adapter extension update held/);
    assert.equal(existsSync(piLog), false);
  }
});

test("normal and recovery updates trim npm specs before evaluating MCP migration", (t) => {
  const { dir, agentDir } = createFixture(t);
  const piLog = join(dir, "pi.log");
  writeFakeRuntimePi(dir, piLog);
  for (const entry of [
    "npm: pi-mcp-adapter@2.36.0",
    { source: "npm: @diegopetrucci/pi-mcp-adapter@2.36.0" },
    "npm: @diegopetrucci/pi-mcp-adapter@^5.0.0",
    { source: "npm: pi-mcp-adapter" },
  ]) {
    writeSettings(agentDir, { packages: [entry] });
    for (const run of [spawnUpdate, spawnRecovery]) {
      const result = run(agentDir, ["--extensions"], {}, dir);
      assert.notEqual(result.status, 0, `${run.name} allowed ${JSON.stringify(entry)}`);
      assert.match(result.stderr, /MCP adapter extension update held/);
      assert.equal(existsSync(piLog), false);
    }
  }

  writeInstalledMcpMetadata(agentDir, "5.0.0");
  writeSettings(agentDir, { packages: ["npm: @diegopetrucci/pi-mcp-adapter@"] });
  for (const run of [spawnUpdate, spawnRecovery]) {
    const result = run(agentDir, ["--extensions"], {}, dir);
    assert.match(result.stderr, /MCP adapter extension update held/);
    assert.equal(existsSync(piLog), false);
  }
  for (const source of [
    "npm: @diegopetrucci/pi-mcp-adapter@5.0.0",
    "npm: @diegopetrucci/pi-mcp-adapter",
  ]) {
    writeSettings(agentDir, { packages: [{ source }] });
    for (const run of [spawnUpdate, spawnRecovery]) {
      const result = run(agentDir, ["--extensions"], {}, dir);
      assert.equal(result.status, 0, result.stderr);
    }
  }
  assert.equal(readFileSync(piLog, "utf8"), "update --extensions\n".repeat(4));
});

test("--extensions permits exact native profile/project selections and records the real executor", (t) => {
  const { dir, agentDir } = createFixture(t);
  const project = join(dir, "project");
  const piLog = join(dir, "pi.log");
  mkdirSync(join(project, ".pi"), { recursive: true });
  writeSettings(agentDir, { packages: [nativeMcpSource] });
  writeSettings(join(project, ".pi"), { packages: [nativeMcpSource] });
  writeFakeRuntimePi(dir, piLog);

  const result = spawnUpdate(agentDir, ["--extensions"], {}, project);

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(readFileSync(piLog, "utf8"), "update --extensions\n");
});

test("--extensions rejects a ranged native selector even with a compatible warm cache", (t) => {
  const { dir, agentDir } = createFixture(t);
  const piLog = join(dir, "pi.log");
  writeSettings(agentDir, {
    packages: ["npm:@diegopetrucci/pi-mcp-adapter@^5.0.0"],
  });
  writeInstalledMcpMetadata(agentDir, bundledMcporterVersion);
  writeFakeRuntimePi(dir, piLog);

  const result = spawnUpdate(agentDir, ["--extensions"]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /MCP adapter extension update held/);
  assert.equal(existsSync(piLog), false);
});

test("Git identity matrix is anchored to the installed SDK source parser", () => {
  const sdkPackageManager = readFileSync(sdkPackageManagerScript, "utf8");
  const sdkGit = readFileSync(sdkGitScript, "utf8");

  assert.match(sdkPackageManager, /parseSource\(source\)/);
  assert.match(sdkPackageManager, /const gitParsed = parseGitUrl\(source\)/);
  assert.match(sdkGit, /function splitRef\(url\)/);
  assert.match(sdkGit, /export function parseGitUrl\(source\)/);
  assert.match(sdkGit, /git@/);
  assert.match(sdkGit, /https\?\|ssh\|git/);
});

test("main and recovery hold recognized MCP legacy and unresolved Git sources equally", (t) => {
  const sources = [
    {
      label: "GitHub tree and trailing slash",
      legacy: "https://github.com/diegopetrucci/pi-mcp-adapter/tree/v2.36.0",
      unresolved: "git:github.com/diegopetrucci/pi-mcp-adapter/",
      cachePath: "github.com/diegopetrucci/pi-mcp-adapter",
    },
    {
      label: "HTTPS",
      legacy: "https://github.com/diegopetrucci/pi-mcp-adapter.git#v2.36.0",
      unresolved: "https://github.com/diegopetrucci/pi-mcp-adapter.git",
      cachePath: "github.com/diegopetrucci/pi-mcp-adapter",
    },
    {
      label: "SCP",
      legacy: "git@github.com:diegopetrucci/pi-mcp-adapter.git@v2.36.0",
      unresolved: "git@github.com:diegopetrucci/pi-mcp-adapter.git",
      cachePath: "github.com/diegopetrucci/pi-mcp-adapter",
    },
    {
      label: "SSH",
      legacy: "ssh://git@github.com/diegopetrucci/pi-mcp-adapter.git#v2.36.0",
      unresolved: "ssh://git@github.com/diegopetrucci/pi-mcp-adapter.git",
      cachePath: "github.com/diegopetrucci/pi-mcp-adapter",
    },
    {
      label: "mixed-case HTTPS",
      legacy: "HTTPS://GITHUB.COM/DiegoPetrucci/PI-MCP-ADAPTER.git#v2.36.0",
      unresolved: "HTTPS://GITHUB.COM/DiegoPetrucci/PI-MCP-ADAPTER.git",
      cachePath: "github.com/DiegoPetrucci/PI-MCP-ADAPTER",
    },
  ];

  for (const { label, legacy, unresolved, cachePath } of sources) {
    for (const source of [legacy, unresolved]) {
      const { dir, agentDir } = createFixture(t);
      const piLog = join(dir, "pi.log");
      writeSettings(agentDir, { packages: [source] });
      writeInstalledGitMetadata(agentDir, cachePath, "2.36.0");
      writeFakeRuntimePi(dir, piLog);

      const update = spawnUpdate(agentDir, ["--extensions"]);
      assert.notEqual(update.status, 0, `${label} main unexpectedly ran\n${update.stdout}`);
      assert.match(update.stderr, /MCP adapter extension update held/);
      assert.equal(existsSync(piLog), false, `${label} main invoked fake pi`);

      const recovery = spawnRecovery(agentDir, ["--extensions"]);
      assert.notEqual(recovery.status, 0, `${label} recovery unexpectedly ran\n${recovery.stdout}`);
      assert.match(recovery.stderr, /MCP adapter extension update held/);
      assert.equal(existsSync(piLog), false, `${label} recovery invoked fake pi`);
    }
  }
});

test("main and recovery permit a recognized native Git ref with its matching cache", (t) => {
  const sources = [
    {
      source: "https://github.com/diegopetrucci/pi-mcp-adapter.git#v5.0.0",
      cachePath: "github.com/diegopetrucci/pi-mcp-adapter",
    },
    {
      source: "git@github.com:diegopetrucci/pi-mcp-adapter.git@v5.0.0",
      cachePath: "github.com/diegopetrucci/pi-mcp-adapter",
    },
    {
      source: "ssh://git@github.com/diegopetrucci/pi-mcp-adapter.git#v5.0.0",
      cachePath: "github.com/diegopetrucci/pi-mcp-adapter",
    },
    {
      source: "HTTPS://GITHUB.COM/DiegoPetrucci/PI-MCP-ADAPTER.git#v5.0.0",
      cachePath: "github.com/DiegoPetrucci/PI-MCP-ADAPTER",
    },
  ];

  for (const { source, cachePath } of sources) {
    const { dir, agentDir } = createFixture(t);
    const piLog = join(dir, "pi.log");
    writeSettings(agentDir, { packages: [source] });
    writeInstalledGitMetadata(agentDir, cachePath, "5.0.0");
    writeFakeRuntimePi(dir, piLog);

    const update = spawnUpdate(agentDir, ["--extensions"]);
    assert.equal(update.status, 0, `${source} main failed\n${update.stderr}`);
    const recovery = spawnRecovery(agentDir, ["--extensions"]);
    assert.equal(recovery.status, 0, `${source} recovery failed\n${recovery.stderr}`);
    assert.equal(readFileSync(piLog, "utf8"), "update --extensions\nupdate --extensions\n");
  }
});

test("main and recovery ignore unrelated sources containing the adapter name", (t) => {
  for (const source of [
    "npm:@example/pi-mcp-adapter-tools@2.36.0",
    "https://github.com/example/pi-mcp-adapter-tools.git#v2.36.0",
  ]) {
    const { dir, agentDir } = createFixture(t);
    const piLog = join(dir, "pi.log");
    writeSettings(agentDir, { packages: [source] });
    writeFakeRuntimePi(dir, piLog);

    const update = spawnUpdate(agentDir, ["--extensions"]);
    assert.equal(update.status, 0, `${source} main failed\n${update.stderr}`);
    const recovery = spawnRecovery(agentDir, ["--extensions"]);
    assert.equal(recovery.status, 0, `${source} recovery failed\n${recovery.stderr}`);
    assert.equal(readFileSync(piLog, "utf8"), "update --extensions\nupdate --extensions\n");
  }
});

// ---------------------------------------------------------------------------
// 6. PI_OFFLINE=1 without --dry-run refuses with error
// ---------------------------------------------------------------------------

test("recovery --extensions holds legacy and ranged MCP selections but runs exact native pins", (t) => {
  const { dir, agentDir } = createFixture(t);
  const piLog = join(dir, "pi.log");
  writeFakeRuntimePi(dir, piLog);
  writeSettings(agentDir, { packages: [legacyMcpSource] });

  const legacy = spawnRecovery(agentDir, ["--extensions"]);
  assert.notEqual(legacy.status, 0);
  assert.match(legacy.stderr, /MCP adapter extension update held/);
  assert.equal(existsSync(piLog), false);

  writeSettings(agentDir, {
    packages: ["npm:@diegopetrucci/pi-mcp-adapter@^5.0.0"],
  });
  const ranged = spawnRecovery(agentDir, ["--extensions"]);
  assert.notEqual(ranged.status, 0);
  assert.match(ranged.stderr, /MCP adapter extension update held/);
  assert.equal(existsSync(piLog), false);

  writeSettings(agentDir, { packages: [nativeMcpSource] });
  const native = spawnRecovery(agentDir, ["--extensions"]);
  assert.equal(native.status, 0, `${native.stdout}\n${native.stderr}`);
  assert.equal(readFileSync(piLog, "utf8"), "update --extensions\n");
});

test("PI_OFFLINE=1 without --dry-run refuses with 'PI_OFFLINE is set' error", (t) => {
  const { agentDir } = createFixture(t);
  writeInstallState(agentDir, {
    schemaVersion: 1,
    repo: "diegopetrucci/the-last-harness",
    track: "latest-release",
    packageSourceIsDefault: true,
  });

  const result = spawnUpdate(agentDir, ["--track", "latest-release"], { PI_OFFLINE: "1" });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PI_OFFLINE is set/);
});

test("all four install-state readers accept one leading UTF-8 BOM", async (t) => {
  const { dir, agentDir } = createFixture(t);
  const state = { repo: DEFAULT_REPO, track: "ref", ref: "audit-branch" };
  mkdirSync(join(agentDir, "tlh"));
  writeFileSync(join(agentDir, "tlh", "install-state.json"), "\uFEFF" + JSON.stringify(state));
  const options = { cwd: dir, env: buildChildEnv(agentDir, { HOME: dir }), encoding: "utf8" };
  const version = execFileSync(
    process.execPath,
    [
      join(repoRoot, "scripts/tlh-version.mjs"),
      "--json",
      "--agent-dir",
      agentDir,
      "--package-root",
      dir,
    ],
    options,
  );
  const info = JSON.parse(version);
  assert.equal(info.track, state.track);
  assert.equal(info.ref, state.ref);
  for (const script of [updateScript, recoveryScript]) {
    const preview = execFileSync(process.execPath, [script, "--dry-run"], options);
    assert.ok(preview.includes("Track: ref (audit-branch)"), preview);
  }
  const { readTlhInstallState } = await import("../extensions/the-last-harness/profile-state.js");
  await withEnv({ HOME: dir, PI_CODING_AGENT_DIR: agentDir }, () => {
    assert.deepEqual(readTlhInstallState(), state);
  });
});

test("standalone helpers and the extension recognize the installer's update tracks", (t) => {
  const { dir, agentDir } = createFixture(t);
  // Recovery and version reporting must keep working without the rest of the checkout.
  const recovery = join(dir, "recover-update.mjs");
  const version = join(dir, "tlh-version.mjs");
  const bootstrap = join(dir, "install.sh");
  copyFileSync(recoveryScript, recovery);
  copyFileSync(join(repoRoot, "scripts", "tlh-version.mjs"), version);
  copyFileSync(join(repoRoot, "install.sh"), bootstrap);
  const options = { cwd: dir, env: buildChildEnv(agentDir, { HOME: dir }), encoding: "utf8" };
  for (const track of [...DEFAULT_VALID_UPDATE_TRACKS, "stable", "REF", "unknown"]) {
    const valid = DEFAULT_VALID_UPDATE_TRACKS.includes(track);
    const state = {
      repo: DEFAULT_REPO,
      track,
      ref: "v1.2.3",
      packageSource: `git:github.com/${DEFAULT_REPO}@v1.2.3`,
      packageSourceIsDefault: true,
    };
    writeInstallState(agentDir, state);
    const info = execFileSync(
      process.execPath,
      [version, "--json", "--agent-dir", agentDir, "--package-root", dir],
      options,
    );
    assert.equal(JSON.parse(info).track, valid ? track : null, track);
    assert.equal(classifyTlhInstallState(state)?.kind !== "unknown", valid, track);
    const preview = spawnSync("bash", [bootstrap, "--dry-run", "--track", track], options);
    assert.equal(preview.status, valid ? 0 : 1, preview.stderr);
    if (!valid) assert.match(preview.stderr, /--track must be one of/);
    for (const script of [updateScript, recovery]) {
      const result = spawnSync(process.execPath, [script, "--dry-run"], options);
      if (!valid || track === "custom") {
        assert.notEqual(result.status, 0, track);
        assert.match(
          result.stderr,
          valid ? /custom update track/ : /Could not determine update track/,
        );
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.includes(`Track: ${track}`), result.stdout);
      }
    }
  }
});

test("normal and standalone updaters agree on stored and overridden targets", (t) => {
  const { agentDir } = createFixture(t);
  for (const custom of [false, true]) {
    writeInstallState(agentDir, {
      repo: "owner/example",
      ref: "main",
      track: "ref",
      packageSourceIsDefault: !custom,
      packageSource: custom ? "npm:example" : "git:github.com/owner/example@main",
    });
    for (const overrides of [
      [],
      ["--ref", "feature/one"],
      ["--ref", "feature/one", "--package-source", "npm:alternate"],
    ]) {
      const args = ["--dry-run", ...overrides];
      const normal = spawnUpdate(agentDir, args);
      const recovery = spawnRecovery(agentDir, args);
      const blocked = custom && overrides.length === 2;
      for (const result of [normal, recovery]) {
        if (blocked) {
          assert.notEqual(result.status, 0);
          assert.match(result.stderr, /custom package source/);
        } else {
          assert.equal(result.status, 0, result.stderr);
          assert.match(result.stdout, /Installer:/);
        }
      }
      if (!blocked) {
        // Only the normal updater previews the post-install settings changes.
        const plan = (output) =>
          output.split("\n").filter((line) => /^(Track|Installer|Would run):/.test(line));
        assert.equal(plan(normal.stdout).length, 3);
        assert.deepEqual(plan(recovery.stdout), plan(normal.stdout));
      }
    }
  }
});

test("both extension-only entrypoints reject target and installation options", (t) => {
  const { agentDir } = createFixture(t);
  for (const flag of [
    ["--track", "ref"],
    ["--ref", "main"],
    ["--repo", "owner/name"],
    ["--package-source", "npm:example"],
    ["--force"],
    ["--no-settings"],
    ["--no-wrapper"],
  ]) {
    for (const run of [spawnUpdate, spawnRecovery]) {
      const result = run(agentDir, ["--extensions", "--dry-run", ...flag]);
      assert.notEqual(result.status, 0);
      assert.ok(
        result.stderr.includes(flag[0]) && result.stderr.includes("--extensions"),
        result.stderr,
      );
    }
  }
});

test("both update entrypoints reject blank installers and HTTP errors before execution", (t) => {
  const { dir, agentDir } = createFixture(t);
  const mock = join(dir, "mock-fetch.mjs");
  writeFileSync(
    mock,
    `globalThis.fetch=async (_url,options)=>{
 if(!options.signal || !options.headers.Accept.includes("text/x-shellscript")) throw new Error("Missing request policy");
 return new Response("  ",{status:Number(process.env.RESPONSE_STATUS)});
 };`,
  );
  for (const run of [spawnUpdate, spawnRecovery]) {
    for (const status of ["200", "404"]) {
      const result = run(agentDir, ["--track", "ref", "--ref", "main"], {
        NODE_OPTIONS: '--import="' + mock + '"',
        RESPONSE_STATUS: status,
      });
      assert.notEqual(result.status, 0);
      assert.match(
        result.stderr,
        status === "200" ? /installer was empty/ : /failed to download installer \(404/,
      );
    }
  }
});

test("GitHub hash refs survive conversion to Pi install sources without a second decode", async () => {
  const { parseGitUrl } = await import(pathToFileURL(sdkGitScript).href);
  const base = "https://github.com/" + DEFAULT_REPO;
  for (const [hash, ref] of [
    ["feature%252Fa", "feature%2Fa"],
    ["feature%2Fa", "feature/a"],
  ]) {
    const source = base + "#" + hash;
    assert.equal(parseGitUrl(source).ref, ref);
    assert.equal(criticalGitSourceSpec(source).ref, ref);
    const install = parseGitUrl(gitSourceInstallSource(source));
    assert.equal(install.ref, ref);
    assert.equal(install.repo, base);
  }
  assert.equal(
    gitSourceInstallSource("https://git.example.com/acme/tool#feature%2Fa"),
    "git:https://git.example.com/acme/tool@feature%2Fa",
  );
});

test("settings-only update inference follows the installed Pi parser for GitHub refs", async (t) => {
  const { agentDir } = createFixture(t);
  const { parseGitUrl } = await import(pathToFileURL(sdkGitScript).href);
  for (const host of ["github.com", "git.example.com"]) {
    const source = `https://${host}/acme/tool@feature/tree/settings`;
    assert.equal(gitSourceInstallSource(source), source);
  }
  const base = "https://github.com/" + DEFAULT_REPO;
  for (const [source, ref, track] of [
    [base + "/tree/v0.54.0", "v0.54.0", "pinned-tag"],
    ["git:github.com/" + DEFAULT_REPO + "/tree/release", "release", "ref"],
    [base + "@feature%2Fa", "feature/a", "ref"],
    [base + "/tree/feature%2Fa", "feature/a", "ref"],
  ]) {
    const pi = parseGitUrl(source);
    assert.equal(pi.ref, ref);
    assert.equal(pi.path, DEFAULT_REPO);
    const spec = criticalGitSourceSpec(source, { agentDir });
    assert.equal(spec.repo, base);
    assert.equal(spec.ref, pi.ref);
    assert.equal(spec.targetDir, join(agentDir, "git", pi.host, pi.path));
    const install = parseGitUrl(gitSourceInstallSource(source));
    assert.equal(install.ref, ref);
    assert.equal(install.repo, base);
    writeSettings(agentDir, { packages: [{ source }] });
    const output = runUpdate(agentDir, ["--dry-run"]);
    assert.ok(output.includes(`Track: ${track} (${ref})`), output);
    const url =
      track === "pinned-tag"
        ? base + "/releases/download/" + ref + "/install.sh"
        : `https://raw.githubusercontent.com/${DEFAULT_REPO}/${ref}/install.sh`;
    assert.ok(output.includes("Installer: " + url), output);
  }
});

test("settings-only inference never guesses main for an ambiguous GitHub subpath", (t) => {
  const { agentDir } = createFixture(t);
  for (const suffix of [
    "/tree/",
    "/tree/branch/folder",
    "/blob/main/README.md",
    "@feature%2F..%2Fother",
  ]) {
    writeSettings(agentDir, { packages: ["https://github.com/" + DEFAULT_REPO + suffix] });
    const result = spawnUpdate(agentDir, ["--dry-run"]);
    assert.notEqual(result.status, 0, suffix);
    assert.doesNotMatch(result.stdout, /main\/install\.sh/);
  }
});

test("installer checkout paths agree with update inference for GitHub package spellings", (t) => {
  const { agentDir } = createFixture(t);
  for (const [source, ref, encodedRef] of [
    ["git:github.com/diegopetrucci/the-last-harness@main", "main"],
    ["git@github.com:diegopetrucci/the-last-harness.git#main", "main"],
    ["https://github.com/diegopetrucci/the-last-harness.git#main", "main"],
    ["git://github.com/diegopetrucci/the-last-harness.git#main", "main"],
    ["git:github.com/diegopetrucci/the-last-harness@fix@2", "fix@2", "fix%402"],
    ["https://github.com/diegopetrucci/the-last-harness.git#fix@2", "fix@2", "fix%402"],
    [
      "ssh://git@github.com/diegopetrucci/the-last-harness.git@fix/topic@2",
      "fix/topic@2",
      "fix/topic%402",
    ],
  ]) {
    const spec = criticalGitSourceSpec(source, { agentDir });
    assert.equal(
      spec.targetDir,
      join(agentDir, "git", "github.com", "diegopetrucci", "the-last-harness"),
    );
    assert.equal(spec.ref, ref);
    writeSettings(agentDir, { packages: [source] });
    const result = spawnUpdate(agentDir, ["--dry-run"]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`Track: ref (${ref})`), result.stdout);
    assert.ok(
      result.stdout.includes(
        `Installer: https://raw.githubusercontent.com/diegopetrucci/the-last-harness/${encodedRef ?? ref}/install.sh`,
      ),
      result.stdout,
    );
  }
  const otherHost = "git:example.org/diegopetrucci/the-last-harness@main";
  assert.ok(criticalGitSourceSpec(otherHost, { agentDir }));
  writeSettings(agentDir, { packages: [otherHost] });
  assert.notEqual(spawnUpdate(agentDir, ["--dry-run"]).status, 0);
});

test("update inference still supports git+ URLs from older settings", (t) => {
  const { agentDir } = createFixture(t);
  writeSettings(agentDir, {
    packages: ["git+https://github.com/diegopetrucci/the-last-harness.git#feature-x"],
  });
  assert.match(runUpdate(agentDir, ["--dry-run"]), /Track: ref \(feature-x\)/);
});
