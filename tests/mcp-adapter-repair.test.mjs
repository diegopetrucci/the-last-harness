import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  planMcpAdapterExactPinRepair,
  repairMcpAdapterExactPin,
} from "../scripts/lib/mcp-adapter-repair.mjs";
import {
  bundledMcporterNewerVersion,
  bundledMcporterSource,
  bundledMcporterVersion,
  escapeRegExp,
} from "./support/bundled-pins.mjs";

const name = "@diegopetrucci/pi-mcp-adapter";
const identity = `npm:${name}`;
const target = bundledMcporterSource;
const currentVersion = bundledMcporterVersion;
const newerVersion = bundledMcporterNewerVersion;
const extension = { id: "mcporter", source: target, replaces: [], aliases: [] };

function profile(t, installed) {
  const agentDir = mkdtempSync(join(tmpdir(), "tlh-repair-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  if (installed) {
    const dir = join(agentDir, "npm", "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: installed }));
  }
  return agentDir;
}

const managed = { tlh: { defaultExtensionProvenance: { managedPackageIdentities: [identity] } } };
const withPackages = (packages, extra = managed) => ({ packages, ...extra });

const cases = [
  ["stale managed pin", "5.0.2", withPackages([target]), {}, "repair"],
  ["installed newer (no downgrade)", newerVersion, withPackages([target]), {}, "skip"],
  ["installed equal", currentVersion, withPackages([target]), {}, "skip"],
  ["unmanaged pin", "5.0.2", withPackages([target], {}), {}, "skip"],
  ["pin newer than manifest", "5.0.2", withPackages([`${identity}@${newerVersion}`]), {}, "skip"],
  ["pin older than manifest", "5.0.2", withPackages([`${identity}@5.0.2`]), {}, "skip"],
  ["pre-v5 installed", "4.9.0", withPackages([target]), {}, "repair"],
  ["pre-v5 installed 2.36.0", "2.36.0", withPackages([target]), {}, "repair"],
  ["pre-v5 installed, unmanaged", "2.36.0", withPackages([target], {}), {}, "skip"],
  ["pre-v5 pin", "2.36.0", withPackages([`${identity}@2.36.0`]), {}, "skip"],
  ["range selector", "5.0.2", withPackages([`${identity}@^${currentVersion}`]), {}, "skip"],
  ["duplicate selections", "5.0.2", withPackages([target, `${identity}@5.0.2`]), {}, "skip"],
  ["package-filtered", "5.0.2", withPackages([{ source: target, extensions: [] }]), {}, "skip"],
  [
    "filtered selection (!**)",
    "5.0.2",
    withPackages([{ source: target, extensions: ["!**"] }]),
    {},
    "skip",
  ],
  [
    "skills-filtered selection",
    "5.0.2",
    withPackages([{ source: target, skills: [] }]),
    {},
    "skip",
  ],
  [
    "autoload:false object entry",
    "5.0.2",
    withPackages([{ source: target, autoload: false }]),
    {},
    "skip",
  ],
  ["source-only object entry", "5.0.2", withPackages([{ source: target }]), {}, "repair"],
  [
    "disabled default",
    "5.0.2",
    withPackages([target], {
      ...managed,
      tlh: { ...managed.tlh, disabledDefaultExtensions: ["mcporter"] },
    }),
    {},
    "skip",
  ],
  ["project layer held", "5.0.2", withPackages([target]), { projectLayerHeld: true }, "skip"],
  ["missing installed metadata", undefined, withPackages([target]), {}, "skip"],
];

for (const [label, installed, settings, extra, expected] of cases) {
  test(`planMcpAdapterExactPinRepair: ${label} -> ${expected}`, (t) => {
    const agentDir = profile(t, installed);
    const plan = planMcpAdapterExactPinRepair({
      agentDir,
      homeDir: agentDir,
      settings,
      extension,
      projectLayerHeld: false,
      ...extra,
    });
    assert.equal(plan.action, expected, JSON.stringify(plan));
  });
}

function repairConfig(agentDir, overrides = {}) {
  const defaultsPath = join(agentDir, "defaults.json");
  writeFileSync(defaultsPath, JSON.stringify([extension]));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify(withPackages([target])));
  return {
    agentDir,
    homeDir: agentDir,
    settingsPath: join(agentDir, "settings.json"),
    dryRun: false,
    noSettings: false,
    env: {},
    supportFilePaths: { DEFAULT_EXTENSIONS_FILE: defaultsPath },
    ...overrides,
  };
}

function runRepair(config, installExact) {
  const calls = { install: [], warn: [], log: [] };
  repairMcpAdapterExactPin(config, {
    log: (m) => calls.log.push(m),
    warn: (m) => calls.warn.push(m),
    installExact: (source) => {
      calls.install.push(source);
      installExact?.(source);
    },
  });
  return calls;
}

for (const [label, overrides] of [
  ["--dry-run", { dryRun: true }],
  ["PI_OFFLINE", { env: { PI_OFFLINE: "1" } }],
  ["--no-settings", { noSettings: true }],
]) {
  test(`repairMcpAdapterExactPin does not install under ${label}`, (t) => {
    const agentDir = profile(t, "5.0.2");
    const calls = runRepair(repairConfig(agentDir, overrides));
    assert.deepEqual(calls.install, []);
  });
}

test("repairMcpAdapterExactPin skips when the project layer holds", (t) => {
  const agentDir = profile(t, "5.0.2");
  mkdirSync(join(agentDir, ".pi"));
  writeFileSync(join(agentDir, ".pi", "settings.json"), "{not json");
  const calls = runRepair(repairConfig(agentDir));
  assert.deepEqual(calls.install, []);
});

test("repairMcpAdapterExactPin warns instead of claiming success when metadata stays stale", (t) => {
  const agentDir = profile(t, "5.0.2");
  const calls = runRepair(repairConfig(agentDir));
  assert.deepEqual(calls.install, [target]);
  assert.equal(calls.warn.length, 1);
  assert.match(
    calls.warn[0],
    new RegExp(`is 5\\.0\\.2 \\(pinned ${escapeRegExp(currentVersion)}\\).*npm install`, "u"),
  );
  assert.equal(
    calls.log.some((m) => /repaired/u.test(m)),
    false,
  );
});

test("repairMcpAdapterExactPin warns when pi install fails", (t) => {
  const agentDir = profile(t, "5.0.2");
  const calls = runRepair(repairConfig(agentDir), () => {
    throw new Error("boom");
  });
  assert.match(calls.warn[0], /repair failed \(boom\).*npm install/u);
});

for (const [label, afterInstall, expected] of [
  ["missing", () => {}, /missing or unreadable/u],
  ["invalid", (dir) => writeFileSync(join(dir, "package.json"), "{nope"), /missing or unreadable/u],
  [
    "wrong version",
    (dir) => writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "5.4.0" })),
    new RegExp(`is 5\\.4\\.0 \\(pinned ${escapeRegExp(currentVersion)}\\)`, "u"),
  ],
]) {
  test(`repairMcpAdapterExactPin warns when post-install metadata is ${label}`, (t) => {
    const agentDir = profile(t, "5.0.2");
    const dir = join(agentDir, "npm", "node_modules", name);
    const calls = runRepair(repairConfig(agentDir), () => {
      rmSync(join(dir, "package.json"));
      afterInstall(dir);
    });
    assert.equal(calls.warn.length, 1);
    assert.match(calls.warn[0], expected);
    assert.match(calls.warn[0], /npm install --prefix '.*' '@diegopetrucci/u);
    assert.equal(
      calls.log.some((m) => /repaired/u.test(m)),
      false,
    );
  });
}

test("repairMcpAdapterExactPin logs success only when installed version equals the pin", (t) => {
  const agentDir = profile(t, "5.0.2");
  const dir = join(agentDir, "npm", "node_modules", name);
  const calls = runRepair(repairConfig(agentDir), () =>
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: currentVersion })),
  );
  assert.deepEqual(calls.warn, []);
  assert.equal(
    calls.log.some((m) => new RegExp(`repaired to ${escapeRegExp(currentVersion)}`, "u").test(m)),
    true,
  );
});

test("repair is refused when <agentDir>/npm symlinks into the normal Pi config", (t) => {
  const home = mkdtempSync(join(tmpdir(), "tlh-repair-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const piNpm = join(home, ".pi", "agent", "npm");
  const dir = join(piNpm, "node_modules", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "5.0.2" }));
  const agentDir = join(home, "profile");
  mkdirSync(agentDir);
  symlinkSync(piNpm, join(agentDir, "npm"));
  const plan = planMcpAdapterExactPinRepair({
    agentDir,
    homeDir: home,
    settings: withPackages([target]),
    extension,
    projectLayerHeld: false,
  });
  assert.deepEqual(plan, { action: "skip", reason: "unsafe-npm-root" });
  const calls = runRepair(repairConfig(agentDir, { homeDir: home }));
  assert.deepEqual(calls.install, []);
});

test("repair is refused when the adapter dir symlinks outside the profile", (t) => {
  const agentDir = profile(t, undefined);
  const outside = profile(t, "5.0.2");
  mkdirSync(join(agentDir, "npm", "node_modules", "@diegopetrucci"), { recursive: true });
  symlinkSync(
    join(outside, "npm", "node_modules", name),
    join(agentDir, "npm", "node_modules", name),
  );
  const calls = runRepair(repairConfig(agentDir));
  assert.deepEqual(calls.install, []);
});

test("repair is refused when node_modules symlinks out and the adapter dir links back in", (t) => {
  const agentDir = profile(t, undefined);
  const outside = profile(t, undefined);
  const inside = join(agentDir, "inside-adapter");
  mkdirSync(inside);
  writeFileSync(join(inside, "package.json"), JSON.stringify({ name, version: "5.0.2" }));
  mkdirSync(join(outside, "@diegopetrucci"), { recursive: true });
  symlinkSync(inside, join(outside, "@diegopetrucci", "pi-mcp-adapter"));
  mkdirSync(join(agentDir, "npm"));
  symlinkSync(outside, join(agentDir, "npm", "node_modules"));
  const plan = planMcpAdapterExactPinRepair({
    agentDir,
    homeDir: agentDir,
    settings: withPackages([target]),
    extension,
    projectLayerHeld: false,
  });
  assert.deepEqual(plan, { action: "skip", reason: "unsafe-npm-root" });
  assert.deepEqual(runRepair(repairConfig(agentDir)).install, []);
});

test("repair is refused when the agent dir is under the normal Pi config, even without npm", (t) => {
  const home = mkdtempSync(join(tmpdir(), "tlh-repair-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agentDir = join(home, ".pi", "agent-like");
  mkdirSync(agentDir, { recursive: true });
  const plan = planMcpAdapterExactPinRepair({
    agentDir,
    homeDir: home,
    settings: withPackages([target]),
    extension,
    projectLayerHeld: false,
  });
  assert.deepEqual(plan, { action: "skip", reason: "unsafe-npm-root" });
  assert.deepEqual(runRepair(repairConfig(agentDir, { homeDir: home })).install, []);
});
