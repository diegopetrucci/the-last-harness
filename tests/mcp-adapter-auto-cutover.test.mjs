import { offlineTkNodeOptions } from "./support/offline-tk.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  applyMcpAdapterAutoCutover,
  assessMcpAdapterAutoCutover,
  captureMcpAdapterAutoCutover,
} from "../scripts/lib/mcp-adapter-repair.mjs";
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
  bundledMcporterSource,
  bundledMcporterVersion,
  bundledMcporterVersionPattern,
} from "./support/bundled-pins.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const defaultsFile = join(repoRoot, "config", "default-extensions.json");
const nativeSource = bundledMcporterSource;
const nativeVersion = bundledMcporterVersion;
const legacySource = "npm:@diegopetrucci/pi-mcp-adapter@2.36.0";
const identity = "npm:@diegopetrucci/pi-mcp-adapter";
const adapterDir = (agentDir) =>
  join(agentDir, "npm", "node_modules", "@diegopetrucci", "pi-mcp-adapter");

function seedInstalled(agentDir, version) {
  const dir = adapterDir(agentDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "@diegopetrucci/pi-mcp-adapter", version }),
  );
}

const installedVersion = (agentDir) =>
  JSON.parse(readFileSync(join(adapterDir(agentDir), "package.json"), "utf8")).version;

// Fake pi: only an exact adapter `install` does anything; PI_MODE picks the behavior.
function fakePiBody() {
  return [
    'printf \'%s|%s|%s\\n\' "${PI_CODING_AGENT_DIR:-}" "$PWD" "$*" >>"${PI_LOG}"',
    'if [[ "${1:-}" == "--version" ]]; then printf \'%s\\n\' "$PI_FAKE_VERSION"; exit 0; fi',
    'if [[ "${1:-}" == "install" && "${2:-}" == npm:@diegopetrucci/pi-mcp-adapter@* ]]; then',
    '  v="${2##*@}"; d="${PI_CODING_AGENT_DIR}/npm/node_modules/@diegopetrucci/pi-mcp-adapter"; s="${PI_CODING_AGENT_DIR}/settings.json"',
    '  case "${PI_MODE:-ok}" in',
    "    fail) exit 1 ;;",
    '    invalidmeta) mkdir -p "$d"; printf "{not json" >"$d/package.json"; exit 0 ;;',
    '    wrongversion) v="5.0.2" ;;',
    '    globalfile) printf "{}" >"${PI_CODING_AGENT_DIR}/mcp.json" ;;',
    `    secret) printf '{"packages":[{"source":"npm:@diegopetrucci/pi-mcp-adapter@SENTINEL-SECRET","token":"SENTINEL-SECRET"}],"other":"SENTINEL-SECRET"}' >"$s"; exit 1 ;;`,
    `    secretbad) printf '{"other":"SENTINEL-SECRET" oops' >"$s"; exit 1 ;;`,
    '    concurrent) sed \'s/"packages": \\[/"concurrentEdit": true,\\n  "packages": [/\' "$s" >"$s.tmp" && mv "$s.tmp" "$s"; exit 1 ;;',
    `    clobber) sed "s#pi-mcp-adapter@${nativeVersion}#pi-mcp-adapter@2.36.0#" "$s" >"$s.tmp" && mv "$s.tmp" "$s" ;;`,
    "  esac",
    '  mkdir -p "$d"; printf \'{"name":"@diegopetrucci/pi-mcp-adapter","version":"%s"}\' "$v" >"$d/package.json"',
    "fi",
    "exit 0",
  ].join("\n");
}

function setup(
  t,
  { pin = legacySource, installed = "2.36.0", settings = {}, managed = true } = {},
) {
  const root = makeTempDir("tlh-mcp-auto-cutover-");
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
  for (const dir of [fakebin, templateDir]) writeFakePi(dir, fakePiBody());
  writeFakeNpmCiInstaller(fakebin, {
    npmLog: join(root, "npm.log"),
    templatePiPath: join(templateDir, "pi"),
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settingsPath = join(agentDir, "settings.json");
  writeFileSync(
    settingsPath,
    JSON.stringify({
      packages: Array.isArray(pin) ? pin : [pin],
      tlh: managed ? { defaultExtensionProvenance: { managedPackageIdentities: [identity] } } : {},
      ...settings,
    }),
  );
  if (installed) seedInstalled(agentDir, installed);
  const baseEnv = {
    HOME: homeDir,
    PATH: `${fakebin}:${process.env.PATH || ""}`,
    TLH_PACKAGE_SOURCE: packageDir,
    TLH_SKIP_GNOSIS_INSTALL: "1",
    NODE_OPTIONS: offlineTkNodeOptions,
    PI_LOG: piLog,
    PI_FAKE_VERSION: TLH_PINNED_PI_VERSION,
  };
  const run = (args = [], extraEnv = {}) =>
    runInstaller(
      ["--agent-dir", agentDir, "--bin-dir", binDir, "--no-wrapper", ...args],
      scrubInstallerEnv({ ...baseEnv, ...extraEnv }),
    );
  const commands = () => readPiLogRecords(piLog).map((record) => record.command);
  const adapterInstalls = () =>
    commands().filter((c) => c.startsWith("install npm:@diegopetrucci/pi-mcp-adapter")).length;
  const settingsNow = () => JSON.parse(readFileSync(settingsPath, "utf8"));
  const backups = () =>
    readdirSync(agentDir).filter((name) => name.startsWith("settings.json.backup-"));
  return {
    root,
    homeDir,
    agentDir,
    settingsPath,
    run,
    commands,
    adapterInstalls,
    settingsNow,
    backups,
    piLog,
  };
}

function guardStatus(agentDir) {
  return spawnSync(
    process.execPath,
    [
      join(repoRoot, "scripts", "lib", "mcp-adapter-cutover.mjs"),
      "--startup-guard",
      "--agent-dir",
      agentDir,
      "--defaults",
      defaultsFile,
      "--cwd",
      join(agentDir, "..", "project"),
    ],
    { encoding: "utf8", env: { ...process.env, HOME: join(agentDir, "..", "home") } },
  ).status;
}

const out = (r) => `${r.stdout}\n${r.stderr}`;
const adapterPins = (settings) =>
  settings.packages
    .map((p) => (typeof p === "string" ? p : JSON.stringify(p)))
    .filter((p) => p.includes("pi-mcp-adapter"));

test("eligible managed 2.36.0 profile moves to v5 on full install; second run is a no-op", (t) => {
  const flow = setup(t);
  const first = flow.run();
  assert.equal(first.status, 0, out(first));
  assert.deepEqual(adapterPins(flow.settingsNow()), [nativeSource]);
  assert.equal(installedVersion(flow.agentDir), nativeVersion);
  assert.ok(flow.backups().length >= 1);
  const backed = flow.backups().map((n) => readFileSync(join(flow.agentDir, n), "utf8"));
  assert.ok(backed.some((b) => b.includes(legacySource)));
  assert.match(
    out(first),
    new RegExp(`MCP adapter moved to v5 \\(${bundledMcporterVersionPattern}\\)`),
  );
  assert.match(out(first), /Restart any running tlh sessions/);
  assert.match(out(first), /docs\/mcp\.md/);
  assert.match(out(first), /gated only by project trust/);
  assert.match(out(first), /mcpScript is off by default/);
  assert.equal(guardStatus(flow.agentDir), 0);
  assert.ok(
    flow.settingsNow().tlh.defaultExtensionProvenance.managedPackageIdentities.includes(identity),
  );
  const installs = flow.adapterInstalls();
  assert.equal(installs, 1);

  for (const name of flow.backups()) rmSync(join(flow.agentDir, name), { force: true });
  const second = flow.run();
  assert.equal(second.status, 0, out(second));
  assert.equal(flow.adapterInstalls(), installs);
  assert.doesNotMatch(out(second), /MCP adapter moved to v5/);
});

test("warm below-floor pin: floor rewrite plus cutover lands on v5 with matching cache", (t) => {
  const flow = setup(t, { pin: "npm:@diegopetrucci/pi-mcp-adapter@2.30.0", installed: "2.30.0" });
  const result = flow.run();
  assert.equal(result.status, 0, out(result));
  assert.deepEqual(adapterPins(flow.settingsNow()), [nativeSource]);
  assert.equal(installedVersion(flow.agentDir), nativeVersion);
});

test("warm below-floor pin preceded by an entry merge-settings removes still cuts over", (t) => {
  const removed = "npm:@diegopetrucci/pi-fast@0.1.14";
  const flow = setup(t, {
    pin: [removed, "npm:@diegopetrucci/pi-mcp-adapter@2.30.0"],
    installed: "2.30.0",
    settings: {
      tlh: {
        defaultExtensionProvenance: { managedPackageIdentities: [identity] },
        disabledDefaultExtensions: ["fast"],
      },
    },
  });
  const result = flow.run();
  assert.equal(result.status, 0, out(result));
  assert.deepEqual(adapterPins(flow.settingsNow()), [nativeSource]);
  assert.ok(!flow.settingsNow().packages.includes(removed));
  assert.equal(installedVersion(flow.agentDir), nativeVersion);
});

test("failed pi install restores the legacy pin, stays launchable, exits nonzero", (t) => {
  const flow = setup(t);
  const result = flow.run([], { PI_MODE: "fail" });
  assert.notEqual(result.status, 0);
  assert.match(out(result), /MCP adapter v5 cutover failed: pi install failed/);
  assert.match(out(result), /Restored the previous adapter pin/);
  assert.deepEqual(adapterPins(flow.settingsNow()), [legacySource]);
  assert.equal(installedVersion(flow.agentDir), "2.36.0");
  assert.equal(guardStatus(flow.agentDir), 0);
  assert.ok(flow.backups().length >= 1);
  assert.ok(!flow.commands().some((c) => c.startsWith("update --extensions")));
});

test("pi install exit 0 but reverts the v5 pin: no success claim, no blind restore, v5 cache observable", (t) => {
  const flow = setup(t);
  const result = flow.run([], { PI_MODE: "clobber" });
  assert.notEqual(result.status, 0);
  assert.match(out(result), /does not hold the v5 pin/);
  assert.doesNotMatch(out(result), /MCP adapter moved to v5/);
  // Pi rewrote settings, so TLH must not restore over them (bytes differ from what TLH wrote).
  assert.match(out(result), /NOT restored automatically/);
  assert.deepEqual(adapterPins(flow.settingsNow()), [legacySource]);
  assert.equal(installedVersion(flow.agentDir), nativeVersion);
  assert.match(
    out(result),
    new RegExp(
      `Observed: adapter pin "?.*2\\.36\\.0.*installed adapter ${bundledMcporterVersionPattern}\\.`,
    ),
  );
  assert.ok(flow.backups().length >= 1);
  assert.ok(!flow.commands().some((c) => c.startsWith("update --extensions")));
});

test("child leaves invalid adapter metadata: nonzero, exact observed state, npm realign command", (t) => {
  const flow = setup(t);
  const result = flow.run([], { PI_MODE: "invalidmeta" });
  assert.notEqual(result.status, 0);
  const output = out(result);
  assert.match(
    output,
    new RegExp(
      `installed adapter is missing or unreadable \\(expected ${bundledMcporterVersionPattern}\\)`,
    ),
  );
  assert.ok(
    output.includes("Observed: adapter pin 2.36.0; installed adapter missing or unreadable."),
    output,
  );
  assert.match(
    output,
    /Run `npm install --prefix '[^']+\/agent\/npm' '@diegopetrucci\/pi-mcp-adapter@2\.36\.0'` FIRST to realign the cache, then `tlh update`/,
  );
  assert.doesNotMatch(output, /or retry/);
  assert.deepEqual(adapterPins(flow.settingsNow()), [legacySource]);
  assert.doesNotMatch(output, /MCP adapter moved to v5/);
});

test("global config created by pi install: rolled back, preview notice, realign guidance, nonzero", (t) => {
  const flow = setup(t);
  const result = flow.run([], { PI_MODE: "globalfile" });
  assert.notEqual(result.status, 0);
  const output = out(result);
  assert.match(output, /appeared during pi install/);
  assert.doesNotMatch(output, /MCP adapter moved to v5/);
  assert.match(output, /tlh defaults migrate-mcp/);
  assert.match(output, /Restored the previous adapter pin/);
  assert.match(
    output,
    /Run `npm install --prefix '[^']+\/agent\/npm' '@diegopetrucci\/pi-mcp-adapter@2\.36\.0'` FIRST to realign the cache, then `tlh update`/,
  );
  assert.deepEqual(adapterPins(flow.settingsNow()), [legacySource]);
  assert.equal(installedVersion(flow.agentDir), nativeVersion);
});

for (const mode of ["secret", "secretbad"]) {
  test(`failure output never echoes concurrently edited settings content (${mode})`, (t) => {
    const flow = setup(t);
    const result = flow.run([], { PI_MODE: mode });
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(out(result), /SENTINEL-SECRET/);
    assert.match(out(result), /NOT restored automatically/);
    assert.match(
      out(result),
      /Observed: adapter pin (custom selector|object entry|none|unreadable)/,
    );
  });
}

test("interrupted cutover (v5 pin written, install never ran, cache 2.36.0) is repaired by the next run", (t) => {
  const flow = setup(t, { pin: nativeSource, installed: "2.36.0" });
  assert.notEqual(guardStatus(flow.agentDir), 0);
  const result = flow.run();
  assert.equal(result.status, 0, out(result));
  assert.deepEqual(adapterPins(flow.settingsNow()), [nativeSource]);
  assert.equal(installedVersion(flow.agentDir), nativeVersion);
  assert.equal(guardStatus(flow.agentDir), 0);
});

test("pi install exit 0 but installed version mismatch: no success claim, legacy restored", (t) => {
  const flow = setup(t);
  const result = flow.run([], { PI_MODE: "wrongversion" });
  assert.notEqual(result.status, 0);
  assert.match(
    out(result),
    new RegExp(`installed adapter is 5\\.0\\.2 \\(expected ${bundledMcporterVersionPattern}\\)`),
  );
  assert.doesNotMatch(out(result), /MCP adapter moved to v5/);
  assert.deepEqual(adapterPins(flow.settingsNow()), [legacySource]);
  assert.equal(installedVersion(flow.agentDir), "5.0.2");
  assert.match(out(result), /Observed: adapter pin .*2\.36\.0.*installed adapter 5\.0\.2/);
});

test("concurrent settings change after TLH write: no blind restore, backup kept, nonzero", (t) => {
  const flow = setup(t);
  const result = flow.run([], { PI_MODE: "concurrent" });
  assert.notEqual(result.status, 0);
  const settings = flow.settingsNow();
  assert.equal(settings.concurrentEdit, true);
  assert.deepEqual(adapterPins(settings), [nativeSource]);
  assert.match(out(result), /NOT restored automatically/);
  assert.match(out(result), /Recovery:/);
  assert.match(out(result), /"stayOnLegacy": true/);
  assert.ok(flow.backups().length >= 1);
  assert.ok(!flow.commands().some((c) => c.startsWith("update --extensions")));
});

for (const [label, writeGlobal] of [
  ["mcp.json", (d) => writeFileSync(join(d, "mcp.json"), '{"mcpServers":{}}')],
  ["mcp-adapter.json", (d) => writeFileSync(join(d, "mcp-adapter.json"), "{}")],
  ["empty mcp.json", (d) => writeFileSync(join(d, "mcp.json"), "")],
  [
    "dangling mcp-adapter.json symlink",
    (d) => symlinkSync(join(d, "nowhere"), join(d, "mcp-adapter.json")),
  ],
]) {
  test(`global config present (${label}): not migrated, migrate-mcp preview notice`, (t) => {
    const flow = setup(t);
    writeGlobal(flow.agentDir);
    const result = flow.run();
    assert.equal(result.status, 0, out(result));
    assert.deepEqual(adapterPins(flow.settingsNow()), [legacySource]);
    assert.equal(flow.adapterInstalls(), 0);
    assert.match(result.stderr, /tlh defaults migrate-mcp/);
    assert.match(result.stderr, /preview/);
    assert.doesNotMatch(out(result), /MCP adapter moved to v5/);
  });
}

const skipCases = [
  ["project layer held", { projectSettings: "{not json" }],
  [
    "stayOnLegacy true",
    {
      settings: {
        tlh: {
          mcpAdapter: { stayOnLegacy: true },
          defaultExtensionProvenance: { managedPackageIdentities: [identity] },
        },
      },
    },
  ],
  ["unmanaged pin with --force", { managed: false, args: ["--force"] }],
  [
    "3.x pin",
    {
      pin: "npm:@diegopetrucci/pi-mcp-adapter@3.1.0",
      installed: "3.1.0",
      expectPins: ["npm:@diegopetrucci/pi-mcp-adapter@3.1.0"],
    },
  ],
  [
    "4.x pin",
    {
      pin: "npm:@diegopetrucci/pi-mcp-adapter@4.0.0",
      installed: "4.0.0",
      expectPins: ["npm:@diegopetrucci/pi-mcp-adapter@4.0.0"],
    },
  ],
  [
    "range pin",
    {
      pin: "npm:@diegopetrucci/pi-mcp-adapter@^2.36.0",
      expectPins: ["npm:@diegopetrucci/pi-mcp-adapter@^2.36.0"],
    },
  ],
  [
    "object pin",
    {
      pin: { source: legacySource, extensions: [] },
      expectPins: [JSON.stringify({ source: legacySource, extensions: [] })],
    },
  ],
  [
    "multi-entry",
    {
      pin: [legacySource, "npm:pi-mcp-adapter@2.10.0"],
      expectPins: [legacySource, "npm:pi-mcp-adapter@2.10.0"],
    },
  ],
  [
    "opted out via disabledDefaultExtensions",
    {
      settings: {
        tlh: {
          disabledDefaultExtensions: ["mcporter"],
          defaultExtensionProvenance: { managedPackageIdentities: [identity] },
        },
      },
      expectPins: [],
    },
  ],
  ["PI_OFFLINE", { env: { PI_OFFLINE: "1" } }],
  ["--no-settings", { args: ["--no-settings"] }],
];
for (const [label, opts] of skipCases) {
  test(`not advanced: ${label}`, (t) => {
    const flow = setup(t, opts);
    if (opts.projectSettings) {
      mkdirSync(join(flow.agentDir, ".pi"), { recursive: true });
      writeFileSync(join(flow.agentDir, ".pi", "settings.json"), opts.projectSettings);
    }
    const result = flow.run(opts.args ?? [], opts.env ?? {});
    assert.equal(result.status, 0, out(result));
    assert.deepEqual(adapterPins(flow.settingsNow()), opts.expectPins ?? [legacySource]);
    assert.equal(installedVersion(flow.agentDir), opts.installed ?? "2.36.0");
    assert.ok(!flow.commands().includes(`install ${nativeSource}`), flow.commands().join("\n"));
    assert.doesNotMatch(readFileSync(flow.settingsPath, "utf8"), /pi-mcp-adapter@5\./);
  });
}

test("--dry-run reports the planned cutover without writing", (t) => {
  const flow = setup(t);
  const before = readFileSync(flow.settingsPath, "utf8");
  const result = flow.run(["--dry-run"]);
  assert.equal(result.status, 0, out(result));
  assert.match(
    out(result),
    new RegExp(`Would move MCP adapter to v5 \\(2\\.36\\.0 -> ${bundledMcporterVersionPattern}\\)`),
  );
  assert.equal(readFileSync(flow.settingsPath, "utf8"), before);
  assert.equal(flow.backups().length, 0);
  assert.equal(installedVersion(flow.agentDir), "2.36.0");
});

test("global file appearing between eligibility check and commit aborts safely", (t) => {
  const flow = setup(t);
  const defaultsPath = defaultsFile;
  const config = {
    agentDir: flow.agentDir,
    homeDir: flow.homeDir,
    settingsPath: flow.settingsPath,
    dryRun: false,
    noSettings: false,
    env: {},
    supportFilePaths: { DEFAULT_EXTENSIONS_FILE: defaultsPath },
  };
  const pre = captureMcpAdapterAutoCutover(config);
  assert.equal(pre.kind, "eligible");
  const warnings = [];
  const installs = [];
  const before = readFileSync(flow.settingsPath, "utf8");
  applyMcpAdapterAutoCutover(config, pre, {
    log() {},
    warn: (m) => warnings.push(m),
    installExact: (s) => installs.push(s),
    beforeCommit: () => writeFileSync(join(flow.agentDir, "mcp.json"), "{}"),
  });
  assert.deepEqual(installs, []);
  assert.equal(readFileSync(flow.settingsPath, "utf8"), before);
  assert.equal(flow.backups().length, 0);
  assert.match(warnings.join("\n"), /aborted \(global-config\)/);
});

function unitConfig(flow, extra = {}) {
  return {
    agentDir: flow.agentDir,
    homeDir: flow.homeDir,
    settingsPath: flow.settingsPath,
    dryRun: false,
    noSettings: false,
    env: {},
    supportFilePaths: { DEFAULT_EXTENSIONS_FILE: defaultsFile },
    ...extra,
  };
}

function unitRun(flow, io = {}) {
  const config = unitConfig(flow);
  const pre = captureMcpAdapterAutoCutover(config);
  assert.equal(pre.kind, "eligible");
  const warnings = [];
  const installs = [];
  let error;
  try {
    applyMcpAdapterAutoCutover(config, pre, {
      log() {},
      warn: (m) => warnings.push(m),
      installExact: (source) => installs.push(source),
      ...io,
    });
  } catch (e) {
    error = e;
  }
  return { warnings, installs, error };
}

test("edit between final re-read and write: CAS conflict, no write, no pi install, cutover skipped", (t) => {
  const flow = setup(t);
  const edited = `${JSON.stringify({ ...flow.settingsNow(), userEdit: "keep" })}\n`;
  const { installs, warnings, error } = unitRun(flow, {
    beforeWrite: () => writeFileSync(flow.settingsPath, edited),
  });
  assert.equal(error, undefined);
  assert.deepEqual(installs, []);
  assert.match(warnings.join("\n"), /cutover skipped: settings\.json changed/);
  assert.equal(readFileSync(flow.settingsPath, "utf8"), edited);
  assert.deepEqual(adapterPins(flow.settingsNow()), [legacySource]);
  assert.equal(flow.backups().length, 0);
});

test("foreign settings lock at write time: cutover skipped like a conflict, no pi install", (t) => {
  const flow = setup(t);
  const before = readFileSync(flow.settingsPath, "utf8");
  const lock = `${flow.settingsPath}.lock`;
  const { installs, warnings, error } = unitRun(flow, {
    beforeWrite: () => mkdirSync(lock),
  });
  assert.equal(error, undefined);
  assert.deepEqual(installs, []);
  assert.match(warnings.join("\n"), /cutover skipped: settings\.json is locked/);
  assert.equal(readFileSync(flow.settingsPath, "utf8"), before);
  assert.equal(flow.backups().length, 0);
  rmSync(lock, { recursive: true });
});

test("no settings lock is held while pi install runs", (t) => {
  const flow = setup(t);
  let lockSeen;
  const { error } = unitRun(flow, {
    installExact: () => {
      lockSeen = existsSync(`${flow.settingsPath}.lock`);
      throw new Error("boom");
    },
  });
  assert.equal(lockSeen, false);
  assert.match(error?.message ?? "", /pi install failed/);
  assert.equal(existsSync(`${flow.settingsPath}.lock`), false);
});

test("global file appearing after the write and before pi install: rolled back by bytes, preview notice, throws", (t) => {
  const flow = setup(t);
  const before = readFileSync(flow.settingsPath, "utf8");
  const { installs, warnings, error } = unitRun(flow, {
    afterWrite: () => symlinkSync(join(flow.agentDir, "nowhere"), join(flow.agentDir, "mcp.json")),
  });
  assert.deepEqual(installs, []);
  assert.match(error?.message ?? "", /appeared before pi install/);
  assert.match(error.message, /Restored the previous adapter pin/);
  assert.equal(readFileSync(flow.settingsPath, "utf8"), before);
  assert.match(warnings.join("\n"), /tlh defaults migrate-mcp/);
  assert.equal(flow.backups().length, 1);
});

test("rollback CAS: an edit landing AFTER the rollback snapshot is refused, survives, and recovery steps print", (t) => {
  const flow = setup(t);
  let edited;
  let armed = false;
  const realOpenSync = fs.openSync;
  fs.openSync = (file, ...rest) => {
    const fd = realOpenSync(file, ...rest);
    if (armed && String(file).endsWith("settings.json")) {
      // First settings.json open after arming is the rollback snapshot read; replace the file
      // atomically (so the snapshot keeps the old bytes) before the commit re-reads it.
      armed = false;
      edited = `${readFileSync(flow.settingsPath, "utf8")}\n`;
      writeFileSync(`${flow.settingsPath}.edit`, edited);
      renameSync(`${flow.settingsPath}.edit`, flow.settingsPath);
    }
    return fd;
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.openSync = realOpenSync;
    syncBuiltinESMExports();
  });
  const { installs, error } = unitRun(flow, {
    afterWrite: () => {
      writeFileSync(join(flow.agentDir, "mcp-adapter.json"), "");
      armed = true;
    },
  });
  assert.deepEqual(installs, []);
  assert.match(error?.message ?? "", /NOT restored automatically/);
  assert.match(error.message, /stayOnLegacy/);
  assert.ok(edited, "edit was injected after the rollback snapshot");
  assert.equal(readFileSync(flow.settingsPath, "utf8"), edited);
});

test("a skipped cutover prints only the skip notice, never the 'Moving' line", (t) => {
  const flow = setup(t);
  const logs = [];
  const { warnings, error } = unitRun(flow, {
    log: (m) => logs.push(m),
    beforeWrite: () =>
      writeFileSync(
        flow.settingsPath,
        `${JSON.stringify({ ...flow.settingsNow(), userEdit: "keep" })}\n`,
      ),
  });
  assert.equal(error, undefined);
  assert.equal(
    logs.some((line) => /Moving MCP adapter/.test(line)),
    false,
  );
  assert.match(warnings.join("\n"), /cutover skipped/);
});

test("rollback compares exact bytes: a semantically equal reformat after pi install is not overwritten", (t) => {
  const flow = setup(t);
  let reformatted;
  const { error } = unitRun(flow, {
    installExact: () => {
      reformatted = JSON.stringify(JSON.parse(readFileSync(flow.settingsPath, "utf8")));
      writeFileSync(flow.settingsPath, reformatted);
      throw new Error("boom");
    },
  });
  assert.match(error?.message ?? "", /NOT restored automatically/);
  assert.equal(readFileSync(flow.settingsPath, "utf8"), reformatted);
  assert.equal(flow.backups().length, 1);
});

test("global file appearing between eligibility check and commit aborts safely", (t) => {
  const flow = setup(t);
  const before = readFileSync(flow.settingsPath, "utf8");
  const { installs, warnings, error } = unitRun(flow, {
    beforeCommit: () => writeFileSync(join(flow.agentDir, "mcp.json"), "{}"),
  });
  assert.equal(error, undefined);
  assert.deepEqual(installs, []);
  assert.equal(readFileSync(flow.settingsPath, "utf8"), before);
  assert.equal(flow.backups().length, 0);
  assert.match(warnings.join("\n"), /aborted \(global-config\)/);
});

test("floor exception applies only to the predicted pin transition", (t) => {
  const flow = setup(t, { pin: "npm:@diegopetrucci/pi-mcp-adapter@2.30.0", installed: "2.30.0" });
  const config = unitConfig(flow);
  const extension = JSON.parse(readFileSync(defaultsFile, "utf8")).find((e) => e.id === "mcporter");
  const pre = captureMcpAdapterAutoCutover(config);
  assert.equal(pre.kind, "eligible");
  assert.deepEqual(pre.floor, {
    from: "npm:@diegopetrucci/pi-mcp-adapter@2.30.0",
    to: legacySource,
    fromVersion: "2.30.0",
  });
  const withPin = (pin) => ({ ...flow.settingsNow(), packages: [pin] });
  const assess = (settings, floor) =>
    assessMcpAdapterAutoCutover(config, extension, settings, floor).kind;
  // No prediction => a pin/cache mismatch is a conflict.
  assert.equal(assess(withPin(legacySource)), "ineligible");
  // Predicted transition with matching pre-merge cache is tolerated.
  assert.equal(assess(withPin(legacySource), pre.floor), "eligible");
  // Non-predicted pin change (2.31.0) against the same cache stays ineligible.
  assert.equal(
    assess(withPin("npm:@diegopetrucci/pi-mcp-adapter@2.31.0"), pre.floor),
    "ineligible",
  );
  // Predicted pin but a cache that differs from the pre-merge pin stays ineligible.
  seedInstalled(flow.agentDir, "2.29.0");
  assert.equal(assess(withPin(legacySource), pre.floor), "ineligible");
  // A pin already at the floor yields no prediction.
  seedInstalled(flow.agentDir, "2.36.0");
  const flow2 = setup(t);
  assert.equal(captureMcpAdapterAutoCutover(unitConfig(flow2)).floor, undefined);
});

test("rollback leaving the floored pin against an older cache says realign FIRST, then tlh update", (t) => {
  const flow = setup(t, { pin: "npm:@diegopetrucci/pi-mcp-adapter@2.30.0", installed: "2.30.0" });
  const result = flow.run([], { PI_MODE: "fail" });
  assert.notEqual(result.status, 0);
  assert.deepEqual(adapterPins(flow.settingsNow()), [legacySource]);
  assert.equal(installedVersion(flow.agentDir), "2.30.0");
  assert.match(out(result), /FIRST to realign the cache, then `tlh update`/);
  assert.doesNotMatch(out(result), /or retry/);
});

test("successful cutover preserves -builtin:mcp and its managed marker exactly", (t) => {
  const flow = setup(t);
  const result = flow.run();
  assert.equal(result.status, 0, out(result));
  const after = flow.settingsNow();
  assert.ok(after.extensions.includes("-builtin:mcp"));
  assert.equal(after.tlh.builtinMcpExclusionManaged, true);
  // The state the cutover started from (held profile after merge) kept the same values.
  const backups = flow
    .backups()
    .map((n) => JSON.parse(readFileSync(join(flow.agentDir, n), "utf8")));
  const preCutover = backups.find((b) => b.packages.includes(legacySource) && b.extensions);
  assert.ok(preCutover, "expected a backup of the post-merge held settings");
  assert.deepEqual(preCutover.extensions, after.extensions);
  assert.equal(preCutover.tlh.builtinMcpExclusionManaged, true);
  assert.deepEqual(after.tlh.defaultExtensionProvenance, preCutover.tlh.defaultExtensionProvenance);
});

test("tlh doctor --repair cannot trigger the cutover", (t) => {
  const flow = setup(t);
  const repairResult = spawnSync(
    process.execPath,
    [
      join(repoRoot, "scripts", "tlh-doctor.mjs"),
      "--repair",
      "--agent-dir",
      flow.agentDir,
      "--package-root",
      repoRoot,
    ],
    {
      encoding: "utf8",
      env: scrubInstallerEnv({
        HOME: flow.homeDir,
        PATH: `${flow.root}/fakebin:${process.env.PATH}`,
        PI_LOG: flow.piLog,
        PI_FAKE_VERSION: TLH_PINNED_PI_VERSION,
      }),
    },
  );
  assert.ok(repairResult.status !== null, out(repairResult));
  assert.deepEqual(adapterPins(flow.settingsNow()), [legacySource]);
  assert.equal(installedVersion(flow.agentDir), "2.36.0");
  assert.equal(flow.adapterInstalls(), 0);
  assert.doesNotMatch(out(repairResult), /MCP adapter moved to v5/);
});

test("tlh update --extensions cannot trigger the cutover", (t) => {
  const flow = setup(t);
  writeFakePi(join(flow.root, "runtime", "bin"), fakePiBody());
  const result = spawnSync(
    process.execPath,
    [join(repoRoot, "scripts", "tlh-update.mjs"), "--extensions", "--agent-dir", flow.agentDir],
    {
      encoding: "utf8",
      env: scrubInstallerEnv({
        HOME: flow.homeDir,
        PATH: `${flow.root}/fakebin:${process.env.PATH}`,
        PI_LOG: flow.piLog,
        PI_FAKE_VERSION: TLH_PINNED_PI_VERSION,
      }),
    },
  );
  assert.ok(result.status !== null, out(result));
  assert.deepEqual(adapterPins(flow.settingsNow()), [legacySource]);
  assert.equal(installedVersion(flow.agentDir), "2.36.0");
  assert.equal(flow.adapterInstalls(), 0);
  assert.doesNotMatch(out(result), /MCP adapter moved to v5/);
});

test("merge-settings alone leaves an eligible held profile on the legacy pin", (t) => {
  const flow = setup(t);
  const merge = spawnSync(
    process.execPath,
    [
      join(repoRoot, "scripts", "merge-settings.mjs"),
      join(repoRoot, "config", "settings.defaults.json"),
      "--settings",
      flow.settingsPath,
      "--default-extensions",
      defaultsFile,
    ],
    { encoding: "utf8", env: { ...process.env, HOME: flow.homeDir } },
  );
  assert.equal(merge.status, 0, out(merge));
  assert.deepEqual(adapterPins(flow.settingsNow()), [legacySource]);
});
