import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { convertAdapterLayers } from "../scripts/lib/native-mcp-convert.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const defaultsScript = join(repoRoot, "scripts", "tlh-defaults.mjs");

const SECRET_NAME = "secret-server-name";
const SECRET_URL = "https://secret-host.invalid/mcp";

function fixture(t, { format = "v5" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tlh-native-mcp-project-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  mkdirSync(join(home, ".config", "mcp"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(project, ".pi"), { recursive: true });
  const settingsPath = join(agentDir, "settings.json");
  writeFileSync(
    settingsPath,
    JSON.stringify({ tlh: { nativeMcpCutover: { completed: true, adapterFormat: format } } }),
  );
  return {
    root,
    home,
    agentDir,
    project,
    settingsPath,
    native: join(project, ".pi", "mcp.json"),
    overlay: join(project, ".pi", "mcp-adapter.json"),
    rootJson: join(project, ".mcp.json"),
  };
}

function write(path, value) {
  writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}

function defaults(fx, args) {
  const result = spawnSync(
    process.execPath,
    [defaultsScript, "--settings", fx.settingsPath, "migrate-mcp", ...args],
    { cwd: repoRoot, encoding: "utf8", env: { ...process.env, HOME: fx.home } },
  );
  return { ...result, output: `${result.stdout}\n${result.stderr}` };
}

const backups = (fx) =>
  readdirSync(join(fx.project, ".pi")).filter((f) => f.startsWith("mcp.json.backup-"));

function seedV5(fx) {
  write(fx.native, {
    mcpServers: {
      [SECRET_NAME]: { type: "http", url: SECRET_URL },
      plain: { command: "node" },
    },
  });
  write(fx.overlay, {
    mcpServers: {
      [SECRET_NAME]: { excludeTools: ["danger"], lifecycle: "lazy" },
      plain: { disabled: true },
    },
  });
  write(fx.rootJson, { mcpServers: { shared: { command: "shared-cmd" } } });
}

test("project scope omits auth.provider servers and keeps global scope unaffected", () => {
  const layer = {
    id: "p",
    format: "adapter",
    value: {
      mcpServers: {
        a: { url: "https://example.test/mcp", auth: { provider: "github" } },
        b: { command: "node", disabled: true },
      },
    },
  };
  const project = convertAdapterLayers({ layers: [layer], scope: "project" });
  assert.equal(project.skip, undefined);
  assert.deepEqual(Object.keys(JSON.parse(project.text).mcpServers), ["b"]);
  assert.equal(JSON.parse(project.text).mcpServers.b.enabled, false);
  assert.equal(project.report.omittedByReason["provider-auth-in-project"], 1);
  const global = convertAdapterLayers({ layers: [layer], scope: "global" });
  assert.deepEqual(Object.keys(JSON.parse(global.text).mcpServers).sort(), ["a", "b"]);
});

test("preview is the default and writes nothing", (t) => {
  const fx = fixture(t);
  seedV5(fx);
  const before = [fx.native, fx.overlay, fx.rootJson].map((p) => readFileSync(p, "utf8"));
  const result = defaults(fx, ["--project", fx.project]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Would convert into/);
  assert.match(result.output, /Preview only/);
  assert.deepEqual(
    [fx.native, fx.overlay, fx.rootJson].map((p) => readFileSync(p, "utf8")),
    before,
  );
  assert.deepEqual(backups(fx), []);
});

test("apply converts overlay into native mcp.json with backup, mode kept, other files untouched", (t) => {
  const fx = fixture(t);
  seedV5(fx);
  chmodSync(fx.native, 0o640);
  const original = readFileSync(fx.native, "utf8");
  const untouched = [fx.overlay, fx.rootJson].map((p) => readFileSync(p, "utf8"));

  const result = defaults(fx, ["--project", fx.project, "--apply"]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Converted into/);
  assert.match(result.output, /Backed up previous/);

  const written = JSON.parse(readFileSync(fx.native, "utf8"));
  assert.equal(written.mcpServers.plain.enabled, false);
  assert.equal(written.mcpServers[SECRET_NAME].toolExposure.danger, "hidden");
  assert.equal(statSync(fx.native).mode & 0o777, 0o640);
  const [backup] = backups(fx);
  assert.equal(readFileSync(join(fx.project, ".pi", backup), "utf8"), original);
  assert.deepEqual(
    [fx.overlay, fx.rootJson].map((p) => readFileSync(p, "utf8")),
    untouched,
  );
  // Manual steps and dropped fields are reported by count/field name only.
  assert.match(result.output, /Dropped adapter-only fields \(servers\): lifecycle 1/);
  assert.match(result.output, /\.pi\/mcp-adapter\.json is left in place/);
  assert.doesNotMatch(result.output, new RegExp(`${SECRET_NAME}|secret-host|danger`));

  // Re-running on the converted result is a no-op.
  const again = defaults(fx, ["--project", fx.project, "--apply"]);
  assert.equal(again.status, 0, again.output);
  assert.match(again.output, /already native and up to date/);
  assert.equal(backups(fx).length, 1);
});

test("pre-v5 converts adapter-format .pi/mcp.json and ignores mcp-adapter.json", (t) => {
  const fx = fixture(t, { format: "pre-v5" });
  write(fx.native, {
    mcpServers: { a: { command: "node", disabled: true, requestTimeoutMs: 5000 } },
  });
  write(fx.overlay, { mcpServers: { a: { disabled: false } } });
  const result = defaults(fx, ["--project", fx.project, "--apply"]);
  assert.equal(result.status, 0, result.output);
  const a = JSON.parse(readFileSync(fx.native, "utf8")).mcpServers.a;
  assert.equal(a.enabled, false);
  assert.equal(a.timeout, 5);
  assert.equal(a.disabled, undefined);
  assert.doesNotMatch(result.output, /\.pi\/mcp-adapter\.json is left in place/);
});

test("--adapter-format overrides an unknown record; unknown format only reports", (t) => {
  const fx = fixture(t);
  write(fx.settingsPath, {});
  seedV5(fx);
  const before = readFileSync(fx.native, "utf8");
  const unknown = defaults(fx, ["--project", fx.project, "--apply"]);
  assert.equal(unknown.status, 0, unknown.output);
  assert.match(unknown.output, /Adapter format is unknown/);
  assert.equal(readFileSync(fx.native, "utf8"), before);
  assert.deepEqual(backups(fx), []);

  const explicit = defaults(fx, ["--project", fx.project, "--apply", "--adapter-format", "v5"]);
  assert.equal(explicit.status, 0, explicit.output);
  assert.equal(backups(fx).length, 1);
  assert.equal(defaults(fx, ["--project", fx.project, "--adapter-format", "v6"]).status, 1);
});

test("provider auth is reported and not written; root-only overlay is a manual step", (t) => {
  const fx = fixture(t);
  write(fx.native, { mcpServers: { keep: { command: "node" } } });
  write(fx.overlay, {
    mcpServers: {
      oauthy: { url: SECRET_URL, auth: { provider: "github" } },
      shared: { excludeTools: ["x"] },
    },
  });
  write(fx.rootJson, { mcpServers: { shared: { command: "shared-cmd" } } });
  const result = defaults(fx, ["--project", fx.project, "--apply"]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /1 server\(s\) use `auth: \{provider\}`/);
  assert.match(result.output, /1 server\(s\) are defined only in root \.mcp\.json/);
  assert.doesNotMatch(readFileSync(fx.native, "utf8"), /oauthy|github|shared/);
  assert.doesNotMatch(result.output, /oauthy|secret-host|shared-cmd/);
});

test("refuses symlinked and non-regular targets without writing", (t) => {
  const fx = fixture(t);
  seedV5(fx);
  const realTarget = join(fx.root, "elsewhere.json");
  write(realTarget, { mcpServers: {} });
  rmSync(fx.native);
  symlinkSync(realTarget, fx.native);
  const linked = defaults(fx, ["--project", fx.project, "--apply"]);
  assert.equal(linked.status, 1);
  assert.match(linked.output, /symlink or not a regular file/);
  assert.equal(
    readFileSync(realTarget, "utf8"),
    `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`,
  );

  rmSync(fx.native);
  mkdirSync(fx.native);
  const dir = defaults(fx, ["--project", fx.project, "--apply"]);
  assert.equal(dir.status, 1);
  assert.match(dir.output, /symlink or not a regular file/);

  rmSync(fx.native, { recursive: true });
  write(fx.native, { mcpServers: { a: { command: "node" } } });
  rmSync(fx.overlay);
  symlinkSync(realTarget, fx.overlay);
  assert.equal(defaults(fx, ["--project", fx.project, "--apply"]).status, 1);
});

test("an unparsable target is refused without echoing its contents", (t) => {
  const fx = fixture(t);
  write(fx.native, `{ "mcpServers": ${SECRET_URL} oops`);
  const result = defaults(fx, ["--project", fx.project, "--apply"]);
  assert.equal(result.status, 1);
  assert.match(result.output, /could not be parsed/);
  assert.doesNotMatch(result.output, /secret-host/);
  assert.deepEqual(backups(fx), []);
});

test("argument errors: removed flag, missing --project, wrong command", (t) => {
  const fx = fixture(t);
  const old = defaults(fx, ["--project", fx.project, "--acknowledge-unverified-mcp-configs"]);
  assert.equal(old.status, 1);
  assert.match(old.output, /--acknowledge-unverified-mcp-configs was removed/);
  const none = defaults(fx, []);
  assert.equal(none.status, 1);
  assert.match(none.output, /requires --project/);
  const missing = defaults(fx, ["--project", join(fx.root, "nope")]);
  assert.equal(missing.status, 1);
  assert.match(missing.output, /project directory not found/);
  const empty = defaults(fx, ["--project", fx.project]);
  assert.equal(empty.status, 0);
  assert.match(empty.output, /nothing to convert/);
});

test("global settings.approveTools is carried into project conversion", (t) => {
  const fx = fixture(t);
  write(join(fx.home, ".config", "mcp", "mcp.json"), { settings: { approveTools: true } });
  write(fx.native, { mcpServers: { a: { command: "node", enabled: true } } });
  write(fx.overlay, { mcpServers: { a: { lifecycle: "lazy" } } });
  const result = defaults(fx, ["--project", fx.project, "--apply"]);
  assert.equal(result.status, 0, result.output);
  assert.equal(JSON.parse(readFileSync(fx.native, "utf8")).mcpServers.a.enabled, false);
});
