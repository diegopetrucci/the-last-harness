// Child process for tlh-settings-cas interop tests.
// Usage: node settings-cas-child.mjs <role> <agentDir> [barrierDir]
// Roles: pi-save | tlh-hold-snapshot | tlh-hold-commit
// Barriers: the child writes <barrierDir>/inside once it holds the settings lock
// (blocked in its critical section) and proceeds when <barrierDir>/go exists.
import fs, { existsSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

function waitForFileSync(path, timeoutMs = 20_000) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    Atomics.wait(cell, 0, 0, 2);
  }
}

function waitForPathGoneSync(path, timeoutMs = 20_000) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + timeoutMs;
  while (existsSync(path) && Date.now() < deadline) Atomics.wait(cell, 0, 0, 2);
}

const [role, agentDir, barrierDir] = process.argv.slice(2);
const settingsPath = join(agentDir, "settings.json");
const realSettingsPath = join(realpathSync(agentDir), "settings.json");

if (role === "pi-save") {
  const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const manager = SettingsManager.create(agentDir, agentDir);
  // Signal (synchronously, via a file) from Pi's first actual contended lock attempt: proper-lockfile
  // calls graceful-fs mkdirSync on "<settings>.lock" and gets EEXIST while TLH holds the lock.
  const piRequire = createRequire(
    createRequire(import.meta.resolve("@earendil-works/pi-coding-agent")).resolve(
      "proper-lockfile",
    ),
  );
  const gracefulFs = piRequire("graceful-fs");
  const realMkdirSync = gracefulFs.mkdirSync;
  let sawContention = false;
  gracefulFs.mkdirSync = (path, ...rest) => {
    try {
      return realMkdirSync(path, ...rest);
    } catch (error) {
      if (
        error?.code === "EEXIST" &&
        String(path).endsWith("settings.json.lock") &&
        !sawContention
      ) {
        sawContention = true;
        writeFileSync(join(barrierDir, "pi-contended"), "");
        // Block (bounded) until TLH has released, so the outcome does not depend on how long the
        // parent takes to be scheduled versus Pi's ~180ms retry budget. Rethrow so Pi's own retry
        // loop re-attempts the lock and succeeds.
        waitForPathGoneSync(String(path));
      }
      throw error;
    }
  };
  // Phase 1: loaded; wait (file barrier) until the parent has TLH holding the lock.
  writeFileSync(join(barrierDir, "pi-ready"), "");
  waitForFileSync(join(barrierDir, "pi-proceed"));
  // IPC sends are flushed asynchronously and Pi's lock wait blocks this process, so signal
  // "about to save" through a synchronous file write instead.
  writeFileSync(join(barrierDir, "pi-starting"), "");
  manager.setTheme("pi-theme");
  await manager.flush();
  process.send({
    type: "done",
    errors: manager.drainErrors().map((entry) => String(entry.error?.message ?? entry.error)),
  });
  process.exit(0);
}

let hold = false;
const realOpenSync = fs.openSync;
fs.openSync = (path, ...rest) => {
  if (hold && (path === settingsPath || path === realSettingsPath)) {
    hold = false;
    writeFileSync(join(barrierDir, "inside"), "");
    // File barrier: block (synchronously, lock held) until the parent says go.
    waitForFileSync(join(barrierDir, "go"));
  }
  return realOpenSync(path, ...rest);
};
syncBuiltinESMExports();

const { snapshotSettings, commitSettings } = await import("../../scripts/lib/tlh-settings-cas.mjs");

try {
  if (role === "tlh-hold-snapshot") {
    hold = true;
    snapshotSettings(settingsPath);
    process.send({ type: "done" });
  } else if (role === "tlh-hold-commit") {
    const snapshot = snapshotSettings(settingsPath);
    hold = true;
    const next = JSON.stringify({ ...JSON.parse(snapshot.bytes.toString()), tlhField: "tlh" });
    const result = commitSettings(settingsPath, snapshot, next, { backup: true });
    process.send({ type: "done", backupPath: result.backupPath });
  }
} catch (error) {
  process.send({ type: "error", name: error.name, message: error.message });
}
process.exit(0);
