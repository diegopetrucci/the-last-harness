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

import { checkedOverride, convertAdapterLayers } from "../scripts/lib/native-mcp-convert.mjs";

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
    JSON.stringify({
      tlh: { nativeMcpCutover: { completed: true, adapterFormat: format } },
    }),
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
    mcpServers: {
      a: { command: "node", disabled: true, requestTimeoutMs: 5000 },
    },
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
  write(join(fx.home, ".config", "mcp", "mcp.json"), {
    settings: { approveTools: true },
  });
  write(fx.native, { mcpServers: { a: { command: "node", enabled: true } } });
  write(fx.overlay, { mcpServers: { a: { lifecycle: "lazy" } } });
  const result = defaults(fx, ["--project", fx.project, "--apply"]);
  assert.equal(result.status, 0, result.output);
  assert.equal(JSON.parse(readFileSync(fx.native, "utf8")).mcpServers.a.enabled, false);
});

// ---- transport-less overrides of user-level servers (tlh-0kdl)

function overrideRun(t, user, overlay, { format = "v5", target } = {}) {
  const fx = fixture(t, { format });
  write(join(fx.agentDir, "mcp.json"), { mcpServers: user });
  if (format === "v5") write(fx.overlay, { mcpServers: overlay });
  else write(fx.native, { mcpServers: overlay });
  if (target) write(fx.native, target);
  const result = defaults(fx, ["--project", fx.project, "--apply"]);
  assert.equal(result.status, 0, result.output);
  return {
    fx,
    result,
    servers: JSON.parse(readFileSync(fx.native, "utf8")).mcpServers,
  };
}

const USER = { s: { command: "srv", env: { TOKEN: "user-secret" } } };

test("override: disabled project entry disables the user-level server without copying it", (t) => {
  const { servers, result, fx } = overrideRun(t, USER, {
    s: { disabled: true },
  });
  assert.deepEqual(servers, { s: { enabled: false } });
  assert.doesNotMatch(readFileSync(fx.native, "utf8"), /user-secret|srv/);
  assert.match(result.output, /1 override\(s\) of user-level servers written/);
});

test("override: excludeTools becomes hidden toolExposure", (t) => {
  const { servers } = overrideRun(t, USER, { s: { excludeTools: ["danger"] } });
  assert.deepEqual(servers, { s: { toolExposure: { danger: "hidden" } } });
});

test("override: excludeTools keeps user-level toolExposure that the override would replace", (t) => {
  const user = {
    s: { command: "srv", toolExposure: { old: "hidden", fast: "direct", "x*": "hidden" } },
  };
  const { servers } = overrideRun(t, user, { s: { excludeTools: ["danger"] } });
  assert.deepEqual(servers.s.toolExposure, {
    "x*": "hidden",
    old: "hidden",
    fast: "direct",
    danger: "hidden",
  });
  assert.equal(servers.s.exposure, undefined);
});

test("override: includeTools exposes only included names with their base exposure", (t) => {
  const user = { s: { command: "srv", toolExposure: { old: "hidden", fast: "direct" } } };
  const { servers } = overrideRun(t, user, { s: { includeTools: ["read", "fast"] } });
  assert.deepEqual(servers.s.toolExposure, { read: "codemode", fast: "direct", "*": "hidden" });
  assert.equal(Object.keys(servers.s.toolExposure).at(-1), "*");
  assert.equal(servers.s.enabled, undefined);
});

test("override: approveTools disables the server and reports the reason", (t) => {
  const { servers, result } = overrideRun(t, USER, {
    s: { approveTools: true },
  });
  assert.deepEqual(servers, { s: { enabled: false } });
  assert.match(result.output, /disabled for: approveTools 1/);
});

test("override: an inexpressible field disables the server with a count-only report", (t) => {
  const { servers, result } = overrideRun(t, USER, {
    s: { env: { A: "project-secret" } },
  });
  assert.deepEqual(servers, { s: { enabled: false } });
  assert.match(result.output, /Override fields Pi cannot express \(servers\): env 1/);
  assert.match(result.output, /override-fields 1/);
  assert.doesNotMatch(result.output, /project-secret|user-secret/);
});

test("override: a server absent from the user-level mcp.json stays omitted with a manual step", (t) => {
  const { servers, result } = overrideRun(
    t,
    { other: { command: "x" } },
    { s: { disabled: true } },
  );
  assert.deepEqual(servers, {});
  assert.match(result.output, /Omitted by reason: no-transport 1/);
  assert.match(
    result.output,
    /1 project entr\(ies\) restrict servers that neither the user-level mcp\.json nor root \.mcp\.json defines/,
  );
});

test("override: a missing user-level mcp.json keeps the entry omitted", (t) => {
  const fx = fixture(t);
  write(fx.overlay, { mcpServers: { s: { disabled: true } } });
  const result = defaults(fx, ["--project", fx.project]);
  assert.match(result.output, /Omitted by reason: no-transport 1/);
  assert.match(result.output, /neither the user-level mcp\.json nor root/);
});

test("override: pre-v5 adapter-format .pi/mcp.json override", (t) => {
  const { servers } = overrideRun(
    t,
    USER,
    { s: { disabled: true, excludeTools: ["danger"] } },
    { format: "pre-v5" },
  );
  assert.deepEqual(servers, {
    s: { toolExposure: { danger: "hidden" }, enabled: false },
  });
});

test("override: an existing project-native override is merged, not lost", (t) => {
  const { servers } = overrideRun(
    t,
    USER,
    { s: { excludeTools: ["danger"] } },
    {
      target: { mcpServers: { s: { enabled: false } } },
    },
  );
  assert.deepEqual(servers, { s: { enabled: false } });
});

test("override: preview shows counts; apply leaves overlay and root .mcp.json untouched", (t) => {
  const fx = fixture(t);
  write(join(fx.agentDir, "mcp.json"), { mcpServers: USER });
  write(fx.overlay, { mcpServers: { s: { disabled: true } } });
  write(fx.rootJson, { mcpServers: { shared: { command: "shared-cmd" } } });
  const before = [fx.overlay, fx.rootJson].map((p) => readFileSync(p, "utf8"));
  const preview = defaults(fx, ["--project", fx.project]);
  assert.match(preview.output, /1 override\(s\) of user-level servers would be written/);
  assert.match(preview.output, /Preview only/);
  assert.throws(() => readFileSync(fx.native));
  const applied = defaults(fx, ["--project", fx.project, "--apply"]);
  assert.equal(applied.status, 0, applied.output);
  assert.deepEqual(JSON.parse(readFileSync(fx.native, "utf8")), {
    mcpServers: { s: { enabled: false } },
  });
  assert.deepEqual(
    [fx.overlay, fx.rootJson].map((p) => readFileSync(p, "utf8")),
    before,
  );
});

// ---- review round 1 repros (tlh-0kdl): exact override rules via convertAdapterLayers

function convertOverride(user, overlay, { existing, root } = {}) {
  const layers = [{ id: "project-adapter", format: "adapter", value: { mcpServers: overlay } }];
  let target;
  if (existing) {
    const value = { mcpServers: existing };
    layers.unshift({ id: "project-native", format: "native", value });
    target = { layerId: "project-native", text: JSON.stringify(value) };
  }
  const r = convertAdapterLayers({
    layers,
    ...(target ? { target } : {}),
    scope: "project",
    userServers: user,
    rootServerNames: root ?? [],
  });
  return { servers: JSON.parse(r.text).mcpServers, overrides: r.overrides };
}

// Pi's lookup (getMcpToolExposure in dist/core/mcp-servers.js), own keys and aliases resolved.
function lookup(cfg, tool) {
  const fix = (v) => (v === "codemode-deferred" ? "codemode" : v);
  const map = cfg.toolExposure ?? {};
  if (Object.hasOwn(map, tool)) return fix(map[tool]);
  for (const [pattern, value] of Object.entries(map)) {
    if (!pattern.includes("*")) continue;
    const source = pattern
      .split("*")
      .map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    if (new RegExp(`^${source}$`).test(tool)) return fix(value);
  }
  return fix(cfg.exposure ?? "codemode");
}

test("override repro 1: directTools on a hidden server exposes nothing and is a manual step", () => {
  const { servers, overrides } = convertOverride(
    { s: { command: "x", exposure: "hidden" } },
    { s: { directTools: ["b"] } },
  );
  assert.deepEqual(servers, {});
  assert.equal(overrides.directToolsNotCarried, 1);
  assert.equal(overrides.written, 0);
});

test("override repro 2: a user-level hidden pattern still beats includeTools", () => {
  const user = { s: { command: "x", toolExposure: { "b*": "hidden" } } };
  const { servers } = convertOverride(user, { s: { includeTools: ["bx", "c"] } });
  const effective = { ...user.s, ...servers.s };
  assert.equal(lookup(effective, "bx"), "hidden");
  assert.equal(lookup(effective, "c"), "codemode");
  assert.equal(lookup(effective, "other"), "hidden");
});

test("override repro 3: a project exclude pattern hides user-level exact entries", () => {
  const user = { s: { command: "x", toolExposure: { ax: "direct" } } };
  const { servers } = convertOverride(user, { s: { excludeTools: ["a*"] } });
  const effective = { ...user.s, ...servers.s };
  assert.equal(lookup(effective, "ax"), "hidden");
  assert.equal(lookup(effective, "az"), "hidden");
  assert.equal(lookup(effective, "b"), "codemode");
});

test("override repro 4: an existing v5 override keeps its exposure and toolExposure", () => {
  const existing = { s: { exposure: "direct", toolExposure: { x: "codemode" } } };
  const { servers } = convertOverride(
    { s: { command: "x" } },
    { s: { excludeTools: ["q"] } },
    { existing },
  );
  assert.equal(servers.s.exposure, "direct");
  assert.deepEqual(servers.s.toolExposure, { x: "codemode", q: "hidden" });
});

test("override repro 5: directTools: true never makes a hidden-exposure server reachable", () => {
  const user = { s: { command: "x", exposure: "hidden", toolExposure: { a: "codemode" } } };
  const { servers, overrides } = convertOverride(user, { s: { directTools: true } });
  assert.deepEqual(servers, {});
  assert.equal(lookup(user.s, "a"), "codemode");
  assert.equal(overrides.directToolsNotCarried, 1);
});

test("override repro 6: includeTools keeps base exposure for included names, hides the rest", () => {
  const user = { s: { command: "x", toolExposure: { a: "direct" } } };
  const { servers } = convertOverride(user, { s: { includeTools: ["a", "b"] } });
  const effective = { ...user.s, ...servers.s };
  assert.equal(lookup(effective, "a"), "direct");
  assert.equal(lookup(effective, "b"), "codemode");
  assert.equal(lookup(effective, "c"), "hidden");
});

test("override repro 7: a server defined in user-level and root files is overridden; an unknown one is a manual step", () => {
  const { servers, overrides } = convertOverride(
    { a: { command: "x" } },
    { a: { disabled: true }, b: { disabled: true } },
    { root: ["a"] },
  );
  assert.deepEqual(servers, { a: { enabled: false } });
  assert.equal(overrides.unknownServers, 1);
  const { overrides: rootKnown } = convertOverride(
    { a: { command: "x" } },
    { a: { disabled: true }, b: { disabled: true } },
    { root: ["a", "b"] },
  );
  assert.equal(rootKnown.unknownServers, 0);
});

test("override: an already-disabled base is never re-enabled", () => {
  const { servers } = convertOverride(
    { s: { command: "x", enabled: false } },
    { s: { excludeTools: ["q"] } },
  );
  assert.deepEqual(servers, {});
});

test("override: non-exact includeTools and an inexpressible excludeTools disable the server", () => {
  const a = convertOverride({ s: { command: "x" } }, { s: { includeTools: ["a*"] } });
  assert.equal(a.servers.s.enabled, false);
  assert.equal(a.overrides.disabledByReason.includeTools, 1);
  const b = convertOverride({ s: { command: "x" } }, { s: { excludeTools: ["a?"] } });
  assert.equal(b.servers.s.enabled, false);
  assert.equal(b.overrides.disabledByReason.excludeTools, 1);
});

test("override property: never less hidden than the project allows, otherwise the base exposure", () => {
  const tools = ["a", "ax", "az", "b", "bx", "c", "s_a", "d.e"];
  const baseMaps = [
    {},
    { a: "direct" },
    { "b*": "hidden" },
    { ax: "direct", "a*": "codemode" },
    { c: "hidden", "*": "deferred" },
    { "*": "hidden", c: "codemode" },
  ];
  const exposures = [undefined, "direct", "deferred", "hidden"];
  const excludes = [undefined, ["a"], ["a*"], ["bx", "c"], ["b*"], ["d.e"]];
  const includes = [undefined, ["a"], ["a", "bx"], ["c", "d.e"]];
  const patternMatch = (sel, tool) =>
    new RegExp(
      `^${sel
        .split("*")
        .map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*")}$`,
    ).test(tool);
  const existings = [
    undefined,
    { exposure: "codemode-deferred" },
    { toolExposure: { a: "hidden", b: "codemode-deferred" } },
    { enabled: false, exposure: "direct" },
  ];
  for (const existing of existings) {
    for (const toolExposure of baseMaps) {
      for (const exposure of exposures) {
        for (const exclude of excludes) {
          for (const include of includes) {
            if (!exclude && !include) continue;
            const user = { s: { command: "x", toolExposure, ...(exposure ? { exposure } : {}) } };
            const overlay = {
              s: {
                ...(exclude ? { excludeTools: exclude } : {}),
                ...(include ? { includeTools: include } : {}),
              },
            };
            const { servers } = convertOverride(
              user,
              overlay,
              existing ? { existing: { s: existing } } : {},
            );
            const effective = { ...user.s, ...existing, ...servers.s };
            const label = JSON.stringify({ user: user.s, existing, overlay });
            const baseCfg = { ...user.s, ...existing };
            if (existing?.enabled === false) {
              assert.equal(effective.enabled, false, label);
              continue;
            }
            assert.equal(effective.enabled, undefined, label);
            for (const tool of tools) {
              const excluded = (exclude ?? []).some((sel) => patternMatch(sel, tool));
              const outside = include !== undefined && !include.includes(tool);
              const got = lookup(effective, tool);
              if (excluded || outside) assert.equal(got, "hidden", `${label} ${tool}`);
              else assert.equal(got, lookup(baseCfg, tool), `${label} ${tool}`);
            }
          }
        }
      }
    }
  }
});

// ---- review round 2 (tlh-0kdl)

test("override round 2: an alias exposure in an existing override keeps enabled:false", () => {
  const existing = { s: { enabled: false, exposure: "codemode-deferred" } };
  const { servers } = convertOverride(
    { s: { command: "x" } },
    { s: { excludeTools: ["q"] } },
    { existing },
  );
  assert.deepEqual(servers, existing);
});

test("override round 2: alias values in an existing toolExposure keep hidden entries", () => {
  const existing = { s: { toolExposure: { a: "hidden", b: "codemode-deferred" } } };
  const { servers } = convertOverride(
    { s: { command: "x" } },
    { s: { excludeTools: ["q"] } },
    { existing },
  );
  assert.equal(servers.s.toolExposure.a, "hidden");
  assert.equal(servers.s.toolExposure.b, "codemode-deferred");
  assert.equal(servers.s.toolExposure.q, "hidden");
});

test("override round 2: a user-level server with an alias exposure is not unknown", () => {
  const { servers, overrides } = convertOverride(
    { s: { command: "x", exposure: "codemode-deferred" } },
    { s: { disabled: true } },
  );
  assert.deepEqual(servers, { s: { enabled: false } });
  assert.equal(overrides.unknownServers, 0);
});

test("override round 2: includeTools names that are Object.prototype members stay exact keys", () => {
  const user = { s: { command: "x" } };
  const { servers } = convertOverride(user, {
    s: { disabled: true, includeTools: ["toString", "constructor"] },
  });
  const tx = servers.s.toolExposure;
  assert.equal(tx.toString, "codemode");
  assert.equal(tx.constructor, "codemode");
  assert.equal(tx["*"], "hidden");
  assert.equal(servers.s.enabled, false);
});

test("override round 2: a __proto__ key survives in the written map", () => {
  const user = JSON.parse(
    '{"s":{"command":"x","toolExposure":{"__proto__":"hidden","a":"direct"}}}',
  );
  const { servers } = convertOverride(user, { s: { excludeTools: ["q"] } });
  assert.ok(Object.hasOwn(servers.s.toolExposure, "__proto__"));
  assert.equal(servers.s.toolExposure.q, "hidden");
  const inc = convertOverride(user, { s: { includeTools: ["__proto__"] } });
  assert.ok(Object.hasOwn(inc.servers.s.toolExposure, "__proto__"));
});

test("override round 2: the backstop replaces an invalid override with enabled:false", () => {
  assert.deepEqual(checkedOverride({ toolExposure: { a: "bogus" } }), {
    entry: { enabled: false },
    invalid: true,
  });
  assert.equal(checkedOverride({ enabled: "no" }).invalid, true);
  assert.equal(checkedOverride({ env: {} }).invalid, true);
  assert.equal(checkedOverride({ exposure: "bogus" }).invalid, true);
  const ok = { enabled: false, exposure: "codemode-deferred", toolExposure: { a: "hidden" } };
  assert.deepEqual(checkedOverride(ok), { entry: ok, invalid: false });
});
