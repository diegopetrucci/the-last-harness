import { offlineTkNodeOptions } from "./support/offline-tk.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  installDefaultExtensions,
  preInstallNpmDefaultExtensions,
} from "../scripts/tlh-install.mjs";
import {
  evaluateMcpAdapterCutover,
  mcpAdapterStartupGuardNotice,
} from "../scripts/lib/mcp-adapter-cutover.mjs";
import { packageSourcePiSource } from "../scripts/lib/tlh-install-package-source.mjs";
import { mcpAdapterStartupHoldMessage } from "../scripts/lib/mcp-adapter-repair.mjs";
import { runMcpAdapterMigration } from "../scripts/lib/mcp-adapter-migration.mjs";
import {
  TLH_PINNED_PI_VERSION,
  runInstaller,
  scrubInstallerEnv,
  writeFakeNpmCiInstaller,
  writeFakePi,
  writeFakeTk,
} from "./install-stage1-core-test-helpers.mjs";
import { makeTempDir, readPiLogRecords } from "./install-stage1-test-helpers.mjs";
import {
  assertPiCommands,
  makeDefaultExtensionInstallConfig,
} from "./install-stage1-default-extensions-test-helpers.mjs";
import {
  bundledMcporterSource,
  bundledMcporterVersion,
  escapeRegExp,
} from "./support/bundled-pins.mjs";

const nativeSource = bundledMcporterSource;
const nativeVersion = bundledMcporterVersion;
const nativeVersionPattern = new RegExp(`pi-mcp-adapter@${escapeRegExp(nativeVersion)}`, "u");
const legacySource = "npm:@diegopetrucci/pi-mcp-adapter@2.36.0";
const helperSource = "npm:fixture-helper@1.0.0";
const canonicalIdentity = "npm:@diegopetrucci/pi-mcp-adapter";
const repoRoot = resolve(import.meta.dirname, "..");
const defaultsScript = join(repoRoot, "scripts", "tlh-defaults.mjs");
const defaultExtensionsPath = join(repoRoot, "config", "default-extensions.json");

function defaultsCommand(config, command = "sources") {
  return spawnSync(
    process.execPath,
    [
      defaultsScript,
      "--settings",
      config.settingsPath,
      "--defaults",
      config.supportFilePaths.DEFAULT_EXTENSIONS_FILE,
      command,
    ],
    {
      cwd: repoRoot,
      env: {
        ...config.env,
        HOME: config.env.HOME,
        PI_CODING_AGENT_DIR: config.agentDir,
        TLH_AGENT_DIR: config.agentDir,
      },
      encoding: "utf8",
    },
  );
}

function mcpDefaults() {
  return [
    {
      id: "mcporter",
      source: nativeSource,
      replaces: [legacySource],
    },
    { id: "fixture-helper", source: helperSource },
  ];
}

function mergeSettings(config, defaultsPath) {
  return spawnSync(
    process.execPath,
    [
      join(repoRoot, "scripts", "merge-settings.mjs"),
      defaultsPath,
      "--settings",
      config.settingsPath,
      "--package-source",
      packageSourcePiSource(config.packageSource, { agentDir: config.agentDir }),
      "--default-extensions",
      config.supportFilePaths.DEFAULT_EXTENSIONS_FILE,
      "--quiet",
    ],
    {
      cwd: repoRoot,
      env: {
        ...config.env,
        HOME: config.env.HOME,
        PI_CODING_AGENT_DIR: config.agentDir,
        TLH_AGENT_DIR: config.agentDir,
      },
      encoding: "utf8",
    },
  );
}

function loggingPiBody({ rejectMcp = false, failBulk = false } = {}) {
  return [
    'printf \'%s|%s|%s\\n\' "${PI_CODING_AGENT_DIR:?}" "$(pwd -P)" "$*" >>"${PI_LOG}"',
    rejectMcp
      ? '[[ "$*" != *"pi-mcp-adapter"* ]] || { printf \'held MCP source executed\\n\' >&2; exit 91; }'
      : "",
    failBulk
      ? '[[ "$*" != "update --extensions" ]] || { printf \'bulk refresh failed\\n\' >&2; exit 92; }'
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function loggingNpmBody() {
  return 'printf \'%s\\n\' "$*" >>"${AGENT_DIR}/npm.log"';
}

function assertNoMcpSource(text) {
  assert.doesNotMatch(text, /pi-mcp-adapter/u);
  assert.doesNotMatch(text, new RegExp(escapeRegExp(nativeVersion), "u"));
}

function assertOriginalBytes(before) {
  for (const [path, bytes] of before) assert.deepEqual(readFileSync(path), bytes, path);
}

test("installer fixtures hold legacy pins across source selection, batch/fallback, and pre-install", (t) => {
  const { config, agentDir, piLog } = makeDefaultExtensionInstallConfig(t, {
    defaultExtensions: mcpDefaults(),
    settings: { packages: [legacySource, helperSource] },
    fakePiBody: loggingPiBody({ rejectMcp: true, failBulk: true }),
    fakeNpmBody: loggingNpmBody(),
  });
  const legacyConfig = join(agentDir, "mcp.json");
  writeFileSync(
    legacyConfig,
    '{\n  "mcpServers": {"fixture": {"command": "fixture-command"}}\n}\n',
  );
  const before = new Map([
    [config.settingsPath, readFileSync(config.settingsPath)],
    [legacyConfig, readFileSync(legacyConfig)],
  ]);

  const sources = defaultsCommand(config);
  assert.equal(sources.status, 0, `${sources.stdout}\n${sources.stderr}`);
  assert.match(sources.stderr, /MCP adapter cutover held/u);
  assertNoMcpSource(sources.stdout);
  assertNoMcpSource(sources.stderr);

  installDefaultExtensions(config);
  assertPiCommands(piLog, agentDir, [`update ${helperSource}`]);
  assertNoMcpSource(readFileSync(piLog, "utf8"));

  preInstallNpmDefaultExtensions(config);
  const npmLog = readFileSync(join(agentDir, "npm.log"), "utf8");
  assert.match(npmLog, /fixture-helper@1\.0\.0/u);
  assertNoMcpSource(npmLog);
  assertOriginalBytes(before);
});

test("fresh selection announces v5, cold pre-install is fake, and warm profiles stay untouched", (t) => {
  const { config, agentDir, piLog } = makeDefaultExtensionInstallConfig(t, {
    defaultExtensions: mcpDefaults(),
    settings: {
      packages: [helperSource],
      theme: "user-theme",
      userField: "fixture-user-value",
    },
    fakePiBody: loggingPiBody(),
    fakeNpmBody: loggingNpmBody(),
  });
  const legacyConfig = join(agentDir, "mcp.json");
  const legacyBytes = Buffer.from('{"fixture":"preserve"}\n');
  writeFileSync(legacyConfig, legacyBytes);
  const preMergeBefore = new Map([
    [config.settingsPath, readFileSync(config.settingsPath)],
    [legacyConfig, readFileSync(legacyConfig)],
  ]);

  const sources = defaultsCommand(config);
  assert.equal(sources.status, 0, `${sources.stdout}\n${sources.stderr}`);
  assert.match(sources.stderr, /fresh component choice/u);
  assert.match(
    sources.stdout,
    new RegExp(nativeSource.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
  );
  assertOriginalBytes(preMergeBefore);

  const fixtureDefaultsPath = join(config.agentDir, "..", "settings.defaults.json");
  const fixtureDefaults = JSON.parse(
    readFileSync(join(repoRoot, "config", "settings.defaults.json"), "utf8"),
  );
  fixtureDefaults.fixtureDefault = "fixture-default";
  writeFileSync(fixtureDefaultsPath, `${JSON.stringify(fixtureDefaults, null, 2)}\n`);
  const merge = mergeSettings(config, fixtureDefaultsPath);
  assert.equal(merge.status, 0, `${merge.stdout}\n${merge.stderr}`);
  const mergedSettings = JSON.parse(readFileSync(config.settingsPath, "utf8"));
  assert.equal(mergedSettings.fixtureDefault, "fixture-default");
  assert.equal(mergedSettings.theme, "user-theme");
  assert.equal(mergedSettings.userField, "fixture-user-value");
  assert.equal(mergedSettings.packages.includes(nativeSource), true);
  assert.equal(mergedSettings.packages.includes(helperSource), true);
  assert.equal(readFileSync(legacyConfig).equals(legacyBytes), true);
  const before = new Map([
    [config.settingsPath, readFileSync(config.settingsPath)],
    [legacyConfig, readFileSync(legacyConfig)],
  ]);

  installDefaultExtensions(config);
  assertPiCommands(piLog, agentDir, []);
  preInstallNpmDefaultExtensions(config);
  const npmLogPath = join(agentDir, "npm.log");
  const coldNpmLog = readFileSync(npmLogPath, "utf8");
  assert.match(coldNpmLog, nativeVersionPattern);
  const npmRoot = join(agentDir, "npm");
  assert.equal(existsSync(npmRoot), true);
  writeFileSync(join(npmRoot, "warm-sentinel"), "preserve-warm\n");
  const warmLogBefore = readFileSync(npmLogPath);

  preInstallNpmDefaultExtensions(config);
  assert.deepEqual(readFileSync(npmLogPath), warmLogBefore);
  assert.equal(readFileSync(join(npmRoot, "warm-sentinel"), "utf8"), "preserve-warm\n");
  assertOriginalBytes(before);
});

test("acknowledged migration selects v5, while rollback re-holds the old source and preserves bytes", (t) => {
  const { config, agentDir, piLog } = makeDefaultExtensionInstallConfig(t, {
    defaultExtensions: mcpDefaults(),
    settings: {
      packages: [legacySource],
      owner: "fixture-owner",
      tlh: { defaultExtensionProvenance: { managedPackageIdentities: [canonicalIdentity] } },
    },
    fakePiBody: loggingPiBody({ rejectMcp: true }),
    fakeNpmBody: loggingNpmBody(),
  });
  const legacyConfig = join(agentDir, "mcp.json");
  const legacyBytes = Buffer.from(
    '{\n  // migration fixture bytes\n  "mcpServers": {"fixture": {"command": "fixture-command"}}\n}\n',
  );
  writeFileSync(legacyConfig, legacyBytes);
  const settingsBeforeMigration = readFileSync(config.settingsPath);

  const migration = runMcpAdapterMigration({
    settingsPath: realpathSync(config.settingsPath),
    defaultExtensionsPath,
    apply: true,
    acknowledgeUnverifiedMcpConfigs: true,
    homeDir: config.env.HOME,
  });
  assert.equal(migration.exitCode, 0, migration.output);
  const migratedNative = join(agentDir, "mcp-adapter.json");
  assert.equal(readFileSync(migratedNative).equals(legacyBytes), true);
  assert.equal(readFileSync(legacyConfig).equals(legacyBytes), true);
  const migratedSettings = JSON.parse(readFileSync(config.settingsPath, "utf8"));
  assert.equal(migratedSettings.packages[0], nativeSource);

  let sources = defaultsCommand(config);
  assert.equal(sources.status, 0, `${sources.stdout}\n${sources.stderr}`);
  assert.match(sources.stdout, nativeVersionPattern);
  assert.doesNotMatch(sources.stderr, /cutover held/u);

  installDefaultExtensions(config);
  assertPiCommands(piLog, agentDir, []);
  preInstallNpmDefaultExtensions(config);
  assert.match(readFileSync(join(agentDir, "npm.log"), "utf8"), nativeVersionPattern);

  const rollbackSettings = JSON.parse(readFileSync(config.settingsPath, "utf8"));
  rollbackSettings.packages = [legacySource];
  writeFileSync(config.settingsPath, `${JSON.stringify(rollbackSettings, null, 2)}\n`);
  rmSync(join(agentDir, "npm"), { recursive: true, force: true });
  rmSync(join(agentDir, "npm.log"), { force: true });
  writeFileSync(piLog, "", "utf8");
  sources = defaultsCommand(config);
  assert.equal(sources.status, 0, `${sources.stdout}\n${sources.stderr}`);
  assert.match(sources.stderr, /cutover held/u);
  assertNoMcpSource(sources.stdout);
  assertNoMcpSource(sources.stderr);

  installDefaultExtensions(config);
  preInstallNpmDefaultExtensions(config);
  assertNoMcpSource(readFileSync(piLog, "utf8"));
  assert.equal(existsSync(join(agentDir, "npm.log")), false);
  assert.equal(readFileSync(legacyConfig).equals(legacyBytes), true);
  assert.equal(readFileSync(migratedNative).equals(legacyBytes), true);
  assert.equal(settingsBeforeMigration.includes(Buffer.from(legacySource)), true);
});

const stalePin = "npm:@diegopetrucci/pi-mcp-adapter@5.0.2";

function seedInstalledAdapter(agentDir, version) {
  mkdirSync(join(agentDir, "npm"), { recursive: true });
  writeFileSync(
    join(agentDir, "npm", "package.json"),
    JSON.stringify({ dependencies: { "@diegopetrucci/pi-mcp-adapter": `^${version}` } }),
  );
  const dir = join(agentDir, "npm", "node_modules", "@diegopetrucci", "pi-mcp-adapter");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "@diegopetrucci/pi-mcp-adapter", version }),
  );
}

// Fake pi: `update` is a no-op for pinned npm packages (as upstream Pi); only an
// exact adapter `install` materializes a version. `mode` controls what that does.
function flowPiBody(mode) {
  return [
    'printf \'%s|%s|%s\\n\' "${PI_CODING_AGENT_DIR:-}" "$PWD" "$*" >>"${PI_LOG}"',
    'if [[ "${1:-}" == "--version" ]]; then printf \'%s\\n\' "$PI_FAKE_VERSION"; exit 0; fi',
    'if [[ "${1:-}" == "install" && "${2:-}" == npm:@diegopetrucci/pi-mcp-adapter@* ]]; then',
    `  grep -q "pi-mcp-adapter@${nativeVersion}" "\${PI_CODING_AGENT_DIR}/settings.json" && printf merged >>"\${PI_LOG}.merged"`,
    '  v="${2##*@}"; d="${PI_CODING_AGENT_DIR}/npm/node_modules/@diegopetrucci/pi-mcp-adapter"',
    mode === "fail" ? "  exit 1" : "",
    mode === "stale"
      ? "  :"
      : '  mkdir -p "$d"; printf \'{"name":"@diegopetrucci/pi-mcp-adapter","version":"%s"}\' "$v" >"$d/package.json"',
    // Like real npm: installing anything else into the root restores a listed, missing dependency.
    'elif [[ "${1:-}" == "install" && "${2:-}" == npm:* ]]; then',
    '  r="${PI_CODING_AGENT_DIR}/npm"; d="$r/node_modules/@diegopetrucci/pi-mcp-adapter"',
    `  if grep -qs "pi-mcp-adapter" "$r/package.json" && [[ ! -e "$d" ]]; then mkdir -p "$d"; printf '{"name":"@diegopetrucci/pi-mcp-adapter","version":"${nativeVersion}"}' >"$d/package.json"; fi`,
    "fi",
    "exit 0",
  ].join("\n");
}

function setupFlow(
  t,
  { pin, installed, mode = "materialize", wrapper = false, managed = true, env: extraEnv = {} },
) {
  const root = makeTempDir("tlh-mcp-repair-flow-");
  const homeDir = join(root, "home");
  const agentDir = join(root, "agent");
  const binDir = join(root, "bin");
  const fakebin = join(root, "fakebin");
  const packageDir = join(root, "package-source");
  const templateDir = join(root, "pi-template");
  const piLog = join(root, "pi.log");
  for (const dir of [homeDir, packageDir, templateDir, agentDir])
    mkdirSync(dir, { recursive: true });
  writeFakeTk(fakebin);
  for (const dir of [fakebin, templateDir]) writeFakePi(dir, flowPiBody(mode));
  writeFakeNpmCiInstaller(fakebin, {
    npmLog: join(root, "npm.log"),
    templatePiPath: join(templateDir, "pi"),
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      packages: [pin, "npm:unpinned"],
      tlh: {
        defaultExtensionProvenance: {
          managedPackageIdentities: managed ? [canonicalIdentity] : [],
        },
      },
    }),
  );
  seedInstalledAdapter(agentDir, installed);
  const env = scrubInstallerEnv({
    HOME: homeDir,
    PATH: `${fakebin}:${process.env.PATH || ""}`,
    TLH_PACKAGE_SOURCE: packageDir,
    TLH_SKIP_GNOSIS_INSTALL: "1",
    NODE_OPTIONS: offlineTkNodeOptions,
    PI_LOG: piLog,
    PI_FAKE_VERSION: TLH_PINNED_PI_VERSION,
    ...extraEnv,
  });
  const installerArgs = ["--agent-dir", agentDir, "--bin-dir", binDir];
  if (!wrapper) installerArgs.push("--no-wrapper");
  // Backup names have one-second resolution, so back-to-back runs would collide.
  const clearBackups = () => {
    for (const name of readdirSync(agentDir)) {
      if (name.startsWith("settings.json.backup-")) rmSync(join(agentDir, name), { force: true });
    }
  };
  const run = (args = []) => {
    clearBackups();
    return runInstaller([...installerArgs, ...args], env);
  };
  const commands = () => readPiLogRecords(piLog).map((record) => record.command);
  const adapterInstalls = () => commands().filter((c) => c === `install ${nativeSource}`).length;
  return { run, clearBackups, root, env, agentDir, binDir, commands, adapterInstalls, piLog };
}

function startupNoticeFor(agentDir, homeDir = agentDir) {
  const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
  const extension = JSON.parse(readFileSync(defaultExtensionsPath, "utf8")).find(
    (entry) => entry.id === "mcporter",
  );
  return mcpAdapterStartupGuardNotice(
    evaluateMcpAdapterCutover(settings, extension, { agentDir, homeDir }),
  );
}

for (const [label, pin, installed] of [
  [`fresh upgrade (managed 5.0.2 pin advances to ${nativeVersion})`, stalePin, "5.0.2"],
  [`already-stuck profile (pin ${nativeVersion}, installed 5.0.2)`, nativeSource, "5.0.2"],
  [
    `already-migrated profile (pin ${nativeVersion}, installed pre-v5 2.36.0)`,
    nativeSource,
    "2.36.0",
  ],
]) {
  test(`installer flow repairs stale native adapter: ${label}`, (t) => {
    const flow = setupFlow(t, { pin, installed });
    const first = flow.run();
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);

    const commands = flow.commands();
    const installIndex = commands.indexOf(`install ${nativeSource}`);
    assert.notEqual(installIndex, -1, commands.join("\n"));
    const refreshIndex = commands.findIndex((c) => c.startsWith("update --extensions"));
    assert.notEqual(refreshIndex, -1, commands.join("\n"));
    assert.ok(installIndex < refreshIndex, "repair install must precede the extension refresh");
    // Pin was already merged to the bundled native version when the repair install ran.
    assert.equal(readFileSync(`${flow.piLog}.merged`, "utf8"), "merged");
    const settings = JSON.parse(readFileSync(join(flow.agentDir, "settings.json"), "utf8"));
    assert.equal(settings.packages.includes(nativeSource), true);
    assert.equal(
      settings.tlh.defaultExtensionProvenance.managedPackageIdentities.includes(canonicalIdentity),
      true,
    );
    assert.equal(startupNoticeFor(flow.agentDir, join(flow.agentDir, "..", "home")), undefined);
    assert.equal(flow.adapterInstalls(), 1);

    const second = flow.run();
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    assert.equal(flow.adapterInstalls(), 1);
  });
}

for (const [pinned, installed, reinstalls] of [
  ["5.5.0", nativeVersion, 0],
  ["5.5.0", "5.0.0", 1],
  ["5.0.0", "5.5.0", 1],
]) {
  test(`installer flow repairs an older 5.x pin ${pinned} with ${installed} installed (gh-1106)`, (t) => {
    const flow = setupFlow(t, { pin: `${canonicalIdentity}@${pinned}`, installed });
    const homeDir = join(flow.agentDir, "..", "home");
    assert.match(startupNoticeFor(flow.agentDir, homeDir) ?? "", /launch held/u);

    const result = flow.run();
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const settings = JSON.parse(readFileSync(join(flow.agentDir, "settings.json"), "utf8"));
    assert.equal(settings.packages.includes(nativeSource), true);
    assert.equal(startupNoticeFor(flow.agentDir, homeDir), undefined);
    assert.equal(flow.adapterInstalls(), reinstalls);
  });
}

test("installer flow warns and keeps startup held when pi install leaves metadata stale", (t) => {
  const flow = setupFlow(t, { pin: stalePin, installed: "5.0.2", mode: "stale" });
  const result = flow.run();
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(flow.adapterInstalls(), 1);
  assert.match(result.stderr, /MCP adapter repair.*npm install/u);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /install repaired/u);
  assert.match(
    startupNoticeFor(flow.agentDir, join(flow.agentDir, "..", "home")) ?? "",
    /launch held/u,
  );
});

// gh-1106: a finished install that the wrapper's startup guard would refuse fails.
const readyPattern = /The Last Harness is ready/u;
const lockPath = (flow) => join(flow.root, ".tlh-profile-operation.lock");
const settingsOf = (flow) => join(flow.agentDir, "settings.json");

function assertHeld(flow, result) {
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 1, output);
  assert.doesNotMatch(output, readyPattern);
  assert.match(result.stderr, /error: The install finished, but TLH won't start/u);
  assert.ok(result.stderr.includes(settingsOf(flow)), output);
  const state = JSON.parse(readFileSync(join(flow.agentDir, "tlh", "install-state.json"), "utf8"));
  assert.equal(state.installPhase, "ready");
  assert.equal(existsSync(lockPath(flow)), false);
}

// Run `tlh update` against this checkout's installer instead of a download.
function runUpdate(flow) {
  const fetchPreload = join(flow.root, "stub-update-fetch.mjs");
  const installer = `#!/usr/bin/env bash\nexec "${process.execPath}" "${join(repoRoot, "scripts", "tlh-install.mjs")}" "$@"\n`;
  writeFileSync(
    fetchPreload,
    `globalThis.fetch = async () => ({ ok: true, status: 200, statusText: "OK", text: async () => ${JSON.stringify(installer)} });\n`,
  );
  flow.clearBackups();
  return spawnSync(
    process.execPath,
    [
      "--import",
      fetchPreload,
      join(repoRoot, "scripts", "tlh-update.mjs"),
      "--agent-dir",
      flow.agentDir,
      "--bin-dir",
      flow.binDir,
      "--track",
      "ref",
      "--ref",
      "main",
      "--package-source",
      flow.env.TLH_PACKAGE_SOURCE,
    ],
    { cwd: flow.root, env: flow.env, encoding: "utf8" },
  );
}

for (const [label, pinned, installed, managed] of [
  ["a pin newer than the release", "99.0.0", nativeVersion, true],
  ["an unmanaged older pin", "5.5.0", nativeVersion, false],
]) {
  test(`tlh update fails on ${label} and the printed fix works (gh-1106)`, (t) => {
    const pin = `${canonicalIdentity}@${pinned}`;
    const flow = setupFlow(t, { pin, installed, managed, wrapper: true });
    assert.equal(flow.run().status, 1);

    const result = runUpdate(flow);
    assertHeld(flow, result);
    assert.doesNotMatch(result.stderr, /--verbose/u);
    assert.ok(
      result.stderr.includes(
        `${settingsOf(flow)} selects pi-mcp-adapter ${pinned}, but the installed version is ${installed}. Set the pi-mcp-adapter version in ${settingsOf(flow)} to ${installed}.`,
      ),
      result.stderr,
    );

    const settings = readFileSync(settingsOf(flow), "utf8");
    writeFileSync(settingsOf(flow), settings.replace(pin, `${canonicalIdentity}@${installed}`));
    const homeDir = join(flow.root, "home");
    assert.equal(startupNoticeFor(flow.agentDir, homeDir), undefined);
    const fixed = runUpdate(flow);
    assert.equal(fixed.status, 0, `${fixed.stdout}\n${fixed.stderr}`);
    assert.match(fixed.stdout, readyPattern);
  });
}

for (const [label, options, projectLayer, advice] of [
  [
    "a failed reinstall",
    { mode: "fail" },
    false,
    "Resolve the adapter reinstall problem reported above, then run `tlh update` again.",
  ],
  [
    "PI_OFFLINE",
    { env: { PI_OFFLINE: "1" } },
    false,
    "PI_OFFLINE is set, so the adapter was not reinstalled; run `tlh update` online, without PI_OFFLINE.",
  ],
  ["a held profile project layer", {}, true, undefined],
]) {
  test(`installer advises a rerun after ${label} (gh-1106)`, (t) => {
    const flow = setupFlow(t, { pin: stalePin, installed: "5.0.2", wrapper: true, ...options });
    const layer = join(flow.agentDir, ".pi", "settings.json");
    if (projectLayer) {
      mkdirSync(join(flow.agentDir, ".pi"));
      writeFileSync(layer, JSON.stringify({ packages: [legacySource] }));
    }
    const result = flow.run();
    assertHeld(flow, result);
    const expected =
      advice ??
      `The adapter reinstall is skipped while ${layer} is unreadable or selects an older or unverified pi-mcp-adapter, so fix that file first, then run \`tlh update\`.`;
    assert.ok(
      result.stderr.includes(
        `selects pi-mcp-adapter ${nativeVersion}, but the installed version is 5.0.2. ${expected}`,
      ),
      result.stderr,
    );
  });
}

for (const [label, options] of [
  ["a repairable profile", { pin: `${canonicalIdentity}@5.5.0`, installed: nativeVersion }],
  ["a healthy profile", { pin: nativeSource, installed: nativeVersion }],
  ["a deliberate 2.36.0 pin", { pin: legacySource, installed: "2.36.0", managed: false }],
  [
    "a filtered-out adapter the guard accepts",
    { pin: { source: nativeSource, extensions: [] }, installed: nativeVersion },
  ],
]) {
  test(`installer with a wrapper still succeeds for ${label} (gh-1106)`, (t) => {
    const flow = setupFlow(t, { ...options, wrapper: true });
    const result = flow.run();
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, readyPattern);
    assert.doesNotMatch(result.stderr, /won't start/u);
  });
}

for (const flag of ["--dry-run", "--no-wrapper", "--no-settings"]) {
  test(`installer skips the startup check with ${flag} (gh-1106)`, (t) => {
    const flow = setupFlow(t, {
      pin: `${canonicalIdentity}@99.0.0`,
      installed: nativeVersion,
      wrapper: true,
    });
    const result = flow.run([flag]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, readyPattern);
    assert.doesNotMatch(result.stderr, /won't start/u);
  });
}

const adapterDir = (flow) =>
  join(flow.agentDir, "npm", "node_modules", "@diegopetrucci", "pi-mcp-adapter");
const homeOf = (flow) => join(flow.root, "home");

function assertAccepted(flow, result) {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, readyPattern);
  assert.equal(startupNoticeFor(flow.agentDir, homeOf(flow)), undefined);
  // The real flow's npm install restores the deleted package.
  const restored = JSON.parse(readFileSync(join(adapterDir(flow), "package.json"), "utf8"));
  assert.equal(restored.version, nativeVersion);
}

for (const pinned of [nativeVersion, "5.5.0"]) {
  test(`unreadable adapter under a ${pinned} pin: deleting the folder works (gh-1106)`, (t) => {
    const pin = `${canonicalIdentity}@${pinned}`;
    const flow = setupFlow(t, { pin, installed: nativeVersion, wrapper: true });
    writeFileSync(join(adapterDir(flow), "package.json"), "");

    const result = flow.run();
    assertHeld(flow, result);
    // The managed older pin has already moved to the release's version.
    assert.ok(
      result.stderr.includes(
        `${settingsOf(flow)} selects pi-mcp-adapter ${nativeVersion}, and the installed copy in ${adapterDir(flow)} can't be read. Delete that folder, then run \`tlh update\`.`,
      ),
      result.stderr,
    );
    rmSync(adapterDir(flow), { recursive: true });
    assertAccepted(flow, flow.run());
  });
}

test("unreadable adapter under a prerelease pin: the printed fix works (gh-1106)", (t) => {
  const beta = `${nativeVersion}-beta.1`;
  const pin = `${canonicalIdentity}@${beta}`;
  const flow = setupFlow(t, { pin, installed: beta, wrapper: true });

  const result = flow.run();
  assertHeld(flow, result);
  assert.ok(
    result.stderr.includes(
      `selects no exact release version of pi-mcp-adapter, and the installed copy in ${adapterDir(flow)} can't be read. Set the pi-mcp-adapter entry to ${nativeSource}, delete that folder, then run \`tlh update\`.`,
    ),
    result.stderr,
  );
  const settings = readFileSync(settingsOf(flow), "utf8");
  writeFileSync(settingsOf(flow), settings.replace(pin, nativeSource));
  rmSync(adapterDir(flow), { recursive: true });
  assertAccepted(flow, flow.run());
});

test("an unverifiable range entry: the general advice works (gh-1106)", (t) => {
  const pin = `${canonicalIdentity}@^5.0.0`;
  const flow = setupFlow(t, { pin, installed: nativeVersion, managed: false, wrapper: true });
  rmSync(join(flow.agentDir, "npm"), { recursive: true });

  const result = flow.run();
  assertHeld(flow, result);
  assert.ok(
    result.stderr.includes(
      `could not be verified against the installed package. Keep one adapter entry with an exact version (this release uses ${nativeSource}), then run \`tlh update\`.`,
    ),
    result.stderr,
  );
  const settings = readFileSync(settingsOf(flow), "utf8");
  writeFileSync(settingsOf(flow), settings.replace(pin, nativeSource));
  const fixed = flow.run();
  assert.equal(fixed.status, 0, `${fixed.stdout}\n${fixed.stderr}`);
  assert.equal(startupNoticeFor(flow.agentDir, homeOf(flow)), undefined);
});

test("startup hold check ignores its own errors but not unreadable settings (gh-1106)", (t) => {
  const root = makeTempDir("tlh-mcp-hold-check-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = {
    agentDir: root,
    homeDir: root,
    env: {},
    settingsPath: join(root, "settings.json"),
    supportFilePaths: { DEFAULT_EXTENSIONS_FILE: join(root, "missing.json") },
  };
  writeFileSync(config.settingsPath, "{}");
  assert.equal(mcpAdapterStartupHoldMessage(config), undefined);
  writeFileSync(config.settingsPath, '{ "secret": nope');
  const message = mcpAdapterStartupHoldMessage(config);
  assert.match(message, /won't start.*could not verify profile settings/u);
  assert.doesNotMatch(message, /secret/u);
});
