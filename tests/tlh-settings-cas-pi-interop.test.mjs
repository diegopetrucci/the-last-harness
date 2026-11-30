import assert from "node:assert/strict";
import { fork } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  SettingsConflictError,
  SettingsLockTimeoutError,
  commitSettings,
  snapshotSettings,
} from "../scripts/lib/tlh-settings-cas.mjs";

const childScript = fileURLToPath(new URL("./support/settings-cas-child.mjs", import.meta.url));

function fixture(t, initial) {
  const root = mkdtempSync(join(tmpdir(), "tlh-settings-cas-interop-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const barrierDir = join(root, "barrier");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(barrierDir);
  const settingsPath = join(agentDir, "settings.json");
  writeFileSync(settingsPath, JSON.stringify(initial, null, 2));
  return { agentDir, barrierDir, settingsPath, lockPath: `${settingsPath}.lock` };
}

const WAIT_MS = 15_000;

// Spawns a child; `next(type)` awaits the next IPC message of that type (bounded, fails if the child exits first).
function spawnChild(t, role, { agentDir, barrierDir }) {
  const child = fork(childScript, [role, agentDir, barrierDir], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  t.after(() => child.kill());
  const messages = [];
  const waiters = [];
  let hasExited = false;
  child.on("message", (message) => {
    messages.push(message);
    for (const waiter of waiters.slice()) waiter();
  });
  child.on("exit", () => {
    hasExited = true;
    for (const waiter of waiters.slice()) waiter();
  });
  return {
    get hasExited() {
      return hasExited;
    },
    next(type) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error(`timed out waiting for ${type}`)), WAIT_MS);
        const finish = (error, value) => {
          clearTimeout(timer);
          waiters.splice(waiters.indexOf(check), 1);
          if (error) reject(error);
          else resolve(value);
        };
        const check = () => {
          const index = messages.findIndex((message) => message.type === type);
          const childError = type === "error" ? -1 : messages.findIndex((m) => m.type === "error");
          if (index !== -1) finish(undefined, messages.splice(index, 1)[0]);
          else if (childError !== -1) {
            const { name, message } = messages[childError];
            finish(new Error(`child failed while waiting for ${type}: ${name}: ${message}`));
          } else if (hasExited) finish(new Error(`child exited before sending ${type}`));
        };
        waiters.push(check);
        check();
      });
    },
  };
}

// Poll for a barrier file with a deadline; fail if a watched child exits first.
async function waitForFile(path, ...children) {
  const deadline = Date.now() + WAIT_MS;
  while (!existsSync(path)) {
    if (children.some((child) => child.hasExited)) {
      throw new Error(`child exited before barrier ${path} appeared`);
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for barrier ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

test("Pi save between TLH snapshot and commit makes the TLH commit conflict", async (t) => {
  const fx = fixture(t, { base: 1 });
  const snapshot = snapshotSettings(fx.settingsPath);
  writeFileSync(join(fx.barrierDir, "pi-proceed"), "");
  const pi = spawnChild(t, "pi-save", fx);
  const done = await pi.next("done");
  assert.deepEqual(done.errors, []);
  assert.throws(
    () =>
      commitSettings(fx.settingsPath, snapshot, JSON.stringify({ base: 1, tlh: true }), {
        backup: true,
      }),
    SettingsConflictError,
  );
  assert.deepEqual(readJson(fx.settingsPath), { base: 1, theme: "pi-theme" });
  assert.deepEqual(readdirSync(fx.agentDir), ["settings.json"]);
});

test("a Pi save waiting on a TLH commit preserves the TLH field and records no error", async (t) => {
  const fx = fixture(t, { base: 1 });
  const pi = spawnChild(t, "pi-save", fx);
  await waitForFile(join(fx.barrierDir, "pi-ready"), pi);
  const tlh = spawnChild(t, "tlh-hold-commit", fx);
  await waitForFile(join(fx.barrierDir, "inside"), tlh);
  assert.ok(lstatSync(fx.lockPath).isDirectory());
  writeFileSync(join(fx.barrierDir, "pi-proceed"), "");
  // TLH is released only after Pi actually hit EEXIST on the held lock.
  await waitForFile(join(fx.barrierDir, "pi-contended"), pi, tlh);
  writeFileSync(join(fx.barrierDir, "go"), "");
  const tlhDone = await tlh.next("done");
  const piDone = await pi.next("done");
  assert.deepEqual(piDone.errors, []);
  assert.ok(tlhDone.backupPath);
  assert.deepEqual(readJson(fx.settingsPath), { base: 1, tlhField: "tlh", theme: "pi-theme" });
  assert.equal(existsSync(fx.lockPath), false);
});

test("a TLH-held snapshot lock makes a concurrent Pi save wait and succeed", async (t) => {
  const fx = fixture(t, { base: 1 });
  const pi = spawnChild(t, "pi-save", fx);
  await waitForFile(join(fx.barrierDir, "pi-ready"), pi);
  const tlh = spawnChild(t, "tlh-hold-snapshot", fx);
  await waitForFile(join(fx.barrierDir, "inside"), tlh);
  assert.ok(lstatSync(fx.lockPath).isDirectory());
  writeFileSync(join(fx.barrierDir, "pi-proceed"), "");
  // TLH is released only after Pi actually hit EEXIST on the held lock.
  await waitForFile(join(fx.barrierDir, "pi-contended"), pi, tlh);
  writeFileSync(join(fx.barrierDir, "go"), "");
  await tlh.next("done");
  const piDone = await pi.next("done");
  assert.deepEqual(piDone.errors, []);
  assert.deepEqual(readJson(fx.settingsPath), { base: 1, theme: "pi-theme" });
  assert.equal(existsSync(fx.lockPath), false);
});

test("TLH leaves a backdated foreign lock alone and Pi itself recovers it", async (t) => {
  const fx = fixture(t, { base: 1 });
  mkdirSync(fx.lockPath);
  const old = new Date(Date.now() - 60_000);
  utimesSync(fx.lockPath, old, old);
  const identity = lstatSync(fx.lockPath).ino;
  assert.throws(() => snapshotSettings(fx.settingsPath), SettingsLockTimeoutError);
  assert.equal(lstatSync(fx.lockPath).ino, identity);

  writeFileSync(join(fx.barrierDir, "pi-proceed"), "");
  const pi = spawnChild(t, "pi-save", fx);
  const piDone = await pi.next("done");
  assert.deepEqual(piDone.errors, []);
  assert.deepEqual(readJson(fx.settingsPath), { base: 1, theme: "pi-theme" });
  assert.equal(existsSync(fx.lockPath), false);
});
