import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { acquireProfileOperation } from "../scripts/lib/tlh-install-paths.mjs";
import {
  cleanupStaleRuntimeDirs,
  RUNTIME_INSTALL_LOCK_NAME,
  RUNTIME_STAGING_DIR_PREFIX,
} from "../scripts/lib/tlh-install-runtime.mjs";
import {
  repoRoot,
  runInstaller,
  safeInstallerPath,
  scrubInstallerEnv,
  writeFakeCommand,
  writeFakeNpmCiInstaller,
  writeFakePi,
  writeFakeTk,
  writeLoggingPi,
} from "./install-stage1-core-test-helpers.mjs";
import { createSandbox, runningInGroup, selfEnding } from "./support/sandbox.mjs";

const options = {
  skip: process.platform === "win32" && "POSIX process groups",
  timeout: 120_000,
};
const BUSY = /Another TLH install, update or uninstall may be running/;

async function waitFor(t, condition, what) {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await sleep(20, undefined, { signal: t.signal });
  }
}

function createProfile(t, origin = "created") {
  const sandbox = createSandbox(t);
  const root = sandbox.makeDir();
  const profile = join(root, "profile");
  const agentDir = join(profile, "agent");
  const runtime = join(profile, "runtime");
  const bin = join(root, "bin");
  mkdirSync(join(agentDir, "tlh"), { recursive: true });
  writeFileSync(
    join(agentDir, "tlh", "install-state.json"),
    JSON.stringify({ schemaVersion: 1, piInstalledByTlh: true }, null, 2),
  );
  mkdirSync(join(runtime, "lib", "node_modules", "@earendil-works", "pi-coding-agent"), {
    recursive: true,
  });
  writeFakePi(join(runtime, "bin"), "exit 0");
  writeFakeCommand(bin, "npm", "exit 0");
  writeFileSync(
    join(runtime, ".tlh-runtime-owned"),
    JSON.stringify({
      schemaVersion: 1,
      packageName: "@earendil-works/pi-coding-agent",
      runtimeAbsPath: runtime,
      origin,
    }),
  );
  const lock = join(profile, ".tlh-profile-operation.lock");
  return {
    agentDir,
    lock,
    profile,
    root,
    runtime,
    sandbox,
    runtimeLock: join(runtime, RUNTIME_INSTALL_LOCK_NAME),
    env: scrubInstallerEnv({ HOME: root, PATH: `${bin}:${process.env.PATH}` }),
    owners: () => (existsSync(lock) ? readdirSync(lock) : []),
  };
}

function uninstall(fixture, ...args) {
  const result = spawnSync(
    "bash",
    [
      join(repoRoot, "uninstall.sh"),
      "--agent-dir",
      fixture.agentDir,
      "--bin-dir",
      join(fixture.root, "wrapper-bin"),
      ...args,
    ],
    { env: fixture.env, encoding: "utf8" },
  );
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

// Takes the installer's real locks in a process group of its own, like a job of
// an interactive shell, and dies without releasing them.
async function interruptInstaller(
  fixture,
  { writes = false, runtimeLock = false, orphan = false },
) {
  const script = `
    import { spawn } from "node:child_process";
    import { acquireProfileOperation } from "./scripts/lib/tlh-install-paths.mjs";
    import { acquireInstallLock } from "./scripts/lib/tlh-install-runtime.mjs";
    const operation = acquireProfileOperation(${JSON.stringify(fixture.agentDir)});
    if (${runtimeLock}) acquireInstallLock(${JSON.stringify(fixture.runtimeLock)}, () => {});
    if (${writes}) operation.beginProfileWrites();
    if (${orphan}) spawn("sleep", ["60"], { stdio: "ignore" });
    process.kill(process.pid, "SIGKILL");
  `;
  const installer = fixture.sandbox.spawnGroup(
    process.execPath,
    ["--input-type=module", "-e", script],
    { cwd: repoRoot, stdio: "ignore" },
  );
  const [, signal] = await once(installer, "exit");
  assert.equal(signal, "SIGKILL");
  assert.match(fixture.owners().join(), writes ? /^writer-/ : /^staging-/);
  return installer.pid;
}

test("after Ctrl+C during an update, the next update runs", options, async (t) => {
  const fixture = createProfile(t);
  const started = join(fixture.agentDir, "started");
  // No command of its own for the marker: bash ignores Ctrl+C if it arrives while one is ending.
  writeFakePi(
    join(fixture.runtime, "bin"),
    `[[ -e "$PI_CODING_AGENT_DIR/started" ]] || { : >"$PI_CODING_AGENT_DIR/started"; exec sleep 60; }`,
  );
  const command = [
    join(repoRoot, "scripts/tlh-update.mjs"),
    "--extensions",
    "--agent-dir",
    fixture.agentDir,
  ];
  const update = fixture.sandbox.spawnGroup(process.execPath, command, {
    env: fixture.env,
    stdio: "ignore",
  });
  await waitFor(t, () => existsSync(started), "the update to start Pi");
  process.kill(-update.pid, "SIGINT");
  const [, signal] = await once(update, "exit");
  assert.equal(signal, "SIGINT");
  assert.match(fixture.owners().join(), /^writer-/, "the interrupted update cannot clean up");

  let next;
  await waitFor(
    t,
    () => {
      next = spawnSync(process.execPath, command, { env: fixture.env, encoding: "utf8" });
      return next.status === 0 || !BUSY.test(next.stderr);
    },
    "the interrupted processes to end",
  );
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(fixture.owners(), []);
});

// Like npm after Ctrl+C, this goes on for a while and puts folders back that the next install removes.
// It never makes more than these folders, and it rests between its writes.
const FOLDERS = 1_000;
const LINGERING_NPM = `
  const { mkdirSync } = require("node:fs");
  process.on("SIGINT", () => {});
  ${selfEnding(60_000)}
  const modules = process.cwd() + "/node_modules/";
  let next = 0;
  const putBack = (count) => {
    for (let i = 0; i < count; i++) {
      try {
        mkdirSync(modules + (next++ % ${FOLDERS}), { recursive: true });
      } catch (error) {
        if (error.code !== "ENOENT") throw error; // The parent was removed meanwhile.
      }
    }
  };
  putBack(${FOLDERS});
  setInterval(putBack, 10, 10);
`;

// Only macOS shows the error that this is about: on Linux, Node looks into a folder again before it
// removes it. The test after this one checks the same on every system.
test("an install runs while npm of an interrupted one still tidies up", options, async (t) => {
  const sandbox = createSandbox(t);
  const root = sandbox.makeDir();
  const [bin, packageDir, runtime, template] = ["bin", "package", "runtime", "template"].map(
    (name) => join(root, name),
  );
  mkdirSync(packageDir);
  writeFakeTk(bin);
  writeFakeCommand(bin, "git", "exit 0");
  writeLoggingPi(template, join(root, "pi.log"));
  const lingeringNpm = join(root, "npm.cjs");
  writeFileSync(lingeringNpm, LINGERING_NPM);
  writeFakeCommand(bin, "npm", `[[ "$1" != ci ]] || exec "${process.execPath}" "${lingeringNpm}"`);
  const env = scrubInstallerEnv({
    HOME: root,
    PATH: safeInstallerPath(bin),
    TLH_PACKAGE_SOURCE: packageDir,
    TLH_SKIP_GNOSIS_INSTALL: "1",
  });
  const agentDir = join(root, "agent");
  const args = ["--agent-dir", agentDir, "--bin-dir", join(root, "wrapper-bin")];
  args.push("--no-settings", "--no-wrapper");
  const staging = () =>
    existsSync(runtime)
      ? readdirSync(runtime).filter((name) => name.startsWith(RUNTIME_STAGING_DIR_PREFIX))
      : [];

  const interrupted = sandbox.spawnGroup(
    process.execPath,
    [join(repoRoot, "scripts/tlh-install.mjs"), ...args],
    { env, stdio: "ignore" },
  );
  const lastFolder = join("node_modules", String(FOLDERS - 1));
  await waitFor(
    t,
    () => staging().some((name) => existsSync(join(runtime, name, lastFolder))),
    "npm to install the runtime",
  );
  process.kill(-interrupted.pid, "SIGINT");
  const [, signal] = await once(interrupted, "exit");
  assert.equal(signal, "SIGINT");

  writeFakeNpmCiInstaller(bin, {
    npmLog: join(root, "npm.log"),
    templatePiPath: join(template, "pi"),
  });
  const next = runInstaller(args, env);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(runningInGroup(interrupted.pid).length, 1, "npm must still have been writing");
  assert.equal(staging().length, 1);

  await sandbox.stop(interrupted.pid);
  assert.equal(runInstaller(args, env).status, 0);
  assert.deepEqual(staging(), []);
});

test("cleanup leaves a folder to the process that still writes to it", (t) => {
  const runtime = createSandbox(t).makeDir();
  const [busy, idle] = ["1", "2"].map((id) => join(runtime, RUNTIME_STAGING_DIR_PREFIX + id));
  mkdirSync(busy);
  mkdirSync(idle);
  let code = "ENOTEMPTY";
  const { rmSync: remove } = fs;
  fs.rmSync = (path, how) => {
    if (path === busy) throw Object.assign(new Error(code), { code });
    remove(path, how);
  };
  syncBuiltinESMExports();
  try {
    cleanupStaleRuntimeDirs(runtime);
    assert.deepEqual(readdirSync(runtime), [basename(busy)]);
    code = "EACCES";
    assert.throws(() => cleanupStaleRuntimeDirs(runtime), { code });
  } finally {
    fs.rmSync = remove;
    syncBuiltinESMExports();
  }
});

for (const origin of ["created", "migrated"]) {
  for (const writes of [false, true]) {
    const phase = writes ? "writing the profile" : "installing the runtime";
    test(`uninstall works after an interruption while ${phase} (${origin})`, options, async (t) => {
      const fixture = createProfile(t, origin);
      await interruptInstaller(fixture, { writes, runtimeLock: !writes });
      const before = readdirSync(fixture.profile, { recursive: true }).sort();

      const preview = uninstall(fixture, "--dry-run");
      assert.equal(preview.status, 0, preview.output);
      assert.match(preview.output, origin === "created" ? /private runtime/ : /migrated TLH pi/);
      assert.doesNotMatch(preview.output, /skip pi\/runtime removal/);
      assert.deepEqual(readdirSync(fixture.profile, { recursive: true }).sort(), before);

      const removal = uninstall(fixture);
      assert.equal(removal.status, 0, removal.output);
      assert.equal(existsSync(fixture.agentDir), false);
      assert.equal(existsSync(fixture.runtimeLock), false);
      assert.deepEqual(fixture.owners(), []);
      assert.equal(existsSync(fixture.profile), origin === "migrated");
    });
  }
}

test("a child that outlives its installer keeps the profile locked", options, async (t) => {
  const fixture = createProfile(t);
  const group = await interruptInstaller(fixture, { writes: true, orphan: true });
  const owners = fixture.owners();
  assert.throws(() => acquireProfileOperation(fixture.agentDir), BUSY);
  for (const args of [[], ["--dry-run"]]) {
    const refused = uninstall(fixture, ...args);
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.output, BUSY);
  }
  assert.deepEqual(fixture.owners(), owners);
  assert.ok(existsSync(join(fixture.agentDir, "tlh", "install-state.json")));

  await fixture.sandbox.stop(group);
  acquireProfileOperation(fixture.agentDir).release();
  assert.deepEqual(fixture.owners(), []);
});

test("a child left over from the runtime download only blocks an uninstall", options, async (t) => {
  const fixture = createProfile(t);
  await interruptInstaller(fixture, { orphan: true });
  const refused = uninstall(fixture);
  assert.equal(refused.status, 1, refused.output);
  assert.match(refused.output, BUSY);
  acquireProfileOperation(fixture.agentDir).release();
  assert.deepEqual(fixture.owners(), []);
});

test("processes missing from the process list still keep the lock", options, async (t) => {
  const fixture = createProfile(t);
  await interruptInstaller(fixture, { writes: true, orphan: true });
  const owners = fixture.owners();
  const emptyList = `
    import fs from "node:fs";
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const { readdirSync } = fs;
    fs.readdirSync = (path, ...rest) => (path === "/proc" ? [] : readdirSync(path, ...rest));
    childProcess.spawnSync = () => ({ status: 0, stdout: "" });
    syncBuiltinESMExports();
  `;
  const update = spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(emptyList)}`,
      join(repoRoot, "scripts/tlh-update.mjs"),
      "--extensions",
      "--agent-dir",
      fixture.agentDir,
    ],
    { env: fixture.env, encoding: "utf8" },
  );
  assert.equal(update.status, 1, update.stdout);
  assert.match(update.stderr, BUSY);

  writeFakeCommand(join(fixture.root, "bin"), "awk", "exit 0");
  const refused = uninstall(fixture);
  assert.equal(refused.status, 1, refused.output);
  assert.match(refused.output, BUSY);
  assert.deepEqual(fixture.owners(), owners);
});

test("only a proven end of the whole operation frees its lock", options, (t) => {
  const fixture = createProfile(t);
  const operation = acquireProfileOperation(fixture.agentDir);
  const [name] = fixture.owners();
  operation.release();
  const [phase, host, , group, ...id] = name.split("-");
  assert.equal(phase, "staging");
  const gone = spawnSync("true").pid;
  const owner = (...parts) => [...parts, ...id].join("-");
  const locks = {
    "a live installer": [owner("staging", host, process.pid, group)],
    "a live process group": [owner("writer", host, gone, group)],
    "an unknown process group": [owner("writer", host, gone, 0)],
    "another computer": [owner("writer", `${host}00`, gone, gone)],
    "an uninstaller": [`uninstall-${gone}-1`],
    "two owners": [owner("writer", host, gone, gone), owner("staging", host, gone, gone)],
    "no owner": [],
  };
  for (const [what, names] of Object.entries(locks)) {
    mkdirSync(fixture.lock);
    for (const entry of names) mkdirSync(join(fixture.lock, entry));
    assert.throws(() => acquireProfileOperation(fixture.agentDir), BUSY, what);
    assert.equal(uninstall(fixture).status, 1, what);
    assert.deepEqual(fixture.owners(), names.toSorted(), what);
    rmSync(fixture.lock, { recursive: true });
  }
  mkdirSync(join(fixture.lock, owner("writer", host, gone, gone)), { recursive: true });
  acquireProfileOperation(fixture.agentDir).release();
  assert.deepEqual(fixture.owners(), []);
});

test("an uninstall that cannot record itself leaves no lock behind", options, (t) => {
  const fixture = createProfile(t);
  writeFakeCommand(
    join(fixture.root, "bin"),
    "mkdir",
    `[[ "$*" != */uninstall-* ]] || exit 1\nexec /bin/mkdir "$@"`,
  );
  const failed = uninstall(fixture);
  assert.equal(failed.status, 1, failed.output);
  assert.match(failed.output, /Could not record ownership/);
  assert.equal(existsSync(fixture.lock), false);
  assert.ok(existsSync(fixture.agentDir));
});

test("exited processes that nobody collected don't keep the lock", options, async (t) => {
  // `sleep` replaces the shell and never collects the shell's child, like the
  // first process of a container without an init.
  const script = "set -m; sleep 0.2 & echo $!; exec sleep 60";
  const parent = createSandbox(t).spawnGroup("bash", ["-c", script], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const uncollected = Number(String((await once(parent.stdout, "data"))[0]));
  const state = () =>
    spawnSync("ps", ["-o", "stat=", "-p", String(uncollected)], { encoding: "utf8" }).stdout;
  await waitFor(t, () => state().startsWith("Z"), "the child to exit");
  assert.ok(process.kill(uncollected, 0), "a signal still reaches it");

  for (const phase of ["staging", "writer"]) {
    const fixture = createProfile(t);
    const operation = acquireProfileOperation(fixture.agentDir);
    const [, host, , , ...id] = fixture.owners()[0].split("-");
    operation.release();
    const owner = join(fixture.lock, [phase, host, uncollected, uncollected, ...id].join("-"));
    mkdirSync(owner, { recursive: true });
    acquireProfileOperation(fixture.agentDir).release();
    mkdirSync(owner, { recursive: true });
    const removal = uninstall(fixture);
    assert.equal(removal.status, 0, removal.output);
    assert.equal(existsSync(fixture.profile), false);
  }
});
