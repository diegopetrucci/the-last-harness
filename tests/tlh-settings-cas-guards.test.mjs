import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  backupPathWithTimestamp,
  isTlhOwnedBackupFilename,
} from "../scripts/lib/tlh-install-utils.mjs";
import {
  SettingsCommitUncertainError,
  SettingsConflictError,
  SettingsLockOwnershipUnconfirmedError,
  SettingsLockReleaseError,
  SettingsWriteError,
  commitSettings,
  snapshotSettings,
} from "../scripts/lib/tlh-settings-cas.mjs";

function root(t) {
  const dir = mkdtempSync(join(tmpdir(), "tlh-settings-cas-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function patchFs(t, name, wrap) {
  const real = fs[name];
  fs[name] = wrap(real);
  syncBuiltinESMExports();
  t.after(() => {
    fs[name] = real;
    syncBuiltinESMExports();
  });
}

function files(dir) {
  return readdirSync(dir).sort();
}

test("protected normal Pi config is refused before any mutation, including via alias", (t) => {
  const dir = root(t);
  const home = join(dir, "home");
  const piAgent = join(home, ".pi", "agent");
  mkdirSync(piAgent, { recursive: true });
  writeFileSync(join(piAgent, "settings.json"), "{}");
  symlinkSync(join(home, ".pi"), join(dir, "alias"));
  const before = files(piAgent);

  const targets = [
    join(piAgent, "settings.json"),
    join(dir, "alias", "agent", "settings.json"),
    join(dir, "alias", "agent", "newdir", "settings.json"),
  ];
  for (const target of targets) {
    assert.throws(
      () => snapshotSettings(target, { homeDir: home }),
      (error) => error instanceof SettingsWriteError && error.outcome === "not-written",
      target,
    );
    assert.throws(
      () =>
        commitSettings(target, { path: target, state: "absent" }, "{}", {
          homeDir: home,
          backup: true,
        }),
      (error) => error instanceof SettingsWriteError && error.outcome === "not-written",
      target,
    );
  }
  assert.deepEqual(files(piAgent), before);
  assert.equal(readFileSync(join(piAgent, "settings.json"), "utf8"), "{}");
  assert.equal(existsSync(join(piAgent, "newdir")), false);
});

test("symlinked settings directory is refused without mutation", (t) => {
  const dir = root(t);
  mkdirSync(join(dir, "real"));
  symlinkSync(join(dir, "real"), join(dir, "link"));
  const target = join(dir, "link", "settings.json");
  assert.throws(() => snapshotSettings(target, { homeDir: dir }), /symlinked parent/);
  assert.deepEqual(files(join(dir, "real")), []);
});

test("legitimate project .pi/settings.json paths still work", (t) => {
  const dir = root(t);
  const home = join(dir, "home");
  const target = join(dir, "project", ".pi", "settings.json");
  const snapshot = snapshotSettings(target, { homeDir: home });
  assert.equal(snapshot.state, "absent");
  const result = commitSettings(target, snapshot, '{"a":1}', { homeDir: home });
  assert.equal(result.status, "committed");
  assert.equal(readFileSync(target, "utf8"), '{"a":1}');
  assert.deepEqual(files(join(dir, "project", ".pi")), ["settings.json"]);
});

test("a FIFO settings path is rejected without blocking and the lock is released", (t) => {
  const dir = root(t);
  const target = join(dir, "settings.json");
  const made = spawnSync("mkfifo", [target]);
  if (made.status !== 0) return t.skip("mkfifo unavailable");
  const casUrl = new URL("../scripts/lib/tlh-settings-cas.mjs", import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { snapshotSettings } from ${JSON.stringify(casUrl)};
try { snapshotSettings(${JSON.stringify(target)}, { homeDir: ${JSON.stringify(dir)} }); console.log("no error"); }
catch (error) { console.log(error.message); }`,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.equal(result.error, undefined, "must not hang");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /non-regular/);
  assert.equal(existsSync(`${target}.lock`), false);
});

let replacedCount = 0;
// Replace a directory with one of distinct identity. The original is renamed aside
// (kept alive until the temp root is removed) so filesystems like ext4 cannot reuse its inode.
function replaceDir(path) {
  const before = lstatSync(path);
  renameSync(path, `${path}.replaced-aside.${replacedCount++}`);
  mkdirSync(path);
  const after = lstatSync(path);
  assert.ok(
    before.dev !== after.dev || before.ino !== after.ino,
    "replacement must have a distinct dev/ino",
  );
}

test("lock replaced while held: nothing published, release failure is typed and not a conflict", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, '{"a":1}');
  const snapshot = snapshotSettings(path, { homeDir: dir });
  let opens = 0;
  patchFs(t, "openSync", (real) => (file, ...rest) => {
    const fd = real(file, ...rest);
    if (String(file).endsWith("settings.json") && ++opens === 1) replaceDir(`${path}.lock`);
    return fd;
  });
  assert.throws(
    () => commitSettings(path, snapshot, '{"a":2}', { homeDir: dir, backup: true }),
    (error) =>
      error instanceof SettingsLockReleaseError &&
      !(error instanceof SettingsConflictError) &&
      error.outcome === "not-written",
  );
  assert.equal(readFileSync(path, "utf8"), '{"a":1}');
  assert.deepEqual(
    files(dir).filter((name) => name.includes("backup")),
    [],
  );
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith(".settings.json.tmp.")),
    [],
  );
});

test("parent replaced while held: nothing published", (t) => {
  const dir = root(t);
  const parent = join(dir, "profile");
  mkdirSync(parent);
  const path = join(parent, "settings.json");
  writeFileSync(path, '{"a":1}');
  const snapshot = snapshotSettings(path, { homeDir: dir });
  let opens = 0;
  patchFs(t, "openSync", (real) => (file, ...rest) => {
    const fd = real(file, ...rest);
    if (String(file).endsWith("settings.json") && ++opens === 1) {
      renameSync(parent, join(dir, "moved"));
      mkdirSync(parent);
    }
    return fd;
  });
  assert.throws(
    () => commitSettings(path, snapshot, '{"a":2}', { homeDir: dir, backup: true }),
    (error) => error instanceof SettingsWriteError && error.outcome === "not-written",
  );
  assert.deepEqual(files(parent), []);
  assert.equal(readFileSync(join(dir, "moved", "settings.json"), "utf8"), '{"a":1}');
});

function failLockRmdir(t, { after }) {
  patchFs(t, "rmdirSync", (real) => (path, ...rest) => {
    if (String(path).endsWith(".lock") && after()) {
      const error = new Error("EBUSY: simulated release failure");
      error.code = "EBUSY";
      throw error;
    }
    return real(path, ...rest);
  });
}

test("release failure after a failed operation keeps both errors and is not retryable", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, '{"a":1}');
  const snapshot = snapshotSettings(path, { homeDir: dir });
  writeFileSync(path, '{"a":9}');
  failLockRmdir(t, { after: () => true });
  assert.throws(
    () => commitSettings(path, snapshot, '{"a":2}', { homeDir: dir, backup: true }),
    (error) =>
      error instanceof SettingsLockReleaseError &&
      !(error instanceof SettingsConflictError) &&
      error.operationError instanceof SettingsConflictError &&
      /EBUSY/.test(error.message) &&
      error.outcome === "not-written",
  );
  assert.equal(readFileSync(path, "utf8"), '{"a":9}');
});

test("release failure after rename is uncertain and reports the written file identity", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, '{"a":1}');
  const snapshot = snapshotSettings(path, { homeDir: dir });
  failLockRmdir(t, { after: () => true });
  let caught;
  try {
    commitSettings(path, snapshot, '{"a":2}', { homeDir: dir });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof SettingsCommitUncertainError, String(caught));
  assert.equal(caught.outcome, "uncertain");
  assert.equal(readFileSync(path, "utf8"), '{"a":2}');
  assert.equal(caught.result.identity.ino, lstatSync(path).ino);
  assert.notEqual(caught.result.identity.ino, 0);
  assert.ok(caught.cause instanceof SettingsLockReleaseError);
  // Test cleanup: the stuck lock is ours.
  rmSync(`${path}.lock`, { recursive: true, force: true });
});

test("a failed or truncated backup publishes nothing and leaves the target untouched", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, '{"a":1}');
  chmodSync(path, 0o600);
  const snapshot = snapshotSettings(path, { homeDir: dir });
  patchFs(t, "writeSync", (real) => (fd, buffer, ...rest) => {
    if (Buffer.isBuffer(buffer) && buffer.length > 0) {
      real(fd, buffer, 0, 1);
      const error = new Error("ENOSPC: simulated");
      error.code = "ENOSPC";
      throw error;
    }
    return real(fd, buffer, ...rest);
  });
  assert.throws(
    () => commitSettings(path, snapshot, '{"a":2}', { homeDir: dir, backup: true }),
    (error) => error instanceof SettingsWriteError && error.outcome === "not-written",
  );
  assert.deepEqual(files(dir), ["settings.json"]);
  assert.equal(readFileSync(path, "utf8"), '{"a":1}');
});

test("backup collisions use names the retention rules recognize", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, '{"a":1}');
  const base = backupPathWithTimestamp(path, { date: new Date("2026-01-02T03:04:05.678Z") });
  writeFileSync(base, "precious");
  const snapshot = snapshotSettings(path, { homeDir: dir });
  const result = commitSettings(path, snapshot, '{"a":2}', { homeDir: dir, backup: base });
  assert.notEqual(result.backupPath, base);
  assert.equal(readFileSync(base, "utf8"), "precious");
  assert.equal(readFileSync(result.backupPath, "utf8"), '{"a":1}');
  assert.ok(isTlhOwnedBackupFilename(result.backupPath.split("/").pop(), "settings.json"));
  assert.deepEqual(
    files(dir).filter((name) => name.startsWith(".")),
    [],
  );
});

test("expectedIdentity refuses a same-bytes atomic replacement under the commit lock", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, '{"a":1}');
  const snapshot = snapshotSettings(path, { homeDir: dir });
  writeFileSync(`${path}.same`, '{"a":1}');
  renameSync(`${path}.same`, path);
  assert.throws(
    () =>
      commitSettings(path, snapshot, '{"a":2}', {
        homeDir: dir,
        expectedIdentity: snapshot.identity,
      }),
    (error) => error instanceof SettingsConflictError && error.outcome === "not-written",
  );
  assert.equal(readFileSync(path, "utf8"), '{"a":1}');
  const fresh = snapshotSettings(path, { homeDir: dir });
  commitSettings(path, fresh, '{"a":2}', { homeDir: dir, expectedIdentity: fresh.identity });
  assert.equal(readFileSync(path, "utf8"), '{"a":2}');
});

test("a holder stalled past the lease fence aborts before the rename (no backup, no write)", (t) => {
  for (const backup of [true, false]) {
    const dir = root(t);
    const path = join(dir, "settings.json");
    writeFileSync(path, '{"a":1}');
    const clock = { now: 0 };
    const snapshot = snapshotSettings(path, { homeDir: dir, nowMs: () => clock.now });
    let opens = 0;
    const real = fs.openSync;
    fs.openSync = (file, ...rest) => {
      const fd = real(file, ...rest);
      if (String(file) === path && ++opens === 1) clock.now += 6000; // stall under the lock
      return fd;
    };
    syncBuiltinESMExports();
    try {
      assert.throws(
        () =>
          commitSettings(path, snapshot, '{"a":2}', {
            homeDir: dir,
            backup,
            nowMs: () => clock.now,
          }),
        (error) =>
          error instanceof SettingsWriteError &&
          error.outcome === "not-written" &&
          /lease/.test(error.message),
      );
    } finally {
      fs.openSync = real;
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(path, "utf8"), '{"a":1}');
    // The stalled (stale) lock is left in place for Pi to reap, never removed by TLH.
    assert.deepEqual(files(dir), ["settings.json", "settings.json.lock"]);
  }
});

test("a stall between mkdir and the identity lstat fails closed without adopting the lock", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, "{}");
  const clock = { now: 0 };
  patchFs(t, "mkdirSync", (real) => (target, ...rest) => {
    const result = real(target, ...rest);
    if (String(target).endsWith(".lock")) clock.now += 6000;
    return result;
  });
  assert.throws(
    () => snapshotSettings(path, { homeDir: dir, nowMs: () => clock.now }),
    (error) =>
      error instanceof SettingsWriteError &&
      error.outcome === "not-written" &&
      /within its lease/.test(error.message),
  );
});

test("raw filesystem failures before the rename are typed not-written", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, "{}");
  const snapshot = snapshotSettings(path, { homeDir: dir });
  patchFs(t, "mkdirSync", (real) => (target, ...rest) => {
    if (String(target).endsWith(".lock")) {
      const error = new Error("EACCES: simulated");
      error.code = "EACCES";
      throw error;
    }
    return real(target, ...rest);
  });
  for (const fn of [
    () => snapshotSettings(path, { homeDir: dir }),
    () => commitSettings(path, snapshot, "{}", { homeDir: dir }),
  ]) {
    assert.throws(
      fn,
      (error) => error instanceof SettingsWriteError && error.outcome === "not-written",
    );
  }
});

test("backup name probing is bounded and fails not-written", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, '{"a":1}');
  const base = join(dir, "settings.json.backup-fixed");
  writeFileSync(base, "x");
  for (let i = 1; i < 10; i++) writeFileSync(`${base}-${i}`, "x");
  const snapshot = snapshotSettings(path, { homeDir: dir });
  assert.throws(
    () => commitSettings(path, snapshot, '{"a":2}', { homeDir: dir, backup: base }),
    (error) => error instanceof SettingsWriteError && error.outcome === "not-written",
  );
  assert.equal(readFileSync(path, "utf8"), '{"a":1}');
  assert.deepEqual(
    files(dir).filter((name) => name.startsWith(".")),
    [],
  );
});

function patchLstatNth(t, matches, nth, action) {
  let seen = 0;
  patchFs(t, "lstatSync", (real) => (file, ...rest) => {
    const result = real(file, ...rest);
    if (matches(String(file)) && ++seen === nth) action();
    return result;
  });
}

const isStagedTarget = (file) => /\.settings\.json\.tmp\.[^/]+\/settings\.json$/.test(file);

test("release after the lease fence leaves the lock untouched and is a typed release error", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, "{}");
  const clock = { now: 0 };
  patchFs(t, "openSync", (real) => (file, ...rest) => {
    const fd = real(file, ...rest);
    if (String(file) === path) clock.now += 6000; // stall while holding the lock
    return fd;
  });
  assert.throws(
    () => snapshotSettings(path, { homeDir: dir, nowMs: () => clock.now }),
    (error) =>
      error instanceof SettingsLockReleaseError &&
      error.outcome === "not-written" &&
      /left in place/.test(error.message),
  );
  assert.ok(lstatSync(`${path}.lock`).isDirectory(), "stale lock left for Pi to reap");
});

test("a stale lock mtime (wall clock) aborts before the rename and reports the published backup", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, '{"a":1}');
  const snapshot = snapshotSettings(path, { homeDir: dir });
  patchLstatNth(t, isStagedTarget, 3, () => {
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${path}.lock`, old, old);
  });
  let caught;
  try {
    commitSettings(path, snapshot, '{"a":2}', { homeDir: dir, backup: true });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof SettingsWriteError, String(caught));
  assert.equal(caught.outcome, "not-written");
  assert.ok(caught.backupPath, "confirmed backup path carried on the error");
  assert.equal(readFileSync(caught.backupPath, "utf8"), '{"a":1}');
  assert.equal(readFileSync(path, "utf8"), '{"a":1}');
  assert.deepEqual(
    files(dir).filter((name) => name.startsWith(".")),
    [],
  );
});

test("a lock replaced during the safe writer's final validation aborts as not-written", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, '{"a":1}');
  const snapshot = snapshotSettings(path, { homeDir: dir });
  patchLstatNth(t, isStagedTarget, 3, () => replaceDir(`${path}.lock`));
  assert.throws(
    () => commitSettings(path, snapshot, '{"a":2}', { homeDir: dir }),
    (error) => error instanceof SettingsWriteError && error.outcome === "not-written",
  );
  assert.equal(readFileSync(path, "utf8"), '{"a":1}');
});

test("an uncertain commit carries the confirmed backupPath", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, '{"a":1}');
  const snapshot = snapshotSettings(path, { homeDir: dir });
  failLockRmdir(t, { after: () => true });
  let caught;
  try {
    commitSettings(path, snapshot, '{"a":2}', { homeDir: dir, backup: true });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof SettingsCommitUncertainError, String(caught));
  assert.ok(caught.backupPath);
  assert.equal(caught.backupPath, caught.result.backupPath);
  assert.equal(readFileSync(caught.backupPath, "utf8"), '{"a":1}');
  rmSync(`${path}.lock`, { recursive: true, force: true });
});

test("lock timing options must be finite numbers >= 0; 0 is a single attempt", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, "{}");
  for (const option of ["lockTimeoutMs", "leaseFenceMs"]) {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, "5"]) {
      assert.throws(
        () => snapshotSettings(path, { homeDir: dir, [option]: bad }),
        (error) =>
          error instanceof SettingsWriteError &&
          error.outcome === "not-written" &&
          error.message.includes(option),
        `${option}=${String(bad)}`,
      );
      const snapshot = snapshotSettings(path, { homeDir: dir });
      assert.throws(
        () => commitSettings(path, snapshot, "{}", { homeDir: dir, [option]: bad }),
        (error) => error instanceof SettingsWriteError && error.outcome === "not-written",
      );
    }
  }
  assert.equal(snapshotSettings(path, { homeDir: dir, lockTimeoutMs: 0 }).state, "present");
  mkdirSync(`${path}.lock`);
  assert.throws(
    () => snapshotSettings(path, { homeDir: dir, lockTimeoutMs: 0 }),
    (error) => error instanceof SettingsWriteError && /timed out/.test(error.message),
  );
  assert.deepEqual(files(dir), ["settings.json", "settings.json.lock"]);
});

test("a failure after mkdir but before ownership is confirmed is typed and leaves the lock", (t) => {
  const dir = root(t);
  const path = join(dir, "settings.json");
  writeFileSync(path, "{}");
  let calls = 0;
  assert.throws(
    () =>
      snapshotSettings(path, {
        homeDir: dir,
        nowMs: () => {
          if (++calls === 2) throw new Error("simulated clock failure");
          return 0;
        },
      }),
    (error) =>
      error instanceof SettingsLockOwnershipUnconfirmedError &&
      error.outcome === "not-written" &&
      error.lockPath.endsWith("settings.json.lock") &&
      /ownership could not be confirmed/.test(error.message) &&
      /stop all tlh and Pi processes/.test(error.message),
  );
  assert.ok(lstatSync(`${path}.lock`).isDirectory());
});

for (const backup of [true, false]) {
  test(`parent replaced before staging creates nothing in the replacement (backup=${backup})`, (t) => {
    const dir = root(t);
    const parent = join(dir, "profile");
    mkdirSync(parent);
    const path = join(parent, "settings.json");
    writeFileSync(path, '{"a":1}');
    const snapshot = snapshotSettings(path, { homeDir: dir });
    // nowMs call 1 = pre-mkdir, call 2 = after the identity lstat; swap the directory (with
    // identical bytes, so the CAS read still passes) right after the lock is taken.
    let calls = 0;
    const nowMs = () => {
      if (++calls === 2) {
        renameSync(parent, join(dir, "moved"));
        mkdirSync(parent);
        writeFileSync(path, '{"a":1}');
        // Unwritable: any staging attempt would fail with EACCES instead of the identity error.
        chmodSync(parent, 0o500);
      }
      return 0;
    };
    t.after(() => {
      if (existsSync(parent)) chmodSync(parent, 0o700);
    });
    assert.throws(
      () => commitSettings(path, snapshot, '{"a":2}', { homeDir: dir, backup, nowMs }),
      (error) =>
        error instanceof SettingsWriteError &&
        error.outcome === "not-written" &&
        /settings lock was lost or replaced/.test(error.message) &&
        !/EACCES|settings were not written/.test(error.message),
    );
    chmodSync(parent, 0o700);
    assert.deepEqual(files(parent), ["settings.json"]);
    assert.equal(readFileSync(path, "utf8"), '{"a":1}');
  });
}
