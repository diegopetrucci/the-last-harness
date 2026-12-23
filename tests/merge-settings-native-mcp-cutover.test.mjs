import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

import { tempFixture as createMergeFixture, readJson } from "./support/merge-settings-fixtures.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const mergeScript = join(repoRoot, "scripts", "merge-settings.mjs");
const settingsDefaults = readJson(join(repoRoot, "config", "settings.defaults.json"));
const harnessPackage = "git:github.com/diegopetrucci/the-last-harness";
const sentinel = "9999.0.0";
const adapterNpm = "npm:@diegopetrucci/pi-mcp-adapter";

function fixture(settings, { home = true } = {}) {
  const f = createMergeFixture(settings.__defaults ?? settingsDefaults, {
    packages: [harnessPackage],
    lastChangelogVersion: sentinel,
    ...settings,
  });
  const dir = dirname(f.settings);
  f.agentDir = dir;
  f.homeDir = join(dir, "home");
  if (home) mkdirSync(join(f.homeDir, ".config", "mcp"), { recursive: true });
  return f;
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function installAdapter(f, version, name = "@diegopetrucci/pi-mcp-adapter") {
  writeJson(join(f.agentDir, "npm", "node_modules", name, "package.json"), { name, version });
}

function runFull(f, { dryRun = false, quiet = false } = {}) {
  const args = [
    mergeScript,
    f.defaults,
    "--settings",
    f.settings,
    "--default-extensions",
    f.extensions,
  ];
  if (dryRun) args.push("--dry-run");
  if (quiet) args.push("--quiet");
  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    env: { ...process.env, HOME: f.homeDir },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

// stdout + stderr, since warnings go to stderr.
const run = (f, options) => {
  const { stdout, stderr } = runFull(f, options);
  return `${stdout}${stderr}`;
};

const sharedPath = (f) => join(f.homeDir, ".config", "mcp", "mcp.json");
const nativePath = (f) => join(f.agentDir, "mcp.json");
const sharedServers = { mcpServers: { files: { command: "npx", args: ["-y", "files-mcp"] } } };
const backups = (f, base) => readdirSync(f.agentDir).filter((n) => n.startsWith(`${base}.backup-`));

test("v5 adapter: converts, backs up, removes every adapter form, writes marker", () => {
  const f = fixture({
    packages: [
      harnessPackage,
      `${adapterNpm}@5.6.0`,
      "npm:pi-mcp-adapter@5.5.0",
      { source: "git:github.com/diegopetrucci/pi-mcp-adapter@v5.0.0", extensions: [] },
      "npm:keep-me",
    ],
    tlh: {
      disabledDefaultExtensions: ["other"],
      mcpAdapter: { stayOnLegacy: true },
    },
  });
  writeJson(sharedPath(f), sharedServers);
  writeJson(nativePath(f), { mcpServers: { existing: { url: "https://example.test/mcp" } } });
  const sharedBefore = readFileSync(sharedPath(f), "utf8");

  const out = run(f);
  const after = readJson(f.settings);
  assert.deepEqual(
    after.packages.filter((p) => JSON.stringify(p).includes("mcp-adapter")),
    [],
  );
  assert.ok(after.packages.includes("npm:keep-me"));
  assert.deepEqual(after.tlh.disabledDefaultExtensions, ["other"]);
  assert.equal(after.tlh.mcpAdapter, undefined);
  assert.deepEqual(after.tlh.nativeMcpCutover, { completed: true, adapterFormat: "v5" });
  const native = readJson(nativePath(f));
  assert.ok(native.mcpServers.files, "shared server converted");
  assert.ok(native.mcpServers.existing, "native server kept");
  assert.equal(backups(f, "mcp.json").length, 1);
  assert.equal(backups(f, "settings.json").length, 1);
  assert.equal(readFileSync(sharedPath(f), "utf8"), sharedBefore);
  assert.match(out, /Converted MCP config/);
  assert.match(out, /Removed 3 MCP adapter package entries/);
  assert.match(out, /install\.md#native-mcp-cutover/);
});

test("cutover keeps a server env value containing ,} unchanged", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  const token = "abc,}xyz,]end";
  writeFileSync(
    sharedPath(f),
    `{"mcpServers":{"s":{"command":"x","env":{"TOKEN":${JSON.stringify(token)}},"args":["a,]b"]}}}`,
  );
  run(f);
  const server = readJson(nativePath(f)).mcpServers.s;
  assert.equal(server.env.TOKEN, token);
  assert.deepEqual(server.args, ["a,]b"]);
});

test("created mcp.json uses mode 0600 and there is no mcp.json backup", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  writeJson(sharedPath(f), sharedServers);
  run(f);
  assert.equal(statSync(nativePath(f)).mode & 0o777, 0o600);
  assert.equal(backups(f, "mcp.json").length, 0);
});

test("existing mcp.json mode is preserved", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  writeJson(sharedPath(f), sharedServers);
  writeJson(nativePath(f), { mcpServers: {} });
  chmodSync(nativePath(f), 0o640);
  run(f);
  assert.equal(statSync(nativePath(f)).mode & 0o777, 0o640);
});

test("pre-v5 adapter (declared and installed) converts its own mcp.json and records pre-v5", () => {
  const declared = fixture({ packages: [harnessPackage, `${adapterNpm}@2.36.0`] });
  writeJson(nativePath(declared), sharedServers);
  run(declared);
  assert.equal(readJson(declared.settings).tlh.nativeMcpCutover.adapterFormat, "pre-v5");
  assert.ok(readJson(nativePath(declared)).mcpServers.files);

  const installed = fixture({ packages: [harnessPackage, adapterNpm] });
  installAdapter(installed, "2.36.0");
  writeJson(nativePath(installed), sharedServers);
  run(installed);
  assert.equal(readJson(installed.settings).tlh.nativeMcpCutover.adapterFormat, "pre-v5");
});

test("unknown format (unresolvable or conflicting) skips conversion but removes and marks", () => {
  const unresolved = fixture({ packages: [harnessPackage, adapterNpm] });
  writeJson(sharedPath(unresolved), sharedServers);
  const out = run(unresolved);
  assert.equal(existsSync(nativePath(unresolved)), false);
  assert.match(out, /was not converted \(unknown-adapter-format/);
  const s = readJson(unresolved.settings);
  assert.deepEqual(s.tlh.nativeMcpCutover, { completed: true, adapterFormat: "unknown" });
  assert.equal(
    s.packages.some((p) => String(p).includes("mcp-adapter")),
    false,
  );

  const conflict = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  installAdapter(conflict, "2.36.0");
  writeJson(sharedPath(conflict), sharedServers);
  run(conflict);
  assert.equal(readJson(conflict.settings).tlh.nativeMcpCutover.adapterFormat, "unknown");
  assert.equal(existsSync(nativePath(conflict)), false);
});

test("fresh profile: marker written as none, nothing noisy, shared MCP config never converted", () => {
  const clean = fixture({});
  const quiet = runFull(clean, { quiet: true });
  assert.equal(`${quiet.stdout}${quiet.stderr}`, "");
  assert.deepEqual(readJson(clean.settings).tlh.nativeMcpCutover, {
    completed: true,
    adapterFormat: "none",
  });

  const withShared = fixture({});
  writeJson(sharedPath(withShared), sharedServers);
  writeJson(join(withShared.homeDir, ".config", "mcp", "mcp-adapter.json"), sharedServers);
  const out = run(withShared);
  assert.equal(existsSync(nativePath(withShared)), false);
  assert.doesNotMatch(out, /not converted/);
  assert.equal(readJson(withShared.settings).tlh.nativeMcpCutover.adapterFormat, "none");
});

test("never widen: opted-out adapter is cleaned up but its shared config is not converted", () => {
  const f = fixture({
    packages: [harnessPackage, `${adapterNpm}@5.6.0`],
    tlh: { disabledDefaultExtensions: ["mcporter", "other"] },
  });
  writeJson(sharedPath(f), sharedServers);
  const out = run(f);
  assert.equal(existsSync(nativePath(f)), false);
  assert.doesNotMatch(out, /not converted/);
  const s = readJson(f.settings);
  assert.deepEqual(s.tlh.nativeMcpCutover, { completed: true, adapterFormat: "none" });
  assert.deepEqual(s.tlh.disabledDefaultExtensions, ["other"]);
  assert.equal(
    s.packages.some((p) => String(p).includes("mcp-adapter")),
    false,
  );
});

test("never widen: package-filter-disabled adapter is removed without conversion", () => {
  const f = fixture({
    packages: [harnessPackage, { source: `${adapterNpm}@5.6.0`, extensions: [] }],
  });
  writeJson(sharedPath(f), sharedServers);
  run(f);
  assert.equal(existsSync(nativePath(f)), false);
  const s = readJson(f.settings);
  assert.equal(s.tlh.nativeMcpCutover.adapterFormat, "none");
  assert.equal(
    s.packages.some((p) => JSON.stringify(p).includes("mcp-adapter")),
    false,
  );
});

test("never widen: -/! whole-extension package filters on the adapter are removed without conversion", () => {
  for (const filter of ["-index.ts", "!index.ts", "-*", "!*"]) {
    const f = fixture({
      packages: [harnessPackage, { source: `${adapterNpm}@5.6.0`, extensions: [filter] }],
    });
    writeJson(sharedPath(f), sharedServers);
    run(f);
    assert.equal(existsSync(nativePath(f)), false, filter);
    const s = readJson(f.settings);
    assert.equal(s.tlh.nativeMcpCutover.adapterFormat, "none", filter);
    assert.equal(
      s.packages.some((p) => JSON.stringify(p).includes("mcp-adapter")),
      false,
      filter,
    );
  }
});

test("--no-native-mcp-cutover skips conversion, adapter removal, marker, and -builtin:mcp withdrawal", () => {
  const f = fixture({
    extensions: ["-builtin:mcp"],
    tlh: { builtinMcpExclusionManaged: true },
    packages: [harnessPackage, `${adapterNpm}@5.6.0`],
  });
  writeJson(sharedPath(f), sharedServers);
  const result = spawnSync(
    process.execPath,
    [
      mergeScript,
      f.defaults,
      "--settings",
      f.settings,
      "--default-extensions",
      f.extensions,
      "--no-native-mcp-cutover",
    ],
    { cwd: repoRoot, env: { ...process.env, HOME: f.homeDir }, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const s = readJson(f.settings);
  assert.equal(existsSync(nativePath(f)), false);
  assert.equal(s.tlh.nativeMcpCutover, undefined);
  assert.ok(s.packages.includes(`${adapterNpm}@5.6.0`));
  assert.deepEqual(s.extensions, ["-builtin:mcp"]);
  assert.equal(s.tlh.builtinMcpExclusionManaged, true);
});

test("deferred cutover keeps the TLH-marked -builtin:mcp exclusion; marker present withdraws it", () => {
  const f = fixture({
    extensions: ["-builtin:mcp"],
    tlh: { builtinMcpExclusionManaged: true },
    packages: [harnessPackage, `${adapterNpm}@5.6.0`],
  });
  writeJson(sharedPath(f), sharedServers);
  const target = join(f.agentDir, "real-mcp.json");
  writeJson(target, { mcpServers: {} });
  symlinkSync(target, nativePath(f));
  const out = run(f);
  assert.match(out, /symlink or not a regular file/);
  const s = readJson(f.settings);
  assert.deepEqual(s.extensions, ["-builtin:mcp"]);
  assert.equal(s.tlh.builtinMcpExclusionManaged, true);
  assert.equal(s.tlh.nativeMcpCutover, undefined);

  const done = fixture({
    extensions: ["-builtin:mcp"],
    tlh: {
      builtinMcpExclusionManaged: true,
      nativeMcpCutover: { completed: true, adapterFormat: "none" },
    },
  });
  run(done);
  assert.equal(readJson(done.settings).extensions, undefined);
});

test("opted-out profile still prunes aliases and completes", () => {
  const f = fixture({
    tlh: { disabledDefaultExtensions: ["mcporter", "mcp-adapter", "pi-mcp-adapter"] },
  });
  run(f);
  const s = readJson(f.settings);
  assert.equal(s.tlh.disabledDefaultExtensions, undefined);
  assert.equal(s.tlh.nativeMcpCutover.completed, true);
});

test("user-installed unpinned and npm:pi-mcp-adapter selections are removed", () => {
  const f = fixture({ packages: [harnessPackage, "npm:pi-mcp-adapter@^5.0.0"] });
  installAdapter(f, "5.6.0", "pi-mcp-adapter");
  run(f);
  const s = readJson(f.settings);
  assert.equal(
    s.packages.some((p) => String(p).includes("mcp-adapter")),
    false,
  );
  assert.equal(s.tlh.nativeMcpCutover.adapterFormat, "v5");
});

test("TLH-marked builtin:mcp exclusion is withdrawn; an unmarked one is kept with a warning", () => {
  const marked = fixture({
    extensions: ["-builtin:mcp"],
    tlh: { builtinMcpExclusionManaged: true },
    packages: [harnessPackage, `${adapterNpm}@5.6.0`],
  });
  const out = run(marked);
  const m = readJson(marked.settings);
  assert.equal(m.extensions, undefined);
  assert.equal(m.tlh.builtinMcpExclusionManaged, undefined);
  assert.match(out, /Withdrew the TLH-managed -builtin:mcp/);

  const unmarked = fixture({
    extensions: ["-builtin:mcp"],
    packages: [harnessPackage, `${adapterNpm}@5.6.0`],
  });
  const warning = run(unmarked);
  assert.match(warning, /disables Pi MCP/);
  assert.deepEqual(readJson(unmarked.settings).extensions, ["-builtin:mcp"]);
});

test("dry-run reports and writes nothing", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  writeJson(sharedPath(f), sharedServers);
  const before = readFileSync(f.settings, "utf8");
  const out = run(f, { dryRun: true });
  assert.equal(readFileSync(f.settings, "utf8"), before);
  assert.equal(existsSync(nativePath(f)), false);
  assert.match(out, /Would convert MCP config/);
  assert.match(out, /Would remove 1 MCP adapter package entry/);
});

test("marker present: no cutover work, re-added adapter is left alone", () => {
  const f = fixture({
    packages: [harnessPackage, `${adapterNpm}@5.6.0`],
    tlh: { nativeMcpCutover: { completed: true, adapterFormat: "v5" }, mcpAdapter: { x: 1 } },
  });
  writeJson(sharedPath(f), sharedServers);
  const out = run(f);
  const s = readJson(f.settings);
  assert.ok(s.packages.includes(`${adapterNpm}@5.6.0`));
  assert.deepEqual(s.tlh.mcpAdapter, { x: 1 });
  assert.equal(existsSync(nativePath(f)), false);
  assert.doesNotMatch(out, /MCP adapter package/);
});

// Runs merge-settings with a preload hook that fails renames onto mcp.json.
function runWithRenameFailure(f) {
  const hook = join(f.agentDir, "rename-fail-hook.mjs");
  writeFileSync(
    hook,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const orig = fs.renameSync;
fs.renameSync = (from, to, ...rest) => {
  if (String(to).endsWith("/mcp.json")) {
    throw Object.assign(new Error("no space"), { code: "ENOSPC" });
  }
  return orig(from, to, ...rest);
};
syncBuiltinESMExports();
`,
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      hook,
      mergeScript,
      f.defaults,
      "--settings",
      f.settings,
      "--default-extensions",
      f.extensions,
    ],
    { cwd: repoRoot, env: { ...process.env, HOME: f.homeDir }, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return `${result.stdout}${result.stderr}`;
}

test("write failure leaves no marker and the next run retries and converges", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  writeJson(sharedPath(f), sharedServers);
  writeJson(nativePath(f), { mcpServers: {} });

  const first = runWithRenameFailure(f);
  assert.match(first, /native MCP cutover skipped/);
  const mid = readJson(f.settings);
  assert.equal(mid.tlh?.nativeMcpCutover, undefined);
  assert.ok(mid.packages.includes(`${adapterNpm}@5.6.0`), "adapter kept until conversion succeeds");

  run(f);
  const done = readJson(f.settings);
  assert.deepEqual(done.tlh.nativeMcpCutover, { completed: true, adapterFormat: "v5" });
  assert.ok(readJson(nativePath(f)).mcpServers.files);

  const settingsAfter = readFileSync(f.settings, "utf8");
  const mcpAfter = readFileSync(nativePath(f), "utf8");
  run(f);
  assert.equal(readFileSync(f.settings, "utf8"), settingsAfter);
  assert.equal(readFileSync(nativePath(f), "utf8"), mcpAfter);
});

test("failed write then a user-created mcp.json still converts on the next run", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  writeJson(sharedPath(f), sharedServers);
  runWithRenameFailure(f);
  assert.equal(existsSync(nativePath(f)), false);
  assert.equal(existsSync(join(f.agentDir, ".tlh-native-mcp-cutover.pending.json")), false);

  writeJson(nativePath(f), { mcpServers: { mine: { command: "m" } } });
  const out = run(f);
  const native = readJson(nativePath(f));
  assert.ok(native.mcpServers.files, "converted");
  assert.ok(native.mcpServers.mine, "user server kept");
  assert.doesNotMatch(out, /not converted/);
  assert.equal(readJson(f.settings).tlh.nativeMcpCutover.completed, true);
});

test("unreadable or directory MCP layer defers the cutover without failing the merge", () => {
  const dirLayer = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  mkdirSync(join(dirLayer.agentDir, "mcp-adapter.json"));
  const out = run(dirLayer);
  assert.match(out, /MCP cutover skipped for this run/);
  assert.match(out, /EISDIR/);
  const s = readJson(dirLayer.settings);
  assert.equal(s.tlh?.nativeMcpCutover, undefined);
  assert.ok(s.packages.includes(`${adapterNpm}@5.6.0`));
  rmSync(join(dirLayer.agentDir, "mcp-adapter.json"), { recursive: true });
  run(dirLayer);
  assert.equal(readJson(dirLayer.settings).tlh.nativeMcpCutover.completed, true);

  if (process.getuid?.() !== 0) {
    const noread = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
    writeJson(sharedPath(noread), sharedServers);
    chmodSync(sharedPath(noread), 0o000);
    try {
      const o = run(noread);
      assert.match(o, /MCP cutover skipped for this run/);
      assert.match(o, /EACCES/);
      assert.doesNotMatch(o, /files-mcp/);
      assert.equal(readJson(noread.settings).tlh?.nativeMcpCutover, undefined);
    } finally {
      chmodSync(sharedPath(noread), 0o600);
    }
    run(noread);
    assert.equal(readJson(noread.settings).tlh.nativeMcpCutover.completed, true);
  }
});

test("symlinked mcp.json gets a fixed skip message, no retry promise, no marker", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  writeJson(sharedPath(f), sharedServers);
  const real = join(f.agentDir, "real-mcp.json");
  writeJson(real, { mcpServers: {} });
  symlinkSync(real, nativePath(f));
  const out = run(f);
  assert.match(out, /symlink or not a regular file/);
  assert.doesNotMatch(out, /retried/);
  const s = readJson(f.settings);
  assert.equal(s.tlh?.nativeMcpCutover, undefined);
  assert.ok(s.packages.includes(`${adapterNpm}@5.6.0`));
  assert.equal(readFileSync(real, "utf8"), JSON.stringify({ mcpServers: {} }, null, 2));
});

test("no adapter selection and a native mcp.json: no rewrite, backup, or summary; marker written", () => {
  const f = fixture({});
  const text = '{"mcpServers":{"a":{"command":"x"}}}';
  mkdirSync(f.agentDir, { recursive: true });
  writeFileSync(nativePath(f), text);
  const out = run(f);
  assert.equal(readFileSync(nativePath(f), "utf8"), text);
  assert.equal(backups(f, "mcp.json").length, 0);
  assert.doesNotMatch(out, /Converted MCP config/);
  assert.equal(readJson(f.settings).tlh.nativeMcpCutover.completed, true);
});

test("mcp-adapter.json is byte-unchanged after a cutover", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  const adapterJson = join(f.agentDir, "mcp-adapter.json");
  writeJson(adapterJson, { mcpServers: { x: { command: "x" } }, settings: { toolPrefix: "none" } });
  const before = readFileSync(adapterJson);
  run(f);
  assert.deepEqual(readFileSync(adapterJson), before);
});

test("PI_MCP_CONFIG_MODE=exclusive skips conversion with a warning but removes and marks", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  writeJson(sharedPath(f), sharedServers);
  const result = spawnSync(
    process.execPath,
    [mergeScript, f.defaults, "--settings", f.settings, "--default-extensions", f.extensions],
    {
      cwd: repoRoot,
      env: { ...process.env, HOME: f.homeDir, PI_MCP_CONFIG_MODE: "exclusive" },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /exclusive-config-mode/);
  assert.equal(existsSync(nativePath(f)), false);
  const s = readJson(f.settings);
  assert.equal(s.tlh.nativeMcpCutover.completed, true);
  assert.equal(
    s.packages.some((p) => String(p).includes("mcp-adapter")),
    false,
  );
});

test("old git spelling pinned below v5 is detected as pre-v5", () => {
  const f = fixture({
    packages: [harnessPackage, "git:github.com/diegopetrucci/pi-mcp-adapter@tlh-v2.10.0-1"],
  });
  writeJson(nativePath(f), sharedServers);
  run(f);
  const s = readJson(f.settings);
  assert.equal(s.tlh.nativeMcpCutover.adapterFormat, "pre-v5");
  assert.equal(
    s.packages.some((p) => String(p).includes("mcp-adapter")),
    false,
  );
});

test("look-alike packages are not removed", () => {
  const f = fixture({
    packages: [harnessPackage, "npm:pi-mcp-adapter-extras", "npm:@foo/pi-mcp-adapter"],
  });
  run(f);
  const s = readJson(f.settings);
  assert.ok(s.packages.includes("npm:pi-mcp-adapter-extras"));
  assert.ok(s.packages.includes("npm:@foo/pi-mcp-adapter"));
});

// ---------------------------------------------------------------- retry safety

const pendingPath = (f) => join(f.agentDir, ".tlh-native-mcp-cutover.pending.json");
const sha = (text) => createHash("sha256").update(text).digest("hex");

test("pending file is removed after a successful cutover", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  writeJson(sharedPath(f), sharedServers);
  run(f);
  assert.equal(existsSync(pendingPath(f)), false);
});

// Simulate "mcp.json written, settings commit never landed" by recording what the
// cutover would have recorded and leaving settings untouched.
function simulateWrittenButUncommitted(f, adapterFormat, source) {
  const before = existsSync(nativePath(f)) ? readFileSync(nativePath(f), "utf8") : undefined;
  const settingsBefore = readFileSync(f.settings, "utf8");
  run(f);
  const written = readFileSync(nativePath(f), "utf8");
  writeFileSync(f.settings, settingsBefore);
  writeJson(pendingPath(f), {
    adapterFormat,
    sourceSha256: before === undefined ? "absent" : sha(before),
    writtenSha256: sha(written),
    ...(source ? { backupPath: source } : {}),
  });
  return written;
}

test("pre-v5 retry after a failed commit does not double-escape", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@2.36.0`] });
  writeJson(nativePath(f), { mcpServers: { lit: { command: "x", env: { A: "!!lit" } } } });
  const written = simulateWrittenButUncommitted(f, "pre-v5", "/tmp/backup-x");
  const out = run(f);
  assert.equal(readFileSync(nativePath(f), "utf8"), written, "not converted again");
  assert.equal(readJson(nativePath(f)).mcpServers.lit.env.A, "$!lit");
  assert.match(out, /already converted by a previous run/);
  assert.match(out, /backup-x/);
  const s = readJson(f.settings);
  assert.deepEqual(s.tlh.nativeMcpCutover, { completed: true, adapterFormat: "pre-v5" });
  assert.equal(
    s.packages.some((p) => String(p).includes("mcp-adapter")),
    false,
  );
  assert.equal(existsSync(pendingPath(f)), false);
  assert.equal(backups(f, "mcp.json").length, 1, "no second mcp.json backup");
});

test("pending file where the write never landed converts normally", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  writeJson(sharedPath(f), sharedServers);
  writeJson(pendingPath(f), {
    adapterFormat: "v5",
    sourceSha256: "absent",
    writtenSha256: sha("something else"),
  });
  run(f);
  assert.ok(readJson(nativePath(f)).mcpServers.files);
  assert.equal(readJson(f.settings).tlh.nativeMcpCutover.completed, true);
  assert.equal(existsSync(pendingPath(f)), false);
});

test("mcp.json edited since the interrupted run is not converted; warns", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  writeJson(sharedPath(f), sharedServers);
  writeJson(nativePath(f), { mcpServers: { mine: { command: "m" } } });
  writeJson(pendingPath(f), {
    adapterFormat: "v5",
    sourceSha256: sha("old"),
    writtenSha256: sha("older"),
    backupPath: "/tmp/the-backup",
  });
  const before = readFileSync(nativePath(f), "utf8");
  const out = run(f);
  assert.equal(readFileSync(nativePath(f), "utf8"), before);
  assert.match(out, /differs from what an interrupted MCP cutover recorded/);
  assert.match(out, /the-backup/);
  assert.equal(readJson(f.settings).tlh.nativeMcpCutover.completed, true);
  assert.equal(existsSync(pendingPath(f)), false);
});

test("malformed pending file: no conversion, warning, still completes", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  writeJson(sharedPath(f), sharedServers);
  writeFileSync(pendingPath(f), "{not json");
  const out = run(f);
  assert.equal(existsSync(nativePath(f)), false);
  assert.match(out, /pending-state|cutover\.pending\.json is unreadable/);
  assert.equal(readJson(f.settings).tlh.nativeMcpCutover.completed, true);
  assert.equal(existsSync(pendingPath(f)), false);
});

test("marker present removes a stale pending file", () => {
  const f = fixture({ tlh: { nativeMcpCutover: { completed: true, adapterFormat: "v5" } } });
  writeFileSync(pendingPath(f), "{}");
  run(f);
  assert.equal(existsSync(pendingPath(f)), false);
});

test("dry-run never creates or deletes the pending file", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@5.6.0`] });
  writeJson(sharedPath(f), sharedServers);
  run(f, { dryRun: true });
  assert.equal(existsSync(pendingPath(f)), false);
  writeFileSync(pendingPath(f), "{bad");
  run(f, { dryRun: true });
  assert.equal(readFileSync(pendingPath(f), "utf8"), "{bad");
});

test("in-process conflict retry reuses the applied conversion", () => {
  const f = fixture({ packages: [harnessPackage, `${adapterNpm}@2.36.0`] });
  writeJson(nativePath(f), { mcpServers: { lit: { command: "x", env: { A: "!!lit" } } } });
  // Preload hook: make the first settings commit see a concurrent change.
  const hook = join(f.agentDir, "conflict-hook.mjs");
  writeFileSync(
    hook,
    `import fs from "node:fs";
const target = ${JSON.stringify(f.settings)};
import { syncBuiltinESMExports } from "node:module";
let fired = false;
const orig = fs.writeFileSync;
fs.writeFileSync = (path, ...rest) => {
  const out = orig(path, ...rest);
  if (!fired && String(path).endsWith("/mcp.json")) {
    fired = true;
    const j = JSON.parse(fs.readFileSync(target, "utf8"));
    j.theme = "concurrent";
    orig(target, JSON.stringify(j, null, 2));
  }
  return out;
};
syncBuiltinESMExports();
`,
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      hook,
      mergeScript,
      f.defaults,
      "--settings",
      f.settings,
      "--default-extensions",
      f.extensions,
    ],
    { cwd: repoRoot, env: { ...process.env, HOME: f.homeDir }, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(nativePath(f)).mcpServers.lit.env.A, "$!lit");
  assert.equal(backups(f, "mcp.json").length, 1);
  assert.equal(readJson(f.settings).tlh.nativeMcpCutover.completed, true);
  assert.equal(readJson(f.settings).theme, "concurrent");
  assert.equal(existsSync(pendingPath(f)), false);
});
