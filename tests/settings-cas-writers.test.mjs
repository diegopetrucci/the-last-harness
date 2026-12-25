import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { makeInjectedScripts } from "./support/settings-cas-inject.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const defaultsFile = join(repoRoot, "config", "settings.defaults.json");
const extensionsFile = join(repoRoot, "config", "default-extensions.json");

function fixture(t, settings = { userValue: "keep" }) {
  const root = mkdtempSync(join(tmpdir(), "tlh-cas-writers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const settingsPath = join(agentDir, "settings.json");
  if (settings !== undefined) writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  return { root, agentDir, settingsPath, injected: makeInjectedScripts(root) };
}

function run(fx, script, args, mode) {
  const env = { ...process.env, HOME: fx.root };
  delete env.CAS_INJECT_MODE;
  if (mode) {
    env.CAS_INJECT_MODE = mode;
    env.CAS_INJECT_STATE = join(fx.root, "inject-count");
  }
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env, cwd: repoRoot });
}

const mergeArgs = (fx, ...extra) => [
  defaultsFile,
  "--settings",
  fx.settingsPath,
  "--default-extensions",
  extensionsFile,
  ...extra,
];
const defaultsArgs = (fx, ...cmd) => [
  ...cmd,
  "--settings",
  fx.settingsPath,
  "--default-extensions",
  extensionsFile,
];
const backups = (fx) => readdirSync(fx.agentDir).filter((n) => n.includes(".backup-"));
const lockDir = (fx) => `${fx.settingsPath}.lock`;

test("merge-settings retries after a concurrent Pi save and keeps both changes", (t) => {
  const fx = fixture(t);
  const result = run(fx, fx.injected.mergeScript, mergeArgs(fx), "once");
  assert.equal(result.status, 0, result.stderr);
  const final = JSON.parse(readFileSync(fx.settingsPath, "utf8"));
  assert.equal(final.theme, "pi-theme");
  assert.equal(final.userValue, "keep");
  assert.ok(Array.isArray(final.packages) && final.packages.length > 0);
  assert.equal((result.stdout.match(/^Settings updated\./gm) ?? []).length, 1);
  assert.equal((result.stdout.match(/^Pi settings: /gm) ?? []).length, 1);
  assert.equal(backups(fx).length, 1);
  assert.equal(existsSync(lockDir(fx)), false);
});

test("merge-settings fails with an actionable message on persistent conflict", (t) => {
  const fx = fixture(t);
  const result = run(fx, fx.injected.mergeScript, mergeArgs(fx), "always");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /settings changed concurrently/);
  assert.match(result.stderr, /Close running tlh sessions or retry/);
  assert.equal(readFileSync(fx.settingsPath, "utf8").includes("packages"), false);
  assert.equal(backups(fx).length, 0);
  assert.equal(readFileSync(join(fx.root, "inject-count"), "utf8"), "3");
  assert.doesNotMatch(result.stdout, /Will |Settings updated/);
});

test("merge-settings does not retry malformed settings", (t) => {
  const fx = fixture(t);
  writeFileSync(fx.settingsPath, "{ nope");
  const result = run(fx, fx.injected.mergeScript, mergeArgs(fx), "always");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid JSON/);
  assert.equal(existsSync(join(fx.root, "inject-count")), true);
  assert.equal(readFileSync(join(fx.root, "inject-count"), "utf8"), "1");
});

test("merge-settings dry-run creates no lock, backup, or parent", (t) => {
  const fx = fixture(t);
  const dry = run(fx, fx.injected.mergeScript, mergeArgs(fx, "--dry-run"), "always");
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(existsSync(join(fx.root, "inject-count")), false, "no snapshot taken");
  assert.equal(existsSync(lockDir(fx)), false);
  assert.equal(backups(fx).length, 0);

  const missing = { ...fx, settingsPath: join(fx.root, "absent-dir", "settings.json") };
  const dry2 = run(fx, fx.injected.mergeScript, mergeArgs(missing, "--dry-run"));
  assert.equal(dry2.status, 0, dry2.stderr);
  assert.equal(existsSync(join(fx.root, "absent-dir")), false);
});

test("tlh defaults disable/enable retry on a concurrent save and fail on persistent conflict", (t) => {
  const fx = fixture(t);
  const id = "fast";
  const once = run(fx, fx.injected.defaultsScript, defaultsArgs(fx, "disable", id), "once");
  assert.equal(once.status, 0, once.stderr);
  const final = JSON.parse(readFileSync(fx.settingsPath, "utf8"));
  assert.equal(final.theme, "pi-theme");
  assert.equal(final.userValue, "keep");
  assert.deepEqual(final.tlh.disabledDefaultExtensions, [id]);
  assert.equal((once.stdout.match(/is disabled for the tlh profile/g) ?? []).length, 1);

  const before = readFileSync(fx.settingsPath, "utf8");
  const backupsBefore = backups(fx).length;
  rmSync(join(fx.root, "inject-count"));
  const persistent = run(fx, fx.injected.defaultsScript, defaultsArgs(fx, "enable", id), "always");
  assert.notEqual(persistent.status, 0);
  assert.match(persistent.stderr, /settings changed concurrently/);
  assert.match(persistent.stderr, /Close running tlh sessions or retry/);
  assert.doesNotMatch(persistent.stdout, /is enabled/);
  assert.equal(backups(fx).length, backupsBefore);
  assert.equal(JSON.parse(readFileSync(fx.settingsPath, "utf8")).piSave, 3);
  assert.notEqual(readFileSync(fx.settingsPath, "utf8"), before);
  assert.deepEqual(
    JSON.parse(readFileSync(fx.settingsPath, "utf8")).tlh.disabledDefaultExtensions,
    [id],
  );
  assert.equal(existsSync(lockDir(fx)), false);
});

test("tlh defaults list does not take the settings lock", (t) => {
  const fx = fixture(t);
  const result = run(fx, fx.injected.defaultsScript, defaultsArgs(fx, "list"), "always");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(fx.root, "inject-count")), false);
  assert.equal(existsSync(lockDir(fx)), false);
});

test(
  "tlh tickets stops after repeated conflicts without rerunning tk or backing up stale bytes",
  { skip: process.platform === "win32" },
  (t) => {
    const fx = fixture(t);
    const tk = join(fx.root, "tk");
    writeFileSync(tk, '#!/bin/sh\necho help >> "$HOME/calls"\necho "Usage: tk ticket"\n', {
      mode: 0o755,
    });
    const result = run(
      fx,
      fx.injected.ticketsScript,
      ["enable", "--agent-dir", fx.agentDir, "--install-path", tk, "--settings", fx.settingsPath],
      "always",
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /settings changed.*retry/i);
    assert.doesNotMatch(result.stdout, /enabled/i);
    assert.equal(readFileSync(join(fx.root, "calls"), "utf8"), "help\n");
    // One snapshot for command selection and three attempts to commit the result.
    assert.deepEqual(JSON.parse(readFileSync(fx.settingsPath, "utf8")), {
      userValue: "keep",
      piSave: 4,
    });
    assert.equal(backups(fx).length, 0);
    assert.equal(existsSync(lockDir(fx)), false);
  },
);

test("merge-settings recomputes the winning plan after a concurrent opt-out", (t) => {
  const fx = fixture(t);
  const result = run(fx, fx.injected.mergeScript, mergeArgs(fx), "optout");
  assert.equal(result.status, 0, result.stderr);
  const final = JSON.parse(readFileSync(fx.settingsPath, "utf8"));
  assert.deepEqual(final.tlh.disabledDefaultExtensions, ["fast"]);
  assert.equal(JSON.stringify(final.packages).includes("pi-fast"), false);
  assert.equal(final.userValue, "keep");
  // Winning plan output only: no stale "append fast" line, printed once.
  assert.equal(result.stdout.includes("pi-fast"), false);
  assert.equal((result.stdout.match(/^Will /gm) ?? []).length > 0, true);
  assert.equal((result.stdout.match(/^Settings updated\./gm) ?? []).length, 1);
  // The backup holds the concurrent (4-space) bytes the winning plan was computed from.
  const [backup] = backups(fx);
  const backupText = readFileSync(join(fx.agentDir, backup), "utf8");
  assert.ok(backupText.startsWith('{\n    "userValue"'), backupText);
  assert.deepEqual(JSON.parse(backupText).tlh.disabledDefaultExtensions, ["fast"]);
});

test("tlh defaults disable recomputes after a concurrent manual disable (winning plan + backup bytes)", (t) => {
  const fx = fixture(t, { packages: ["npm:@diegopetrucci/pi-fast@0.1.14"], userValue: "keep" });
  const result = run(fx, fx.injected.defaultsScript, defaultsArgs(fx, "disable", "fast"), "optout");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(fx.root, "inject-count"), "utf8"), "2");
  const final = JSON.parse(readFileSync(fx.settingsPath, "utf8"));
  assert.deepEqual(final.packages, []);
  assert.deepEqual(final.tlh.disabledDefaultExtensions, ["fast"]);
  assert.equal(final.userValue, "keep");
  assert.equal((result.stdout.match(/is disabled for the tlh profile/g) ?? []).length, 1);
  // The single backup is the concurrent (4-space, already opted-out) file the winning plan used.
  assert.equal(backups(fx).length, 1);
  const backupText = readFileSync(join(fx.agentDir, backups(fx)[0]), "utf8");
  assert.ok(backupText.startsWith('{\n    "packages": []'), backupText);
  assert.deepEqual(JSON.parse(backupText).tlh, { disabledDefaultExtensions: ["fast"] });
});

const SENTINEL = "sk-SECRET123-sentinel";

test("malformed settings never echo their content (merge-settings, tlh defaults)", (t) => {
  const fx = fixture(t);
  writeFileSync(fx.settingsPath, `${SENTINEL}\n`);
  const runs = [
    run(fx, fx.injected.mergeScript, mergeArgs(fx)),
    run(fx, fx.injected.mergeScript, mergeArgs(fx, "--dry-run")),
    run(fx, fx.injected.defaultsScript, defaultsArgs(fx, "list")),
    run(fx, fx.injected.defaultsScript, defaultsArgs(fx, "disable", "fast")),
  ];
  for (const result of runs) {
    assert.notEqual(result.status, 0);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(output.includes("SECRET123"), false, output);
    assert.match(output, /not valid JSON/);
  }
  // A position-style parser error still reports only a location.
  writeFileSync(fx.settingsPath, `{\n  "token": "${SENTINEL}",\n  oops\n}\n`);
  const located = run(fx, fx.injected.mergeScript, mergeArgs(fx));
  assert.equal(`${located.stdout}${located.stderr}`.includes("SECRET123"), false);
  assert.match(located.stderr, /not valid JSON \(line 3, column 3\)/);
});

test("fake location text inside malformed input is never echoed", (t) => {
  const fx = fixture(t);
  for (const body of [
    "not json (line 9 column 8765)\n",
    '{ "a": "(line 9 column 8765)", oops }\n',
    '{ "(line 9 column 8765)" }\n',
  ]) {
    writeFileSync(fx.settingsPath, body);
    const result = run(fx, fx.injected.mergeScript, mergeArgs(fx));
    assert.notEqual(result.status, 0);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(output.includes("8765"), false, output);
    assert.match(output, /not valid JSON/);
  }
});
