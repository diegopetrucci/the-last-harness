import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import {
  collectNativeMcpFindings,
  countProjectMcpJsonSkips,
  settingsMcpFindings,
} from "../scripts/lib/native-mcp-report.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const adapterSource = "npm:@diegopetrucci/pi-mcp-adapter@5.5.0";
const marker = (format = "v5") => ({
  nativeMcpCutover: { completed: true, adapterFormat: format },
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "tlh-native-mcp-report-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  mkdirSync(join(home, ".config", "mcp"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(project, ".pi"), { recursive: true });
  return { root, home, agentDir, project };
}

const put = (path, value) => writeFileSync(path, JSON.stringify(value));
const find = (fx, settings = {}) =>
  collectNativeMcpFindings({
    agentDir: fx.agentDir,
    homeDir: fx.home,
    projectDir: fx.project,
    settings,
  });
const details = (findings) => findings.map((f) => `${f.level} ${f.detail}`).join("\n");

test("adapter package after the marker warns; before the marker it does not", () => {
  const marked = { packages: [adapterSource], tlh: marker() };
  const findings = settingsMcpFindings(marked, { builtinNeedsMarker: true });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].level, "WARN");
  assert.match(
    findings[0].detail,
    /1 MCP adapter package entry .*agents lose MCP access.*tlh remove/,
  );
  assert.deepEqual(
    settingsMcpFindings({ packages: [adapterSource] }, { builtinNeedsMarker: true }),
    [],
  );
  // Recognizes the other adapter identities too.
  const other = { packages: [{ source: "npm:pi-mcp-adapter" }], tlh: marker() };
  assert.equal(settingsMcpFindings(other, { builtinNeedsMarker: true }).length, 1);
});

test("-builtin:mcp warns in doctor mode always, and in update mode only after the marker", () => {
  const settings = { extensions: ["-builtin:mcp"] };
  const doctor = settingsMcpFindings(settings, { builtinNeedsMarker: false });
  assert.equal(doctor.length, 1);
  assert.match(doctor[0].detail, /disables Pi MCP.*Remove that entry/);
  assert.deepEqual(settingsMcpFindings(settings, { builtinNeedsMarker: true }), []);
  const marked = settingsMcpFindings({ ...settings, tlh: marker() }, { builtinNeedsMarker: true });
  assert.equal(marked.length, 1);
  const managed = settingsMcpFindings(
    { ...settings, tlh: { builtinMcpExclusionManaged: true } },
    { builtinNeedsMarker: false },
  );
  assert.match(managed[0].detail, /TLH-managed.*`tlh update` withdraws/);
});

test("leftover global adapter config reports counts and import kinds only", (t) => {
  const fx = fixture(t);
  put(join(fx.agentDir, "mcp-adapter.json"), {
    mcpServers: { "secret-a": { command: "secret-cmd" }, b: { command: "x" } },
    imports: ["cursor", "codex", "weird-secret-kind"],
  });
  put(join(fx.home, ".config", "mcp", "mcp.json"), { mcpServers: { c: { command: "x" } } });
  put(join(fx.agentDir, "mcp.json"), {
    mcpServers: {},
    settings: { approveTools: true },
    imports: ["vscode"],
  });
  const text = details(find(fx));
  assert.match(
    text,
    /WARN mcp-adapter\.json .*2 servers; adapter imports not loaded: codex, cursor, other/,
  );
  assert.match(text, /INFO ~\/\.config\/mcp\/mcp\.json .*1 server\)/);
  assert.match(
    text,
    /WARN agent-dir mcp\.json carries adapter-only top-level keys .*: settings, imports \(imports: vscode\)/,
  );
  assert.doesNotMatch(text, /secret|weird/);
});

test("project adapter files, adapter-only fields, and the trust notice", (t) => {
  const fx = fixture(t);
  put(join(fx.project, ".pi", "mcp-adapter.json"), { mcpServers: { s: { disabled: true } } });
  put(join(fx.project, ".pi", "mcp.json"), {
    mcpServers: {
      "secret-name": { command: "node", includeTools: ["x"], lifecycle: "lazy" },
      ok: { command: "node", enabled: true },
    },
  });
  const unknown = details(find(fx, { tlh: marker("pre-v5") }));
  assert.match(
    unknown,
    /WARN project \.pi\/mcp-adapter\.json exists \(1 server\).*migrate-mcp --project/,
  );
  assert.match(
    unknown,
    /WARN project \.pi\/mcp\.json has adapter-only settings .*1 server with fields includeTools, lifecycle/,
  );
  assert.match(
    unknown,
    /INFO project \.pi\/mcp\.json is only loaded in trusted projects; headless runs/,
  );
  assert.doesNotMatch(unknown, /secret-name/);
  // A v5 profile never honored adapter-only fields in native .pi/mcp.json.
  assert.doesNotMatch(details(find(fx, { tlh: marker("v5") })), /adapter-only settings/);
});

test("trust decisions: ancestor decision, defaultProjectTrust", (t) => {
  const fx = fixture(t);
  put(join(fx.project, ".pi", "mcp.json"), { mcpServers: {} });
  assert.match(details(find(fx)), /headless runs/);
  put(join(fx.agentDir, "trust.json"), { [fx.root]: true });
  assert.doesNotMatch(details(find(fx)), /headless runs|untrusted/);
  put(join(fx.agentDir, "trust.json"), { [fx.root]: true, [fx.project]: false });
  assert.match(details(find(fx)), /project is untrusted/);
  put(join(fx.agentDir, "trust.json"), {});
  assert.doesNotMatch(details(find(fx, { defaultProjectTrust: "always" })), /headless|untrusted/);
});

test("root .mcp.json: skipped servers counted by reason, global collisions are INFO", (t) => {
  const fx = fixture(t);
  put(join(fx.project, ".mcp.json"), {
    mcpServers: {
      one: { command: "a", includeTools: ["x"] },
      two: { command: "a", excludeTools: ["x"] },
      three: { command: "a", auth: "bearer" },
      four: { command: "a", mystery: 1 },
      fine: { command: "a", auth: "oauth", lifecycle: "lazy", disabled: false },
      off: { command: "a", includeTools: ["x"], disabled: true },
      "secret-shared": { url: "https://secret-host.invalid" },
    },
  });
  put(join(fx.agentDir, "mcp.json"), { mcpServers: { "secret-shared": { command: "g" } } });
  const text = details(find(fx));
  assert.match(
    text,
    /WARN root \.mcp\.json: pi-project-mcp-json still skips 4 servers \(includeTools 1, excludeTools 1, auth 1, unknown fields 1\)/,
  );
  assert.match(text, /INFO 1 root \.mcp\.json server share a name with a global mcp\.json server/);
  assert.doesNotMatch(text, /secret|mystery/);
  assert.deepEqual(
    countProjectMcpJsonSkips({
      settings: { approveTools: ["x"] },
      mcpServers: { a: { command: "a" }, b: { command: "b" } },
    }),
    { "settings.approveTools": 2 },
  );
  assert.deepEqual(
    countProjectMcpJsonSkips({ settings: { approveTools: false }, mcpServers: { a: {} } }),
    {},
  );
});

test("doctor prints the native MCP section read-only and count-only", (t) => {
  const fx = fixture(t);
  const settingsPath = join(fx.agentDir, "settings.json");
  const settings = JSON.stringify({
    packages: [adapterSource],
    extensions: ["-builtin:mcp"],
    tlh: marker(),
  });
  writeFileSync(settingsPath, settings);
  put(join(fx.project, ".pi", "mcp-adapter.json"), {
    mcpServers: { "secret-name": { command: "x" } },
  });
  const adapterBefore = readFileSync(join(fx.project, ".pi", "mcp-adapter.json"), "utf8");
  const result = spawnSync(
    process.execPath,
    [
      join(repoRoot, "scripts", "tlh-doctor.mjs"),
      "--agent-dir",
      fx.agentDir,
      "--package-root",
      repoRoot,
    ],
    { cwd: fx.project, encoding: "utf8", env: { ...process.env, HOME: fx.home } },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /WARN native MCP: 1 MCP adapter package entry/);
  assert.match(output, /WARN native MCP: settings\.json extensions contains "-builtin:mcp"/);
  assert.match(output, /WARN native MCP: project \.pi\/mcp-adapter\.json exists/);
  assert.doesNotMatch(output, /secret-name/);
  assert.equal(readFileSync(settingsPath, "utf8"), settings);
  assert.equal(readFileSync(join(fx.project, ".pi", "mcp-adapter.json"), "utf8"), adapterBefore);
});
