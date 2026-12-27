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
  assertPiCommands(piLog, agentDir, ["update --extensions"]);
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
  preInstallNpmDefaultExtensions(config);
  assert.match(readFileSync(join(agentDir, "npm.log"), "utf8"), nativeVersionPattern);
  assertNoMcpSource(readFileSync(piLog, "utf8"));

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
    mode === "stale"
      ? "  :"
      : '  mkdir -p "$d"; printf \'{"name":"@diegopetrucci/pi-mcp-adapter","version":"%s"}\' "$v" >"$d/package.json"',
    "fi",
    "exit 0",
  ].join("\n");
}

function setupFlow(t, { pin, installed, mode = "materialize" }) {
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
      packages: [pin],
      tlh: { defaultExtensionProvenance: { managedPackageIdentities: [canonicalIdentity] } },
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
  });
  const run = () => {
    for (const name of readdirSync(agentDir)) {
      if (name.startsWith("settings.json.backup-")) rmSync(join(agentDir, name), { force: true });
    }
    return runInstaller(["--agent-dir", agentDir, "--bin-dir", binDir, "--no-wrapper"], env);
  };
  const commands = () => readPiLogRecords(piLog).map((record) => record.command);
  const adapterInstalls = () => commands().filter((c) => c === `install ${nativeSource}`).length;
  return { run, agentDir, commands, adapterInstalls, piLog };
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
