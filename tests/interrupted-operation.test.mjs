import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { acquireProfileOperation } from "../scripts/lib/tlh-install-paths.mjs";
import { RUNTIME_INSTALL_LOCK_NAME } from "../scripts/lib/tlh-install-runtime.mjs";
import {
  repoRoot,
  scrubInstallerEnv,
  writeFakeCommand,
  writeFakePi,
} from "./install-stage1-core-test-helpers.mjs";
import { makeTempDir } from "./install-stage1-test-helpers.mjs";

const skip = process.platform === "win32" && "POSIX process groups";
const BUSY = /Another TLH install, update or uninstall may be running/;

async function waitFor(condition, what) {
  for (let waited = 0; !condition(); waited += 20) {
    assert.ok(waited < 20_000, `timed out waiting for ${what}`);
    await sleep(20);
  }
}

function createProfile(t, origin = "created") {
  const root = realpathSync(makeTempDir());
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
  const installer = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot,
    detached: true,
    stdio: "ignore",
  });
  const [, signal] = await once(installer, "exit");
  assert.equal(signal, "SIGKILL");
  assert.match(fixture.owners().join(), writes ? /^writer-/ : /^staging-/);
  return installer.pid;
}

test("after Ctrl+C during an update, the next update runs", { skip }, async (t) => {
  const fixture = createProfile(t);
  const started = join(fixture.agentDir, "started");
  writeFakePi(
    join(fixture.runtime, "bin"),
    `[[ -e "$PI_CODING_AGENT_DIR/started" ]] || { touch "$PI_CODING_AGENT_DIR/started"; sleep 60; }`,
  );
  const command = [
    join(repoRoot, "scripts/tlh-update.mjs"),
    "--extensions",
    "--agent-dir",
    fixture.agentDir,
  ];
  const update = spawn(process.execPath, command, {
    detached: true,
    env: fixture.env,
    stdio: "ignore",
  });
  await waitFor(() => existsSync(started), "the update to start Pi");
  process.kill(-update.pid, "SIGINT");
  const [, signal] = await once(update, "exit");
  assert.equal(signal, "SIGINT");
  assert.match(fixture.owners().join(), /^writer-/, "the interrupted update cannot clean up");

  let next;
  await waitFor(() => {
    next = spawnSync(process.execPath, command, { env: fixture.env, encoding: "utf8" });
    return next.status === 0 || !BUSY.test(next.stderr);
  }, "the interrupted processes to end");
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(fixture.owners(), []);
});

for (const origin of ["created", "migrated"]) {
  for (const writes of [false, true]) {
    const phase = writes ? "writing the profile" : "installing the runtime";
    test(
      `uninstall works after an interruption while ${phase} (${origin})`,
      { skip },
      async (t) => {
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
      },
    );
  }
}

test("a child that outlives its installer keeps the profile locked", { skip }, async (t) => {
  const fixture = createProfile(t);
  const group = await interruptInstaller(fixture, { writes: true, orphan: true });
  t.after(() => {
    try {
      process.kill(-group, "SIGKILL");
    } catch {}
  });
  const owners = fixture.owners();
  assert.throws(() => acquireProfileOperation(fixture.agentDir), BUSY);
  for (const args of [[], ["--dry-run"]]) {
    const refused = uninstall(fixture, ...args);
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.output, BUSY);
  }
  assert.deepEqual(fixture.owners(), owners);
  assert.ok(existsSync(join(fixture.agentDir, "tlh", "install-state.json")));

  process.kill(-group, "SIGKILL");
  await waitFor(() => {
    try {
      acquireProfileOperation(fixture.agentDir).release();
      return true;
    } catch (error) {
      assert.match(error.message, BUSY);
      return false;
    }
  }, "the orphan to end");
  assert.deepEqual(fixture.owners(), []);
});

test(
  "a child left over from the runtime download only blocks an uninstall",
  { skip },
  async (t) => {
    const fixture = createProfile(t);
    const group = await interruptInstaller(fixture, { orphan: true });
    t.after(() => process.kill(-group, "SIGKILL"));
    const refused = uninstall(fixture);
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.output, BUSY);
    acquireProfileOperation(fixture.agentDir).release();
    assert.deepEqual(fixture.owners(), []);
  },
);

test("processes missing from the process list still keep the lock", { skip }, async (t) => {
  const fixture = createProfile(t);
  const group = await interruptInstaller(fixture, { writes: true, orphan: true });
  t.after(() => process.kill(-group, "SIGKILL"));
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

test("only a proven end of the whole operation frees its lock", { skip }, (t) => {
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

test("an uninstall that cannot record itself leaves no lock behind", { skip }, (t) => {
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

test("exited processes that nobody collected don't keep the lock", { skip }, async (t) => {
  // `sleep` replaces the shell and never collects the shell's child, like the
  // first process of a container without an init.
  const parent = spawn("bash", ["-c", "set -m; sleep 0.2 & echo $!; exec sleep 60"], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  t.after(() => parent.kill("SIGKILL"));
  const uncollected = Number(String((await once(parent.stdout, "data"))[0]));
  const state = () =>
    spawnSync("ps", ["-o", "stat=", "-p", String(uncollected)], { encoding: "utf8" }).stdout;
  await waitFor(() => state().startsWith("Z"), "the child to exit");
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
