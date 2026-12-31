import assert from "node:assert/strict";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { TLH_PINNED_PI_VERSION } from "./install-stage1-core-test-helpers.mjs";
import {
  bundledMcporterIdentity,
  bundledMcporterNewerVersion,
  bundledMcporterVersion,
  bundledMcporterVersionPattern,
  escapeRegExp,
} from "./support/bundled-pins.mjs";
import { renderWrapper } from "../scripts/tlh-wrapper.mjs";
import { makeInjectedScripts } from "./support/settings-cas-inject.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const doctorScript = join(repoRoot, "scripts", "tlh-doctor.mjs");
const mergeSettingsScript = join(repoRoot, "scripts", "merge-settings.mjs");
const settingsDefaultsPath = join(repoRoot, "config", "settings.defaults.json");
const defaultExtensionsPath = join(repoRoot, "config", "default-extensions.json");
const harnessPackage = "git:github.com/diegopetrucci/the-last-harness";
const branchHarnessPackage = "git:github.com/diegopetrucci/the-last-harness@feature/doctor-source";

function tempFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "tlh-doctor-test-"));
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  const runtimeDir = join(root, "runtime");
  const fakebin = join(root, "fakebin");
  mkdirSync(home, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(fakebin, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, agentDir, runtimeDir, fakebin };
}

function writeExecutable(path, content) {
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

function runDoctor(args, options = {}) {
  const env = { ...process.env, ...options.env };
  return spawnSync(process.execPath, [doctorScript, ...args], {
    cwd: options.cwd || repoRoot,
    encoding: "utf8",
    env,
  });
}

function runFixtureDoctor(fixture, { packageRoot = repoRoot, repair = false, cwd, extraEnv } = {}) {
  const result = runDoctor(
    [
      ...(repair ? ["--repair"] : []),
      "--agent-dir",
      fixture.agentDir,
      "--package-root",
      packageRoot,
    ],
    {
      cwd,
      env: {
        HOME: fixture.home,
        PATH: `${fixture.fakebin}:${process.env.PATH}`,
        EXA_API_KEY: "hidden",
        ...extraEnv,
      },
    },
  );
  return { result, output: `${result.stdout}\n${result.stderr}` };
}

function configureHealthyFixture(t) {
  const fixture = tempFixture(t);
  const settingsPath = join(fixture.agentDir, "settings.json");
  writeFileSync(settingsPath, "{}\n", "utf8");

  const mergeResult = spawnSync(
    process.execPath,
    [
      mergeSettingsScript,
      settingsDefaultsPath,
      "--settings",
      settingsPath,
      "--default-extensions",
      defaultExtensionsPath,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agentDir },
    },
  );
  assert.equal(mergeResult.status, 0, `${mergeResult.stdout}\n${mergeResult.stderr}`);

  const subagentsDir = join(fixture.agentDir, "tlh", "agents", "subagents");
  mkdirSync(dirname(subagentsDir), { recursive: true });
  cpSync(join(repoRoot, "agents", "subagents"), subagentsDir, { recursive: true });

  const runtimeBin = join(fixture.runtimeDir, "bin");
  const runtimeLib = join(fixture.runtimeDir, "lib");
  mkdirSync(runtimeBin, { recursive: true });
  mkdirSync(runtimeLib, { recursive: true });
  writeExecutable(join(runtimeBin, "pi"), `#!/bin/sh\necho 'pi ${TLH_PINNED_PI_VERSION}'\n`);
  // Copy the shipped lock into the runtime so the lockfile check passes OK.
  cpSync(
    join(repoRoot, "config", "pi-runtime", "package-lock.json"),
    join(runtimeLib, "package-lock.json"),
  );
  writeFileSync(
    join(fixture.runtimeDir, ".tlh-runtime-owned"),
    JSON.stringify(
      {
        schemaVersion: 1,
        packageName: "@earendil-works/pi-coding-agent",
        runtimeAbsPath: realpathSync(fixture.runtimeDir),
        origin: "created",
      },
      null,
      2,
    ),
  );

  mkdirSync(join(fixture.agentDir, "tlh"), { recursive: true });
  writeFileSync(
    join(fixture.agentDir, "tlh", "install-state.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        repo: "diegopetrucci/the-last-harness",
        track: "ref",
        ref: "main",
      },
      null,
      2,
    ),
  );

  writeExecutable(
    join(fixture.fakebin, "gn"),
    `#!/bin/sh
case "$1 $2" in
  "help plan"|"help review") exit 0 ;;
  *) exit 1 ;;
esac
`,
  );
  writeExecutable(
    join(fixture.fakebin, "tk"),
    `#!/bin/sh
case "$1" in
  help|--help|-h)
    echo 'Usage: tk <command> [args]'
    echo 'ticket system'
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`,
  );
  writeExecutable(join(fixture.fakebin, "gh"), "#!/bin/sh\nexit 0\n");

  mkdirSync(join(fixture.agentDir, "extensions", "pi-web-access"), { recursive: true });
  writeFileSync(
    join(fixture.agentDir, "extensions", "pi-web-access", "settings.json"),
    JSON.stringify({ exaApiKey: "hidden" }, null, 2),
  );
  writeFileSync(
    join(fixture.agentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { demo: { command: "node", args: ["server.js"] } } }, null, 2),
  );

  return fixture;
}

function createFakeDoctorPackageRoot(root, { gnosisDelayMs = 0 } = {}) {
  const packageRoot = join(root, "fake-package-root");
  mkdirSync(join(packageRoot, "config"), { recursive: true });
  mkdirSync(join(packageRoot, "config", "pi-runtime"), { recursive: true });
  mkdirSync(join(packageRoot, "scripts"), { recursive: true });
  cpSync(settingsDefaultsPath, join(packageRoot, "config", "settings.defaults.json"));
  cpSync(defaultExtensionsPath, join(packageRoot, "config", "default-extensions.json"));
  cpSync(
    join(repoRoot, "config", "pi-runtime", "package-lock.json"),
    join(packageRoot, "config", "pi-runtime", "package-lock.json"),
  );
  cpSync(join(repoRoot, "agents", "subagents"), join(packageRoot, "agents", "subagents"), {
    recursive: true,
  });

  writeExecutable(
    join(packageRoot, "scripts", "merge-settings.mjs"),
    `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import process from "node:process";
const result = spawnSync(process.execPath, [${JSON.stringify(mergeSettingsScript)}, ...process.argv.slice(2)], { stdio: "inherit", env: process.env });
process.exit(result.status ?? 1);
`,
  );

  writeExecutable(
    join(packageRoot, "scripts", "tlh-gnosis.mjs"),
    `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
const args = process.argv.slice(2);
const command = args[0];
const agentDir = args[args.indexOf("--agent-dir") + 1];
const marker = ${JSON.stringify(join(root, "gnosis-helper.log"))};
appendFileSync(marker, JSON.stringify(args) + "\\n");
if (command === "configure-install") {
  await delay(${JSON.stringify(gnosisDelayMs)});
  mkdirSync(join(agentDir, "bin"), { recursive: true });
  writeFileSync(join(agentDir, "bin", "gn"), "#!/bin/sh\\nexit 0\\n");
}
if (command === "validate") {
  process.stdout.write(existsSync(join(agentDir, "bin", "gn")) ? join(agentDir, "bin", "gn") + "\\n" : "gn\\n");
}
`,
  );

  writeExecutable(
    join(packageRoot, "scripts", "tlh-tickets.mjs"),
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const command = args[0];
const marker = ${JSON.stringify(join(root, "tickets-helper.log"))};
appendFileSync(marker, command + "\\n");
if (command === "status") {
  process.stdout.write("active: yes\\ncommand: tk\\n");
}
`,
  );

  return packageRoot;
}

function createWrapperDoctorProbePackageRoot(root) {
  const packageRoot = join(root, "wrapper-doctor-package-root");
  mkdirSync(join(packageRoot, "scripts"), { recursive: true });
  writeExecutable(
    join(packageRoot, "scripts", "tlh-doctor.mjs"),
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
let agentDir;
let settingsPath;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--agent-dir") {
    agentDir = args[index + 1];
    index += 1;
    continue;
  }
  if (args[index] === "--settings") {
    settingsPath = args[index + 1];
    index += 1;
  }
}
writeFileSync(${JSON.stringify(join(root, "wrapper-doctor-call.json"))}, JSON.stringify({
  argv: args,
  derivedAgentDir: agentDir,
  derivedSettingsPath: settingsPath ?? join(agentDir, "settings.json"),
  env: {
    PATH: process.env.PATH,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  },
}, null, 2));
`,
  );
  return packageRoot;
}

function runGeneratedWrapper(root, { agentDir, packageRoot, argv, pathEntries }) {
  const binDir = join(root, "wrapper-bin");
  const wrapperPath = join(binDir, "tlh");
  mkdirSync(binDir, { recursive: true });
  writeExecutable(
    wrapperPath,
    renderWrapper({
      agentDir,
      binDir,
      wrapperName: "tlh",
      packageRoot,
      piCmd: "",
    }),
  );
  return spawnSync("/bin/bash", [wrapperPath, ...argv], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: pathEntries.join(delimiter),
    },
  });
}

test("renderWrapper intercepts tlh doctor", () => {
  const script = renderWrapper({
    agentDir: "/tmp/agent",
    binDir: "/tmp/bin",
    wrapperName: "tlh",
    packageRoot: "/tmp/pkg",
    piCmd: "/tmp/runtime/bin/pi",
  });

  assert.match(script, /if \[\[ "\$\{1:-\}" == "doctor" \]\]; then/);
  assert.match(script, /scripts\/tlh-doctor\.mjs/);
  assert.match(script, /PATH="\$\{tlh_sanitized_path\}" exec/);
  assert.match(script, /--package-root "\$\{default_tlh_package_root\}"/);
  assert.doesNotMatch(script, /doctor\.mjs" --agent-dir "\$\{default_agent_dir\}" --settings /);
});

test("generated wrapper doctor derives settings from an overridden agent dir without using the wrapper profile bin", (t) => {
  const fixture = tempFixture(t);
  const defaultAgentDir = join(fixture.root, "default-agent");
  const otherAgentDir = join(fixture.root, "other-agent");
  const defaultAgentBin = join(defaultAgentDir, "bin");
  const fakebin = join(fixture.root, "doctor-path");
  const packageRoot = createWrapperDoctorProbePackageRoot(fixture.root);
  mkdirSync(defaultAgentBin, { recursive: true });
  mkdirSync(otherAgentDir, { recursive: true });
  mkdirSync(fakebin, { recursive: true });
  writeExecutable(join(defaultAgentBin, "gh"), "#!/bin/sh\nexit 99\n");

  const result = runGeneratedWrapper(fixture.root, {
    agentDir: defaultAgentDir,
    packageRoot,
    argv: ["doctor", "--agent-dir", otherAgentDir],
    pathEntries: [defaultAgentBin, fakebin, dirname(process.execPath)],
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, output);

  const record = JSON.parse(readFileSync(join(fixture.root, "wrapper-doctor-call.json"), "utf8"));
  assert.equal(record.derivedAgentDir, otherAgentDir);
  assert.equal(record.derivedSettingsPath, join(otherAgentDir, "settings.json"));
  assert.equal(record.argv.includes("--settings"), false);
  assert.equal(record.env.PI_CODING_AGENT_DIR, defaultAgentDir);
  assert.equal(record.env.PATH.split(delimiter)[0], fakebin);
  assert.equal(record.env.PATH.split(delimiter).includes(defaultAgentBin), false);
});

test("generated wrapper doctor preserves an explicit --settings override", (t) => {
  const fixture = tempFixture(t);
  const defaultAgentDir = join(fixture.root, "default-agent");
  const otherAgentDir = join(fixture.root, "other-agent");
  const explicitSettingsPath = join(fixture.root, "custom-settings.json");
  const packageRoot = createWrapperDoctorProbePackageRoot(fixture.root);
  mkdirSync(join(defaultAgentDir, "bin"), { recursive: true });
  mkdirSync(otherAgentDir, { recursive: true });
  writeFileSync(explicitSettingsPath, "{}\n", "utf8");

  const result = runGeneratedWrapper(fixture.root, {
    agentDir: defaultAgentDir,
    packageRoot,
    argv: ["doctor", "--agent-dir", otherAgentDir, "--settings", explicitSettingsPath],
    pathEntries: [join(defaultAgentDir, "bin"), dirname(process.execPath)],
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, output);

  const record = JSON.parse(readFileSync(join(fixture.root, "wrapper-doctor-call.json"), "utf8"));
  assert.equal(record.derivedAgentDir, otherAgentDir);
  assert.equal(record.derivedSettingsPath, explicitSettingsPath);
  assert.deepEqual(record.argv.slice(-4), [
    "--agent-dir",
    otherAgentDir,
    "--settings",
    explicitSettingsPath,
  ]);
});

test("tlh doctor warns when a matching package has invalid runtime ownership evidence", (t) => {
  const fixture = configureHealthyFixture(t);
  const markerPath = join(fixture.runtimeDir, ".tlh-runtime-owned");
  const marker = JSON.parse(readFileSync(markerPath, "utf8"));
  for (const change of [
    { schemaVersion: 2 },
    { origin: "foreign" },
    { runtimeAbsPath: fixture.home },
  ]) {
    writeFileSync(markerPath, JSON.stringify({ ...marker, ...change }));
    const { result, output } = runFixtureDoctor(fixture);
    assert.equal(result.status, 0, output);
    assert.match(
      output,
      /WARN\s+private runtime marker\/version hints: .*invalid \.tlh-runtime-owned/,
    );
  }
  const otherMarker = join(fixture.root, "other-marker");
  writeFileSync(otherMarker, JSON.stringify(marker));
  rmSync(markerPath);
  symlinkSync(otherMarker, markerPath);
  assert.match(
    runFixtureDoctor(fixture).output,
    /WARN\s+private runtime marker\/version hints: .*invalid \.tlh-runtime-owned/,
  );
});

test("tlh doctor returns success for a healthy isolated profile", (t) => {
  const fixture = configureHealthyFixture(t);
  const { result, output } = runFixtureDoctor(fixture);

  assert.equal(result.status, 0, output);
  assert.match(output, /OK\s+profile isolation\/settings:/);
  assert.match(output, /OK\s+settings drift:/);
  assert.match(output, /OK\s+bundled subagent resources:/);
  assert.match(output, /OK\s+private runtime marker\/version hints:/);
  assert.match(output, /OK\s+runtime lockfile:/);
  assert.match(output, /OK\s+managed gn validation:/);
  assert.match(output, /OK\s+managed tk validation:/);
  assert.match(output, /OK\s+gh availability\/auth:/);
  assert.match(output, /OK\s+MCP\/web-search prerequisites:/);
  assert.match(
    output,
    new RegExp(
      `OK\\s+MCP adapter cutover: state=native; selected=${bundledMcporterVersionPattern}; installed=missing; target=${bundledMcporterVersionPattern}`,
    ),
  );
  assert.match(output, /Summary: .*0 FAIL/);
});

test("tlh doctor recognizes global and selected project adapter configs without reading their contents", (t) => {
  const fixture = configureHealthyFixture(t);
  writeFileSync(
    join(fixture.agentDir, "mcp-adapter.json"),
    JSON.stringify({ settings: { authToken: "secret-value" } }, null, 2),
  );
  mkdirSync(join(fixture.root, ".pi"), { recursive: true });
  writeFileSync(
    join(fixture.root, ".pi", "mcp-adapter.json"),
    JSON.stringify({ imports: ["./shared.json"] }, null, 2),
  );

  const { result, output } = runFixtureDoctor(fixture, { cwd: fixture.root });

  assert.equal(result.status, 0, output);
  assert.match(output, /MCP config present \(3; 2 adapter-owned\)/);
  assert.match(
    output,
    new RegExp(
      `OK\\s+MCP adapter cutover: state=native; selected=${bundledMcporterVersionPattern}; installed=missing; target=${bundledMcporterVersionPattern}`,
    ),
  );
  assert.doesNotMatch(output, /secret-value|shared\.json/);
});

test("tlh doctor reports a held pre-v5 adapter with sanitized versions and no writes", (t) => {
  const fixture = configureHealthyFixture(t);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const adapterIndex = settings.packages.findIndex((entry) =>
    String(typeof entry === "string" ? entry : entry.source).includes("pi-mcp-adapter"),
  );
  assert.notEqual(adapterIndex, -1);
  settings.packages[adapterIndex] = "npm:@diegopetrucci/pi-mcp-adapter@2.36.0";
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  writeFileSync(
    join(fixture.agentDir, "mcp-adapter.json"),
    JSON.stringify({ settings: { authToken: "secret-value" } }, null, 2),
  );
  const settingsBeforeDoctor = readFileSync(settingsPath, "utf8");
  const backupsBeforeDoctor = readdirSync(fixture.agentDir).filter((entry) =>
    entry.startsWith("settings.json.backup-"),
  ).length;

  const { result, output } = runFixtureDoctor(fixture);

  assert.equal(result.status, 0, output);
  assert.match(
    output,
    new RegExp(
      `WARN\\s+MCP adapter cutover: state=hold; reason=selected-pre-v5; selected=2\\.36\\.0; installed=missing; target=${bundledMcporterVersionPattern}; held`,
    ),
  );
  assert.doesNotMatch(output, /secret-value|@diegopetrucci|https?:\/\//i);
  assert.equal(readFileSync(settingsPath, "utf8"), settingsBeforeDoctor);
  assert.equal(
    readdirSync(fixture.agentDir).filter((entry) => entry.startsWith("settings.json.backup-"))
      .length,
    backupsBeforeDoctor,
  );
});

test("tlh doctor does not label a newer native adapter as held", (t) => {
  const fixture = configureHealthyFixture(t);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const adapterIndex = settings.packages.findIndex((entry) =>
    String(typeof entry === "string" ? entry : entry.source).includes("pi-mcp-adapter"),
  );
  assert.notEqual(adapterIndex, -1);
  settings.packages[adapterIndex] = `${bundledMcporterIdentity}@${bundledMcporterNewerVersion}`;
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

  const { result, output } = runFixtureDoctor(fixture);

  assert.equal(result.status, 0, output);
  assert.match(
    output,
    new RegExp(
      `^OK[ \\t]+MCP adapter cutover: state=native; selected=${escapeRegExp(bundledMcporterNewerVersion)}; installed=missing; target=${escapeRegExp(bundledMcporterVersion)}$`,
      "m",
    ),
  );
  assert.doesNotMatch(output, /^.*MCP adapter cutover:.*held.*$/m);
});

function legacyProjectLine(
  t,
  { mcpJson, target = false, danglingTarget = false, projectSettings, pinProfile },
) {
  const fixture = configureHealthyFixture(t);
  if (pinProfile) {
    const settingsPath = join(fixture.agentDir, "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    const index = settings.packages.findIndex((entry) =>
      String(typeof entry === "string" ? entry : entry.source).includes("pi-mcp-adapter"),
    );
    settings.packages[index] = pinProfile;
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  }
  mkdirSync(join(fixture.root, ".pi"), { recursive: true });
  writeFileSync(join(fixture.root, ".pi", "mcp.json"), JSON.stringify(mcpJson, null, 2));
  if (target) writeFileSync(join(fixture.root, ".pi", "mcp-adapter.json"), "{}");
  if (danglingTarget) {
    symlinkSync(join(fixture.root, "nowhere"), join(fixture.root, ".pi", "mcp-adapter.json"));
  }
  if (projectSettings) {
    writeFileSync(join(fixture.root, ".pi", "settings.json"), JSON.stringify(projectSettings));
  }
  const before = readFileSync(join(fixture.root, ".pi", "mcp.json"), "utf8");
  const { output } = runFixtureDoctor(fixture, { cwd: fixture.root });
  assert.equal(readFileSync(join(fixture.root, ".pi", "mcp.json"), "utf8"), before);
  assert.doesNotMatch(output, /secret-token|secret-server|example\.invalid|secret-cmd/);
  return output.match(/project MCP config format:.*$/m)?.[0];
}

const legacyAdapterFile = {
  settings: { authToken: "secret-token" },
  mcpServers: {
    "secret-server": { url: "https://example.invalid/mcp", lifecycle: "lazy", auth: "bearer" },
  },
};

test("tlh doctor suggests mv for legacy project mcp.json when the target is absent", (t) => {
  const line = legacyProjectLine(t, { mcpJson: legacyAdapterFile });
  assert.match(line, /diagnosis, not proof/);
  assert.match(line, /top-level fields: settings/);
  assert.match(line, /1 server\(s\) with adapter-only fields; 1 non-object auth value\(s\)/);
  assert.match(line, /consider `mv -n \.pi\/mcp\.json \.pi\/mcp-adapter\.json` after reviewing/);
});

test("tlh doctor asks for manual merge when the adapter target already exists", (t) => {
  const line = legacyProjectLine(t, { mcpJson: legacyAdapterFile, target: true });
  assert.match(line, /already exists; merge manually and do not overwrite/);
  assert.doesNotMatch(line, /`mv /);
});

test("tlh doctor treats a dangling-symlink adapter target as existing", (t) => {
  const line = legacyProjectLine(t, { mcpJson: legacyAdapterFile, danglingTarget: true });
  assert.match(line, /already exists; merge manually and do not overwrite/);
  assert.doesNotMatch(line, /`mv /);
});

test("tlh doctor asks to review and split when one server mixes native policy and adapter-only keys", (t) => {
  const line = legacyProjectLine(t, {
    mcpJson: {
      mcpServers: { only: { command: "secret-cmd", enabled: false, excludeTools: ["x"] } },
    },
  });
  assert.match(line, /mixes Pi-native and adapter-only fields; review it and split/);
  assert.doesNotMatch(line, /`mv /);
});

test("tlh doctor asks to review and split a mixed project mcp.json", (t) => {
  const line = legacyProjectLine(t, {
    mcpJson: {
      imports: ["x"],
      mcpServers: {
        "secret-server": { command: "secret-cmd", args: [] },
        other: { command: "x", lifecycle: "lazy" },
      },
    },
  });
  assert.match(line, /mixes Pi-native and adapter-only fields; review it and split/);
  assert.doesNotMatch(line, /`mv /);
});

test("tlh doctor stays quiet for a pure Pi-native project mcp.json", (t) => {
  const line = legacyProjectLine(t, {
    mcpJson: {
      mcpServers: { a: { command: "secret-cmd", args: [], auth: { type: "x" }, enabled: true } },
    },
  });
  assert.equal(line, undefined);
});

test("tlh doctor stays quiet about legacy project mcp.json while the profile is on 2.36.0", (t) => {
  const line = legacyProjectLine(t, {
    mcpJson: legacyAdapterFile,
    pinProfile: "npm:@diegopetrucci/pi-mcp-adapter@2.36.0",
  });
  assert.equal(line, undefined);
});

test("tlh doctor still diagnoses when the project only sets autoload:false for the adapter", (t) => {
  const line = legacyProjectLine(t, {
    mcpJson: legacyAdapterFile,
    projectSettings: {
      packages: [{ source: "npm:@diegopetrucci/pi-mcp-adapter", autoload: false }],
    },
  });
  assert.match(line ?? "", /may be legacy adapter format/);
});

test("tlh doctor honors a project pin that overrides the adapter to pre-v5", (t) => {
  const line = legacyProjectLine(t, {
    mcpJson: legacyAdapterFile,
    projectSettings: { packages: ["npm:@diegopetrucci/pi-mcp-adapter@2.36.0"] },
  });
  assert.equal(line, undefined);
});

function writeInstalledAdapter(fixture, version) {
  const dir = join(fixture.agentDir, "npm", "node_modules", "@diegopetrucci", "pi-mcp-adapter");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "@diegopetrucci/pi-mcp-adapter", version }),
  );
}

for (const [name, installed, hint] of [
  ["a stale managed native install", "5.1.0", true],
  ["a managed native pin over a pre-v5 install", "2.36.0", true],
  ["an up-to-date managed native install", bundledMcporterVersion, false],
]) {
  test(`tlh doctor reports installed adapter version and repair hint for ${name}`, (t) => {
    const fixture = configureHealthyFixture(t);
    writeInstalledAdapter(fixture, installed);
    const { result, output } = runFixtureDoctor(fixture);
    assert.equal(result.status, 0, output);
    const line = output.match(/MCP adapter cutover:.*$/m)?.[0] ?? "";
    assert.ok(
      line.includes(
        `selected=${bundledMcporterVersion}; installed=${installed}; target=${bundledMcporterVersion}`,
      ),
      line,
    );
    assert.equal(line.includes("run `tlh update` to repair"), hint, line);
  });
}

function doctorLine(fixture, extraEnv = {}) {
  const { output } = runFixtureDoctor(fixture, { extraEnv });
  return output.match(/MCP adapter cutover:.*$/m)?.[0] ?? "";
}

function setAdapterPin(fixture, version, { managed = true } = {}) {
  const settingsPath = join(fixture.agentDir, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const index = settings.packages.findIndex((entry) =>
    String(typeof entry === "string" ? entry : entry.source).includes("pi-mcp-adapter"),
  );
  settings.packages[index] = `${bundledMcporterIdentity}@${version}`;
  if (!managed) settings.tlh.defaultExtensionProvenance.managedPackageIdentities = [];
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  return { settingsPath, index };
}

for (const [name, pinned, managed, hint] of [
  ["an older managed pin", "5.5.0", true, true],
  ["an older unmanaged pin", "5.5.0", false, false],
  ["a pin newer than the manifest", bundledMcporterNewerVersion, true, false],
]) {
  test(`tlh doctor repair hint for ${name} (gh-1106)`, (t) => {
    const fixture = configureHealthyFixture(t);
    writeInstalledAdapter(fixture, bundledMcporterVersion);
    setAdapterPin(fixture, pinned, { managed });
    const line = doctorLine(fixture);
    assert.ok(line.includes("reason=installed-metadata-conflict"), line);
    assert.equal(line.includes("run `tlh update` to repair"), hint, line);
  });
}

test("tlh doctor neither reports as drift nor repairs an older managed pin (gh-1106)", (t) => {
  const fixture = configureHealthyFixture(t);
  writeInstalledAdapter(fixture, "5.0.0");
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const { settingsPath, index } = setAdapterPin(fixture, "5.5.0");
  const pinned = `${bundledMcporterIdentity}@5.5.0`;

  const before = runFixtureDoctor(fixture, { packageRoot });
  assert.match(before.output, /OK\s+settings drift:/);
  assert.match(before.output, /run `tlh update` to repair/);

  const repaired = runFixtureDoctor(fixture, { packageRoot, repair: true });
  assert.equal(JSON.parse(readFileSync(settingsPath, "utf8")).packages[index], pinned);
  const after = runFixtureDoctor(fixture, { packageRoot });
  assert.match(after.output, /OK\s+settings drift:/, repaired.output);
  assert.match(after.output, /run `tlh update` to repair/);
});

test("tlh doctor suppresses the repair hint when PI_OFFLINE is set", (t) => {
  const fixture = configureHealthyFixture(t);
  writeInstalledAdapter(fixture, "5.1.0");
  assert.ok(doctorLine(fixture).includes("tlh update"));
  const line = doctorLine(fixture, { PI_OFFLINE: "1" });
  assert.ok(line.includes("installed=5.1.0"), line);
  assert.ok(!line.includes("tlh update"), line);
});

test("tlh doctor reports a git-tag selection's own installed version", (t) => {
  const fixture = configureHealthyFixture(t);
  writeInstalledAdapter(fixture, bundledMcporterVersion);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const index = settings.packages.findIndex((entry) =>
    String(typeof entry === "string" ? entry : entry.source).includes("pi-mcp-adapter"),
  );
  settings.packages[index] = "git:github.com/diegopetrucci/pi-mcp-adapter@tlh-v2.10.0-1";
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  const gitDir = join(fixture.agentDir, "git", "github.com", "diegopetrucci", "pi-mcp-adapter");
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(
    join(gitDir, "package.json"),
    JSON.stringify({ name: "pi-mcp-adapter", version: "2.10.0" }),
  );
  const line = doctorLine(fixture);
  assert.ok(line.includes("installed=2.10.0"), line);
  assert.ok(!line.includes(`installed=${bundledMcporterVersion}`), line);
});

test("tlh doctor gives no repair hint when the project layer holds a legacy adapter", (t) => {
  const fixture = configureHealthyFixture(t);
  writeInstalledAdapter(fixture, "5.1.0");
  mkdirSync(join(fixture.agentDir, ".pi"), { recursive: true });
  writeFileSync(join(fixture.agentDir, ".pi", "settings.json"), "{ not json");
  const line = doctorLine(fixture);
  assert.ok(line.includes("installed=5.1.0"), line);
  assert.ok(!line.includes("tlh update"), line);
});

test("tlh doctor holds an unresolved adapter selector without exposing its source", (t) => {
  const fixture = configureHealthyFixture(t);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const adapterIndex = settings.packages.findIndex((entry) =>
    String(typeof entry === "string" ? entry : entry.source).includes("pi-mcp-adapter"),
  );
  assert.notEqual(adapterIndex, -1);
  settings.packages[adapterIndex] = "npm:@diegopetrucci/pi-mcp-adapter@^5";
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

  const { result, output } = runFixtureDoctor(fixture);

  assert.equal(result.status, 0, output);
  assert.match(
    output,
    new RegExp(
      `WARN\\s+MCP adapter cutover: state=hold; reason=selected-version-unresolved; selected=unresolved; installed=missing; target=${bundledMcporterVersionPattern}; held`,
    ),
  );
  assert.doesNotMatch(output, /@diegopetrucci|\^5/);
});

test("tlh doctor ignores RTK executables on PATH", (t) => {
  const fixture = configureHealthyFixture(t);
  const rtkMarkerPath = join(fixture.root, "rtk-path-ran");
  writeExecutable(
    join(fixture.fakebin, "rtk"),
    `#!/bin/sh
printf ran >${JSON.stringify(rtkMarkerPath)}
exit 97
`,
  );

  const { result, output } = runFixtureDoctor(fixture);

  assert.equal(result.status, 0, output);
  assert.equal(existsSync(rtkMarkerPath), false, "doctor must not execute RTK from PATH");
  // Strip temp paths first: mkdtemp suffixes are random and can contain "rtk".
  const rootForms = [...new Set([fixture.root, realpathSync(fixture.root)])];
  let scrubbed = output;
  for (const form of rootForms) scrubbed = scrubbed.split(form).join("<fixture-root>");
  assert.doesNotMatch(scrubbed, /\brtk\b/i);
});

test("tlh doctor fails when pointed at normal Pi config without running protected profile helpers", (t) => {
  const fixture = tempFixture(t);
  const protectedAgentDir = join(fixture.home, ".pi", "agent");
  const markerPath = join(fixture.root, "protected-gn-ran");
  const ghMarkerPath = join(fixture.root, "protected-gh-ran");
  const protectedBinDir = join(protectedAgentDir, "bin");
  mkdirSync(protectedBinDir, { recursive: true });
  writeFileSync(join(protectedAgentDir, "settings.json"), "{}\n", "utf8");
  writeExecutable(
    join(protectedBinDir, "gn"),
    `#!/bin/sh
printf ran >${JSON.stringify(markerPath)}
exit 0
`,
  );
  writeExecutable(
    join(protectedBinDir, "gh"),
    `#!/bin/sh
printf ran >${JSON.stringify(ghMarkerPath)}
exit 0
`,
  );

  const result = runDoctor(["--agent-dir", protectedAgentDir, "--package-root", repoRoot], {
    env: {
      HOME: fixture.home,
      PATH: `${protectedBinDir}${delimiter}${dirname(process.execPath)}`,
    },
  });
  const output = `${result.stdout}\n${result.stderr}`;

  assert.equal(result.status, 1, output);
  assert.match(
    output,
    /FAIL\s+profile isolation\/settings: agent dir is inside ~\/\.pi; profile not inspected/,
  );
  assert.doesNotMatch(output, /settings drift:/);
  assert.doesNotMatch(output, /bundled subagent resources:/);
  assert.doesNotMatch(output, /private runtime marker\/version hints:/);
  assert.doesNotMatch(output, /managed gn validation:/);
  assert.doesNotMatch(output, /managed tk validation:/);
  assert.doesNotMatch(output, /gh availability\/auth:/);
  assert.equal(
    existsSync(markerPath),
    false,
    "doctor must not execute helpers from protected profile bin",
  );
  assert.equal(
    existsSync(ghMarkerPath),
    false,
    "doctor must not execute gh from protected profile bin",
  );
  assert.match(output, /Summary: .*FAIL/);
});

test("tlh doctor refuses normal Pi settings path before parsing", (t) => {
  const fixture = tempFixture(t);
  const protectedSettings = join(fixture.home, ".pi", "agent", "settings.json");
  mkdirSync(dirname(protectedSettings), { recursive: true });
  writeFileSync(protectedSettings, "{ not valid json\n", "utf8");

  const result = runDoctor(
    ["--agent-dir", fixture.agentDir, "--settings", protectedSettings, "--package-root", repoRoot],
    {
      env: {
        HOME: fixture.home,
        PATH: dirname(process.execPath),
      },
    },
  );
  const output = `${result.stdout}\n${result.stderr}`;

  assert.equal(result.status, 1, output);
  assert.match(
    output,
    /FAIL\s+profile isolation\/settings: isolated agent dir; settings path is inside ~\/\.pi; settings not read/,
  );
  assert.doesNotMatch(output, /Invalid JSON/i);
  assert.doesNotMatch(output, /settings drift:/);
  assert.doesNotMatch(output, /MCP\/web-search prerequisites:/);
  assert.doesNotMatch(output, /managed tk validation:/);
});

test("tlh doctor reports repairable settings drift without mutating settings or creating backups", (t) => {
  const fixture = configureHealthyFixture(t);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const driftedSettings = {
    subagents: {
      agentOverrides: {
        developer: { model: "kept" },
      },
    },
    packages: ["git:github.com/example/unmanaged-extension"],
  };
  writeFileSync(settingsPath, JSON.stringify(driftedSettings, null, 2));
  const settingsBeforeDoctor = readFileSync(settingsPath, "utf8");
  const backupsBeforeDoctor = readdirSync(fixture.agentDir).filter((entry) =>
    entry.startsWith("settings.json.backup-"),
  ).length;

  const { result, output } = runFixtureDoctor(fixture);
  const settingsAfterDoctor = readFileSync(settingsPath, "utf8");
  const backupsAfterDoctor = readdirSync(fixture.agentDir).filter((entry) =>
    entry.startsWith("settings.json.backup-"),
  ).length;

  assert.equal(result.status, 0, output);
  assert.match(output, /WARN\s+settings drift:/);
  assert.match(output, /pending packaged change\(s\) \(/);
  assert.equal(
    settingsAfterDoctor,
    settingsBeforeDoctor,
    "plain doctor must not rewrite drifted settings",
  );
  assert.equal(
    backupsAfterDoctor,
    backupsBeforeDoctor,
    "plain doctor must not create settings backups",
  );
  assert.doesNotMatch(output, /Repair actions:/);
});

test("tlh doctor --repair reports malformed settings and continues its summary", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const settingsPath = join(fixture.agentDir, "settings.json");
  writeFileSync(settingsPath, "{ not valid json\n", "utf8");

  const { result, output } = runFixtureDoctor(fixture, { packageRoot, repair: true });

  assert.equal(result.status, 1, output);
  assert.match(output, /Repair actions:/);
  assert.match(output, /FAIL\s+settings drift:/);
  assert.match(output, /OK\s+bundled subagent resources:/);
  assert.match(output, /managed gn install/);
  assert.match(output, /Summary:/);
  assert.doesNotMatch(output, /uncaught|exit 2/i);
});

test("tlh doctor --repair does not claim repair when the settings merge fails on persistent conflict", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const settingsPath = join(fixture.agentDir, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({ userValue: "keep" }, null, 2));
  const injected = makeInjectedScripts(fixture.root);
  writeExecutable(
    join(packageRoot, "scripts", "merge-settings.mjs"),
    `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const result = spawnSync(process.execPath, [${JSON.stringify(injected.mergeScript)}, ...process.argv.slice(2)], { encoding: "utf8", env: process.env });
process.stdout.write(result.stdout ?? "");
process.stderr.write(result.stderr ?? "");
process.exit(result.status ?? 1);
`,
  );
  const backupsBefore = readdirSync(fixture.agentDir).filter((entry) =>
    entry.startsWith("settings.json.backup-"),
  ).length;

  const result = runDoctor(
    ["--repair", "--agent-dir", fixture.agentDir, "--package-root", packageRoot],
    {
      env: {
        HOME: fixture.home,
        PATH: `${fixture.fakebin}:${process.env.PATH}`,
        EXA_API_KEY: "hidden",
        CAS_INJECT_MODE: "always",
        CAS_INJECT_STATE: join(fixture.root, "inject-count"),
      },
    },
  );
  const output = `${result.stdout}\n${result.stderr}`;

  assert.equal(result.status, 1, output);
  assert.match(output, /FAIL\s+settings drift: could not repair/);
  assert.match(output, /settings changed concurrently/);
  assert.match(output, /close running tlh sessions or retry/);
  assert.equal(readFileSync(join(fixture.root, "inject-count"), "utf8"), "3");
  assert.doesNotMatch(output, /OK\s+settings drift/);
  assert.equal(
    readdirSync(fixture.agentDir).filter((entry) => entry.startsWith("settings.json.backup-"))
      .length,
    backupsBefore,
  );
  assert.equal(JSON.parse(readFileSync(settingsPath, "utf8")).packages, undefined);
});

test("tlh doctor --repair never echoes settings content from a malformed-settings merge failure", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const settingsPath = join(fixture.agentDir, "settings.json");
  writeFileSync(settingsPath, "sk-SECRET123-sentinel\n", "utf8");
  const { output } = runFixtureDoctor(fixture, { packageRoot, repair: true });
  assert.match(output, /FAIL\s+settings drift:/);
  assert.equal(output.includes("SECRET123"), false, output);
});

test("plain tlh doctor never echoes malformed settings content", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  writeFileSync(join(fixture.agentDir, "settings.json"), "sk-SECRET123-sentinel\n", "utf8");
  const { output } = runFixtureDoctor(fixture, { packageRoot });
  assert.match(output, /not valid JSON/);
  assert.equal(output.includes("SECRET123"), false, output);
});

test("tlh doctor drift checks preserve selected TLH package sources", (t) => {
  const cases = [
    { source: `${harnessPackage}@v0.45.0`, local: false },
    { source: branchHarnessPackage, local: false },
    { source: "./local-tlh", local: true },
  ];
  for (const testCase of cases) {
    const fixture = configureHealthyFixture(t);
    const settingsPath = join(fixture.agentDir, "settings.json");
    if (testCase.local) {
      mkdirSync(join(fixture.agentDir, "local-tlh"), { recursive: true });
      writeFileSync(
        join(fixture.agentDir, "local-tlh", "package.json"),
        JSON.stringify({ name: "the-last-harness" }),
      );
    }
    const settingsBefore = {
      packages: [
        {
          source: testCase.source,
          extensions: ["keep"],
          customField: { preserve: true },
        },
      ],
    };
    writeFileSync(settingsPath, JSON.stringify(settingsBefore, null, 2));
    const rawBefore = readFileSync(settingsPath, "utf8");
    const backupsBefore = readdirSync(fixture.agentDir).filter((entry) =>
      entry.startsWith("settings.json.backup-"),
    ).length;

    const { result, output } = runFixtureDoctor(fixture);

    assert.equal(result.status, 0, output);
    assert.match(output, /WARN\s+settings drift:/);
    assert.equal(readFileSync(settingsPath, "utf8"), rawBefore);
    assert.equal(
      readdirSync(fixture.agentDir).filter((entry) => entry.startsWith("settings.json.backup-"))
        .length,
      backupsBefore,
    );
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), settingsBefore);
  }
});

test("tlh doctor drift summary does not disclose credential-like package sources", (t) => {
  const fixture = configureHealthyFixture(t);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const driftedSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
  driftedSettings.packages = [
    ...driftedSettings.packages,
    "https://alice:token-123@github.com/nicobailon/pi-web-access.git#main",
  ];
  writeFileSync(settingsPath, JSON.stringify(driftedSettings, null, 2));
  const settingsBeforeDoctor = readFileSync(settingsPath, "utf8");
  const backupsBeforeDoctor = readdirSync(fixture.agentDir).filter((entry) =>
    entry.startsWith("settings.json.backup-"),
  ).length;

  const { result, output } = runFixtureDoctor(fixture);
  const settingsAfterDoctor = readFileSync(settingsPath, "utf8");
  const backupsAfterDoctor = readdirSync(fixture.agentDir).filter((entry) =>
    entry.startsWith("settings.json.backup-"),
  ).length;

  assert.equal(result.status, 0, output);
  assert.match(output, /WARN\s+settings drift:/);
  assert.match(output, /pending packaged change\(s\) \(/);
  assert.doesNotMatch(output, /alice|token-123|nicobailon|https?:\/\//i);
  assert.equal(
    settingsAfterDoctor,
    settingsBeforeDoctor,
    "plain doctor must stay read-only for drift checks",
  );
  assert.equal(
    backupsAfterDoctor,
    backupsBeforeDoctor,
    "plain doctor must not create settings backups",
  );
});

test("tlh doctor reports stale bundled subagent prompts as repairable drift", (t) => {
  const fixture = configureHealthyFixture(t);
  const stalePromptPath = join(fixture.agentDir, "tlh", "agents", "subagents", "contrarian.md");
  writeFileSync(stalePromptPath, "stale contrarian prompt\n", "utf8");

  const { result, output } = runFixtureDoctor(fixture);

  assert.equal(result.status, 1, output);
  assert.match(
    output,
    /FAIL\s+bundled subagent resources: restoration needed for 1 prompt\(s\): contrarian\.md/,
  );
  assert.equal(readFileSync(stalePromptPath, "utf8"), "stale contrarian prompt\n");
});

test("tlh doctor --repair restores isolated settings drift, preserves user values, and creates a backup", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const subagentConfigDir = join(fixture.agentDir, "extensions", "subagent");
  const subagentConfigPath = join(subagentConfigDir, "config.json");
  mkdirSync(subagentConfigDir, { recursive: true });
  writeFileSync(
    subagentConfigPath,
    JSON.stringify({
      control: {
        activeNoticeAfterMs: 1,
        activeNoticeAfterTurns: 2,
        activeNoticeAfterTokens: 3,
        failedToolAttemptsBeforeAttention: 4,
        needsAttentionAfterMs: 4,
        notifyOn: ["active_long_running", "needs_attention"],
      },
      userValue: "preserve",
    }) + "\n",
  );
  writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        subagents: {
          agentOverrides: {
            developer: { model: "kept" },
          },
        },
        compaction: { reserveTokens: 1234 },
        packages: ["git:github.com/example/unmanaged-extension"],
      },
      null,
      2,
    ),
  );
  const stalePromptPath = join(fixture.agentDir, "tlh", "agents", "subagents", "contrarian.md");
  writeFileSync(stalePromptPath, "stale contrarian prompt\n", "utf8");
  const backupsBeforeRepair = readdirSync(fixture.agentDir).filter((entry) =>
    entry.startsWith("settings.json.backup-"),
  ).length;
  const subagentBackupsBeforeRepair = readdirSync(subagentConfigDir).filter((entry) =>
    entry.startsWith("config.json.backup-"),
  ).length;

  const { result, output } = runFixtureDoctor(fixture, { packageRoot, repair: true });
  const repairedSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const repairedSubagentConfig = JSON.parse(readFileSync(subagentConfigPath, "utf8"));
  assert.equal(repairedSettings.compaction.reserveTokens, 1234);
  const backupsAfterRepair = readdirSync(fixture.agentDir).filter((entry) =>
    entry.startsWith("settings.json.backup-"),
  ).length;
  const subagentBackupsAfterRepair = readdirSync(subagentConfigDir).filter((entry) =>
    entry.startsWith("config.json.backup-"),
  ).length;

  assert.equal(result.status, 0, output);
  assert.deepEqual(repairedSubagentConfig.control, {
    needsAttentionAfterMs: 180000,
    notifyOn: ["needs_attention"],
  });
  assert.equal(repairedSubagentConfig.userValue, "preserve");
  assert.equal(subagentBackupsAfterRepair, subagentBackupsBeforeRepair + 1);
  assert.match(output, /OK\s+subagent attention config: enforced/);
  assert.equal(repairedSettings.subagents.agentDirs, undefined);
  assert.deepEqual(repairedSettings.subagents.agentOverrides, { developer: { model: "kept" } });
  assert.ok(repairedSettings.packages.includes("git:github.com/example/unmanaged-extension"));
  assert.equal(
    backupsAfterRepair,
    backupsBeforeRepair + 1,
    "repair should create one additional settings backup",
  );
  assert.equal(
    existsSync(join(fixture.agentDir, "tlh", "agents", "subagents", "developer.md")),
    true,
  );
  assert.equal(
    readFileSync(stalePromptPath, "utf8"),
    readFileSync(join(packageRoot, "agents", "subagents", "contrarian.md"), "utf8"),
  );
  assert.match(readFileSync(join(fixture.root, "gnosis-helper.log"), "utf8"), /configure-install/);
  assert.match(readFileSync(join(fixture.root, "tickets-helper.log"), "utf8"), /configure-install/);
  assert.match(output, /Repair actions:/);
  assert.match(output, /OK\s+settings drift:/);
  assert.match(
    output,
    /OK\s+bundled subagent resources: restored 1 prompt\(s\) from packaged defaults/,
  );
  assert.match(
    output,
    /WARN\s+private runtime: runtime replacement stays manual; run `tlh update` if runtime drift remains/,
  );
  assert.match(output, /OK\s+profile isolation\/settings:/);
  assert.match(output, /OK\s+settings drift:/);
  assert.match(output, /OK\s+bundled subagent resources:/);
  assert.match(output, /Summary: .*0 FAIL/);
});

test("tlh doctor --repair preserves selected TLH package sources and is idempotent", (t) => {
  const cases = [
    {
      name: "pinned tag",
      source: `${harnessPackage}@v0.45.0`,
      entry: `${harnessPackage}@v0.45.0`,
    },
    {
      name: "branch ref source object",
      source: branchHarnessPackage,
      entry: {
        source: branchHarnessPackage,
        extensions: ["keep"],
        customField: { preserve: true },
      },
    },
    {
      name: "local source object",
      source: "./local-tlh",
      entry: {
        source: "./local-tlh",
        extensions: ["keep"],
        customField: { preserve: true },
      },
    },
  ];

  for (const testCase of cases) {
    const fixture = configureHealthyFixture(t);
    const packageRoot = createFakeDoctorPackageRoot(fixture.root);
    const settingsPath = join(fixture.agentDir, "settings.json");
    if (testCase.source === "./local-tlh") {
      mkdirSync(join(fixture.agentDir, "local-tlh"), { recursive: true });
      writeFileSync(
        join(fixture.agentDir, "local-tlh", "package.json"),
        JSON.stringify({ name: "the-last-harness" }),
      );
    }
    writeFileSync(
      settingsPath,
      JSON.stringify({ packages: [testCase.entry], userSetting: "preserve" }, null, 2),
    );
    const backupsBeforeRepair = readdirSync(fixture.agentDir).filter((entry) =>
      entry.startsWith("settings.json.backup-"),
    ).length;

    const repairArgs = ["--repair", "--agent-dir", fixture.agentDir, "--package-root", packageRoot];
    const env = {
      HOME: fixture.home,
      PATH: `${fixture.fakebin}:${process.env.PATH}`,
      EXA_API_KEY: "hidden",
    };
    const firstResult = runDoctor(repairArgs, { env });
    const firstOutput = `${firstResult.stdout}\n${firstResult.stderr}`;
    assert.equal(firstResult.status, 0, `${testCase.name}: ${firstOutput}`);

    const firstSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
    const selectedEntry = firstSettings.packages.find((entry) => {
      const source = typeof entry === "string" ? entry : entry?.source;
      return source === testCase.source;
    });
    assert.deepEqual(selectedEntry, testCase.entry, testCase.name);
    assert.equal(
      firstSettings.packages.some(
        (entry) => (typeof entry === "string" ? entry : entry?.source) === harnessPackage,
      ),
      false,
      `${testCase.name}: repair must not add the unpinned canonical source`,
    );
    assert.equal(firstSettings.quietStartup, true, `${testCase.name}: packaged drift repaired`);
    assert.equal(firstSettings.userSetting, "preserve");
    const firstRaw = readFileSync(settingsPath, "utf8");
    const backupsAfterFirstRepair = readdirSync(fixture.agentDir).filter((entry) =>
      entry.startsWith("settings.json.backup-"),
    );
    assert.equal(backupsAfterFirstRepair.length, backupsBeforeRepair + 1);

    const secondResult = runDoctor(repairArgs, { env });
    const secondOutput = `${secondResult.stdout}\n${secondResult.stderr}`;
    assert.equal(secondResult.status, 0, `${testCase.name}: ${secondOutput}`);
    assert.equal(readFileSync(settingsPath, "utf8"), firstRaw, `${testCase.name}: idempotent`);
    assert.deepEqual(
      readdirSync(fixture.agentDir).filter((entry) => entry.startsWith("settings.json.backup-")),
      backupsAfterFirstRepair,
      `${testCase.name}: no redundant backup`,
    );
  }
});

test("tlh doctor --repair physically uninstalls legacy managed npm subagents and reports it", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const packageName = "@diegopetrucci/pi-subagents";
  const installRoot = join(fixture.agentDir, "npm");
  const installedPackageDir = join(installRoot, "node_modules", packageName);
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  settings.packages.push("npm:@diegopetrucci/pi-subagents@0.31.14");
  settings.npmCommand = ["corepack", "--", "pnpm"];
  delete settings.tlh.defaultExtensionProvenance;
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

  mkdirSync(installedPackageDir, { recursive: true });
  writeFileSync(
    join(installedPackageDir, "package.json"),
    JSON.stringify({ name: packageName, version: "0.31.14" }),
  );
  writeFileSync(
    join(installRoot, "package.json"),
    JSON.stringify({ dependencies: { [packageName]: "^0.31.10", keep: "1.0.0" } }, null, 2),
  );
  writeFileSync(
    join(installRoot, "package-lock.json"),
    JSON.stringify(
      {
        packages: {
          "": { dependencies: { [packageName]: "^0.31.10", keep: "1.0.0" } },
          [`node_modules/${packageName}`]: { version: "0.31.14" },
        },
      },
      null,
      2,
    ),
  );
  writeExecutable(
    join(fixture.fakebin, "corepack"),
    `#!/usr/bin/env node
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const args = process.argv.slice(2);
if (args[0] !== "--" || args[1] !== "pnpm" || args[2] !== "uninstall") process.exit(91);
const packageName = args[3];
const installRoot = args[args.indexOf("--prefix") + 1];
const settings = JSON.parse(readFileSync(join(dirname(installRoot), "settings.json"), "utf8"));
if (!settings.packages.some((entry) => String(typeof entry === "string" ? entry : entry.source).includes("pi-subagents"))) {
  process.stderr.write("doctor merged settings before physical cleanup\\n");
  process.exit(92);
}
const packageJsonPath = join(installRoot, "package.json");
const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
delete packageJson.dependencies?.[packageName];
writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2));
const lockPath = join(installRoot, "package-lock.json");
const lock = JSON.parse(readFileSync(lockPath, "utf8"));
delete lock.packages?.[""]?.dependencies?.[packageName];
delete lock.packages?.["node_modules/" + packageName];
writeFileSync(lockPath, JSON.stringify(lock, null, 2));
rmSync(join(installRoot, "node_modules", packageName), { recursive: true, force: true });
`,
  );

  const { result, output } = runFixtureDoctor(fixture, { packageRoot, repair: true });
  assert.equal(result.status, 0, output);
  assert.match(output, /OK\s+settings drift:.*uninstalled 1 retired TLH subagent npm package\(s\)/);
  assert.equal(existsSync(installedPackageDir), false);
  assert.equal(
    Object.hasOwn(
      JSON.parse(readFileSync(join(installRoot, "package.json"), "utf8")).dependencies,
      packageName,
    ),
    false,
  );
  assert.equal(
    Object.hasOwn(
      JSON.parse(readFileSync(join(installRoot, "package-lock.json"), "utf8")).packages[""]
        .dependencies,
      packageName,
    ),
    false,
  );
  const repairedSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.equal(
    repairedSettings.packages.some((entry) =>
      String(typeof entry === "string" ? entry : entry.source).includes("pi-subagents"),
    ),
    false,
  );
  assert.deepEqual(repairedSettings.npmCommand, ["corepack", "--", "pnpm"]);
});

test("tlh doctor --repair ignores malformed npmCommand when no retired subagents candidate exists", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  settings.npmCommand = "npm";
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

  const { result, output } = runFixtureDoctor(fixture, { packageRoot, repair: true });
  assert.equal(result.status, 0, output);
  assert.doesNotMatch(output, /invalid npmCommand/);
  assert.equal(JSON.parse(readFileSync(settingsPath, "utf8")).npmCommand, "npm");
  assert.match(output, /Summary: .*0 FAIL/);
});

test("tlh doctor --repair repairs malformed subagents containers without --force", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const settingsPath = join(fixture.agentDir, "settings.json");
  writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        subagents: "broken",
        packages: ["git:github.com/example/unmanaged-extension"],
      },
      null,
      2,
    ),
  );

  const { result, output } = runFixtureDoctor(fixture, { packageRoot, repair: true });
  const repairedSettings = JSON.parse(readFileSync(settingsPath, "utf8"));

  assert.equal(result.status, 0, output);
  assert.equal(repairedSettings.subagents, "broken");
  assert.ok(repairedSettings.packages.includes("git:github.com/example/unmanaged-extension"));
  assert.match(output, /OK\s+settings drift:/);
  assert.match(output, /Summary: .*0 FAIL/);
});

test("tlh doctor --repair allows managed helper repairs to run longer than diagnostics timeout", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root, { gnosisDelayMs: 5500 });

  const { result, output } = runFixtureDoctor(fixture, { packageRoot, repair: true });

  assert.equal(result.status, 0, output);
  assert.match(readFileSync(join(fixture.root, "gnosis-helper.log"), "utf8"), /configure-install/);
  assert.match(output, /OK\s+managed gn install:/);
  assert.doesNotMatch(output, /ETIMEDOUT|timed out|spawnSync .*timeout/i);
});

test("tlh doctor --repair passes the selected settings path to Gnosis and preserves default settings", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const defaultSettings = join(fixture.agentDir, "settings.json");
  const customSettings = join(fixture.agentDir, "custom settings.json");
  const original = '{"theme":"preserve"}\n';
  writeFileSync(defaultSettings, original);
  writeFileSync(customSettings, "{}\n");

  const result = runDoctor(
    [
      "--repair",
      "--agent-dir",
      fixture.agentDir,
      "--settings",
      customSettings,
      "--package-root",
      packageRoot,
    ],
    { env: { HOME: fixture.home, PATH: `${fixture.fakebin}:${process.env.PATH}` } },
  );

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const calls = readFileSync(join(fixture.root, "gnosis-helper.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    calls.find(([command]) => command === "configure-install"),
    ["configure-install", "--agent-dir", fixture.agentDir, "--settings", customSettings],
  );
  assert.equal(readFileSync(defaultSettings, "utf8"), original);
});

test("tlh doctor --repair refuses settings paths outside the isolated profile before reading or invoking helpers", (t) => {
  const fixture = tempFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const outsideSettings = join(fixture.root, "outside-settings.json");
  writeFileSync(outsideSettings, "{ not valid json\n", "utf8");

  const result = runDoctor(
    [
      "--repair",
      "--agent-dir",
      fixture.agentDir,
      "--settings",
      outsideSettings,
      "--package-root",
      packageRoot,
    ],
    {
      env: {
        HOME: fixture.home,
        PATH: `${fixture.fakebin}:${process.env.PATH}`,
      },
    },
  );
  const output = `${result.stdout}\n${result.stderr}`;

  assert.equal(result.status, 1, output);
  assert.match(output, /refusing repair for settings path outside isolated TLH profile/);
  assert.doesNotMatch(output, /Invalid JSON/i);
  assert.equal(readFileSync(outsideSettings, "utf8"), "{ not valid json\n");
  assert.equal(existsSync(join(fixture.root, "gnosis-helper.log")), false);
  assert.equal(existsSync(join(fixture.root, "tickets-helper.log")), false);
});

test("tlh doctor --repair refuses normal Pi targets before reading settings or invoking helpers", (t) => {
  const fixture = tempFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const protectedAgentDir = join(fixture.home, ".pi", "agent");
  const protectedSettings = join(protectedAgentDir, "settings.json");
  mkdirSync(protectedAgentDir, { recursive: true });
  writeFileSync(protectedSettings, "{ not valid json\n", "utf8");

  const result = runDoctor(
    ["--repair", "--agent-dir", protectedAgentDir, "--package-root", packageRoot],
    {
      env: {
        HOME: fixture.home,
        PATH: `${fixture.fakebin}:${process.env.PATH}`,
      },
    },
  );
  const output = `${result.stdout}\n${result.stderr}`;

  assert.equal(result.status, 1, output);
  assert.match(output, /refusing repair for normal Pi agent dir inside ~\/\.pi/);
  assert.doesNotMatch(output, /Invalid JSON/i);
  assert.equal(readFileSync(protectedSettings, "utf8"), "{ not valid json\n");
  assert.equal(existsSync(join(fixture.root, "gnosis-helper.log")), false);
  assert.equal(existsSync(join(fixture.root, "tickets-helper.log")), false);
});

test("tlh doctor warns when runtime lib/package-lock.json is missing", (t) => {
  const fixture = configureHealthyFixture(t);
  // Remove the lockfile that configureHealthyFixture added so we get a WARN.
  const runtimeLock = join(fixture.runtimeDir, "lib", "package-lock.json");
  rmSync(runtimeLock, { force: true });

  const { result, output } = runFixtureDoctor(fixture);

  assert.equal(result.status, 0, output);
  assert.match(output, /WARN\s+runtime lockfile:.*missing.*tlh update/);
});

test("tlh doctor warns when runtime lib/package-lock.json differs from shipped lock", (t) => {
  const fixture = configureHealthyFixture(t);
  // Overwrite the runtime lock with different content.
  const runtimeLock = join(fixture.runtimeDir, "lib", "package-lock.json");
  writeFileSync(runtimeLock, '{"name":"tlh-pi-runtime","version":"0.0.0","modified":true}\n');

  const { result, output } = runFixtureDoctor(fixture);

  assert.equal(result.status, 0, output);
  assert.match(output, /WARN\s+runtime lockfile:.*differs.*tlh update/);
});

test("tlh doctor skips lockfile check when shipped config/pi-runtime/package-lock.json is absent", (t) => {
  const fixture = configureHealthyFixture(t);
  // Use a fake package root that has no config/pi-runtime/package-lock.json.
  const barePackageRoot = join(fixture.root, "bare-package-root");
  mkdirSync(join(barePackageRoot, "config"), { recursive: true });
  // Provide the minimum needed for other checks to run.
  cpSync(settingsDefaultsPath, join(barePackageRoot, "config", "settings.defaults.json"));
  cpSync(defaultExtensionsPath, join(barePackageRoot, "config", "default-extensions.json"));

  const { output } = runFixtureDoctor(fixture, { packageRoot: barePackageRoot });

  // Status may be non-zero due to other missing helpers, but no FAIL for lockfile.
  assert.match(output, /OK\s+runtime lockfile:.*skipping lockfile check/);
  assert.doesNotMatch(output, /WARN\s+runtime lockfile:/);
});

test("tlh doctor preserves a pinned package source from install-state during drift checks", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const pinnedSource = "git:github.com/diegopetrucci/the-last-harness@v1.2.3";

  const seed = spawnSync(
    process.execPath,
    [
      mergeSettingsScript,
      settingsDefaultsPath,
      "--settings",
      settingsPath,
      "--default-extensions",
      defaultExtensionsPath,
      "--package-source",
      pinnedSource,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agentDir },
    },
  );
  assert.equal(seed.status, 0, `${seed.stdout}\n${seed.stderr}`);
  writeFileSync(
    join(fixture.agentDir, "tlh", "install-state.json"),
    JSON.stringify({ packageSource: pinnedSource }, null, 2),
  );
  const seededSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const seededSources = seededSettings.packages.map((entry) =>
    typeof entry === "string" ? entry : entry?.source,
  );
  assert.equal(seededSources.filter((source) => source === pinnedSource).length, 1);
  assert.equal(seededSources.filter((source) => source === harnessPackage).length, 0);

  const result = runDoctor(["--agent-dir", fixture.agentDir, "--package-root", packageRoot], {
    env: { HOME: fixture.home, PATH: `${fixture.fakebin}:${process.env.PATH}` },
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /OK\s+settings drift:/, output);
  assert.doesNotMatch(output, /WARN\s+settings drift:/, output);
});

test("tlh doctor repair preserves a pinned package source from install-state", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const pinnedSource = "git:github.com/diegopetrucci/the-last-harness@v1.2.3";

  const seed = spawnSync(
    process.execPath,
    [
      mergeSettingsScript,
      settingsDefaultsPath,
      "--settings",
      settingsPath,
      "--default-extensions",
      defaultExtensionsPath,
      "--package-source",
      pinnedSource,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agentDir },
    },
  );
  assert.equal(seed.status, 0, `${seed.stdout}\n${seed.stderr}`);
  writeFileSync(
    join(fixture.agentDir, "tlh", "install-state.json"),
    JSON.stringify({ packageSource: pinnedSource }, null, 2),
  );

  const result = runDoctor(
    ["--repair", "--agent-dir", fixture.agentDir, "--package-root", packageRoot],
    { env: { HOME: fixture.home, PATH: `${fixture.fakebin}:${process.env.PATH}` } },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const sources = settings.packages.map((entry) =>
    typeof entry === "string" ? entry : entry?.source,
  );
  assert.equal(
    sources.filter((source) => source === pinnedSource).length,
    1,
    JSON.stringify(sources),
  );
  assert.equal(
    sources.filter((source) => source === harnessPackage).length,
    0,
    JSON.stringify(sources),
  );
});

test("tlh doctor preserves an installer-normalized local package source", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const localPackageDir = join(fixture.root, "local-package");
  const normalizedSource = localPackageDir;
  const rawSource = `file://${localPackageDir}`;
  mkdirSync(localPackageDir, { recursive: true });
  writeFileSync(
    join(localPackageDir, "package.json"),
    JSON.stringify({ name: "the-last-harness" }),
  );

  const seed = spawnSync(
    process.execPath,
    [
      mergeSettingsScript,
      settingsDefaultsPath,
      "--settings",
      settingsPath,
      "--default-extensions",
      defaultExtensionsPath,
      "--package-source",
      normalizedSource,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agentDir },
    },
  );
  assert.equal(seed.status, 0, `${seed.stdout}\n${seed.stderr}`);
  const seededSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const seededSources = seededSettings.packages.map((entry) =>
    typeof entry === "string" ? entry : entry?.source,
  );
  assert.equal(seededSources.filter((source) => source === normalizedSource).length, 1);
  assert.equal(seededSources.filter((source) => source === rawSource).length, 0);

  const installStatePath = join(fixture.agentDir, "tlh", "install-state.json");
  const installState = JSON.parse(readFileSync(installStatePath, "utf8"));
  installState.packageSource = rawSource;
  writeFileSync(installStatePath, JSON.stringify(installState, null, 2));

  const env = { HOME: fixture.home, PATH: `${fixture.fakebin}:${process.env.PATH}` };
  const check = runDoctor(["--agent-dir", fixture.agentDir, "--package-root", packageRoot], {
    env,
  });
  const checkOutput = `${check.stdout}\n${check.stderr}`;
  assert.equal(check.status, 0, checkOutput);
  assert.match(checkOutput, /OK\s+settings drift:/, checkOutput);
  assert.doesNotMatch(checkOutput, /WARN\s+settings drift:/, checkOutput);

  const repair = runDoctor(
    ["--repair", "--agent-dir", fixture.agentDir, "--package-root", packageRoot],
    { env },
  );
  assert.equal(repair.status, 0, `${repair.stdout}\n${repair.stderr}`);
  const repairedSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const repairedSources = repairedSettings.packages.map((entry) =>
    typeof entry === "string" ? entry : entry?.source,
  );
  const tlhSources = repairedSources.filter((source) =>
    [normalizedSource, rawSource, harnessPackage].includes(source),
  );
  assert.deepEqual(tlhSources, [normalizedSource], JSON.stringify(repairedSources));
});

test("tlh doctor preserves an installer-normalized git URL source", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const settingsPath = join(fixture.agentDir, "settings.json");
  const rawSource = "https://github.com/diegopetrucci/the-last-harness#v1.2.3";
  const normalizedSource = "git:https://github.com/diegopetrucci/the-last-harness@v1.2.3";

  const seed = spawnSync(
    process.execPath,
    [
      mergeSettingsScript,
      settingsDefaultsPath,
      "--settings",
      settingsPath,
      "--default-extensions",
      defaultExtensionsPath,
      "--package-source",
      normalizedSource,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agentDir },
    },
  );
  assert.equal(seed.status, 0, `${seed.stdout}\n${seed.stderr}`);
  const seededSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const seededSources = seededSettings.packages.map((entry) =>
    typeof entry === "string" ? entry : entry?.source,
  );
  assert.equal(seededSources.filter((source) => source === normalizedSource).length, 1);
  assert.equal(seededSources.filter((source) => source === harnessPackage).length, 0);

  const installStatePath = join(fixture.agentDir, "tlh", "install-state.json");
  const installState = JSON.parse(readFileSync(installStatePath, "utf8"));
  installState.packageSource = rawSource;
  writeFileSync(installStatePath, JSON.stringify(installState, null, 2));

  const env = { HOME: fixture.home, PATH: `${fixture.fakebin}:${process.env.PATH}` };
  const check = runDoctor(["--agent-dir", fixture.agentDir, "--package-root", packageRoot], {
    env,
  });
  const checkOutput = `${check.stdout}\n${check.stderr}`;
  assert.equal(check.status, 0, checkOutput);
  assert.match(checkOutput, /OK\s+settings drift:/, checkOutput);
  assert.doesNotMatch(checkOutput, /WARN\s+settings drift:/, checkOutput);

  const repair = runDoctor(
    ["--repair", "--agent-dir", fixture.agentDir, "--package-root", packageRoot],
    { env },
  );
  assert.equal(repair.status, 0, `${repair.stdout}\n${repair.stderr}`);
  const repairedSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const repairedSources = repairedSettings.packages.map((entry) =>
    typeof entry === "string" ? entry : entry?.source,
  );
  const tlhSources = repairedSources.filter((source) =>
    [normalizedSource, rawSource, harnessPackage].includes(source),
  );
  assert.deepEqual(tlhSources, [normalizedSource], JSON.stringify(repairedSources));
});

test("tlh doctor --repair names a settings lock path containing spaces without echoing raw stderr", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.root);
  const lockPath = join(fixture.root, "agent dir with spaces", "settings.json.lock");
  writeExecutable(
    join(packageRoot, "scripts", "merge-settings.mjs"),
    `#!/usr/bin/env node
import { SettingsLockTimeoutError } from ${JSON.stringify(
      pathToFileURL(join(repoRoot, "scripts", "lib", "tlh-settings-cas.mjs")).href,
    )};
console.error(new SettingsLockTimeoutError(${JSON.stringify(lockPath)}, 500).message);
console.error("sk-SECRET123-sentinel");
process.exit(1);
`,
  );
  const { output } = runFixtureDoctor(fixture, { packageRoot, repair: true });
  assert.match(output, /settings lock is held by another process/);
  assert.ok(output.includes(`(${lockPath})`), output);
  assert.doesNotMatch(output, /sk-SECRET123-sentinel/);
});

function summaryLine(output) {
  return output.match(/^Summary: .*$/m)?.[0];
}

const gitLockNames = ["index.lock", "config.lock", "HEAD.lock"];

test("tlh doctor reports each leftover package checkout git lock and never removes it", (t) => {
  const fixture = configureHealthyFixture(t);
  const packageRoot = createFakeDoctorPackageRoot(fixture.agentDir);
  const lockPaths = gitLockNames.map((name) => join(packageRoot, ".git", name));
  mkdirSync(join(packageRoot, ".git"), { recursive: true });
  for (const lockPath of lockPaths) writeFileSync(lockPath, "", "utf8");

  for (const repair of [false, true]) {
    const { result, output } = runFixtureDoctor(fixture, { packageRoot, repair });

    assert.equal(result.status, 0, output);
    for (const lockPath of lockPaths) {
      const warnings = output.split("\n").filter((line) => line.includes(lockPath));
      assert.equal(warnings.length, 1, output);
      assert.match(warnings[0], /^WARN package checkout git lock: /);
      assert.match(
        warnings[0],
        /run `tlh update` to remove it\. If updates still fail, make sure no git command is running there, delete the file, then rerun$/,
      );
      assert.equal(existsSync(lockPath), true, "doctor must leave the lock in place");
    }
  }
});

test("tlh doctor output is unchanged without a reportable package checkout git lock", (t) => {
  const fixture = configureHealthyFixture(t);
  const inside = createFakeDoctorPackageRoot(fixture.agentDir);
  const baseline = runFixtureDoctor(fixture, { packageRoot: inside });
  assert.equal(baseline.result.status, 0, baseline.output);

  const gitPath = join(inside, ".git");
  mkdirSync(gitPath);
  assert.equal(runFixtureDoctor(fixture, { packageRoot: inside }).output, baseline.output);

  rmSync(gitPath, { recursive: true });
  writeFileSync(gitPath, "gitdir: elsewhere\n", "utf8");
  assert.equal(runFixtureDoctor(fixture, { packageRoot: inside }).output, baseline.output);

  rmSync(gitPath);
  mkdirSync(gitPath);
  for (const name of gitLockNames) writeFileSync(join(gitPath, name), "", "utf8");
  chmodSync(gitPath, 0o000);
  try {
    // Root ignores directory permissions, so the lock stays readable there.
    if (process.getuid?.() !== 0) {
      const unreadable = runFixtureDoctor(fixture, { packageRoot: inside });
      assert.equal(unreadable.result.status, 0, unreadable.output);
      assert.equal(unreadable.output, baseline.output);
    }
  } finally {
    chmodSync(gitPath, 0o755);
  }

  const outside = createFakeDoctorPackageRoot(fixture.root);
  const outsideBaseline = runFixtureDoctor(fixture, { packageRoot: outside });
  mkdirSync(join(outside, ".git"));
  for (const name of gitLockNames) writeFileSync(join(outside, ".git", name), "", "utf8");
  const locked = runFixtureDoctor(fixture, { packageRoot: outside });
  assert.equal(locked.output, outsideBaseline.output);
  assert.equal(summaryLine(locked.output), summaryLine(baseline.output));
});
