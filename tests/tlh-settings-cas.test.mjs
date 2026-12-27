import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  SettingsConflictError,
  SettingsLockTimeoutError,
  SettingsLockUnexpectedTypeError,
  commitSettings,
  settingsSnapshotText,
  snapshotSettings,
} from "../scripts/lib/tlh-settings-cas.mjs";

function fixture(t, initial) {
  const dir = mkdtempSync(join(tmpdir(), "tlh-settings-cas-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settings.json");
  if (initial !== undefined) writeFileSync(path, initial);
  return { dir, path, lock: `${path}.lock` };
}

const quick = { lockTimeoutMs: 60 };

test("commit succeeds on exact bytes and removes only its own lock", (t) => {
  const { path, lock, dir } = fixture(t, '{"a":1}');
  const snapshot = snapshotSettings(path);
  assert.equal(existsSync(lock), false);
  const result = commitSettings(path, snapshot, '{"a":2}');
  assert.equal(result.status, "committed");
  assert.equal(result.backupPath, undefined);
  assert.equal(readFileSync(path, "utf8"), '{"a":2}');
  assert.equal(existsSync(lock), false);
  assert.deepEqual(readdirSync(dir), ["settings.json"]);
});

test("BOM and formatting-only changes are conflicts; BOM stripped only for parsing", (t) => {
  const { path } = fixture(t, '\ufeff{"a":1}');
  const snapshot = snapshotSettings(path);
  assert.equal(settingsSnapshotText(snapshot), '{"a":1}');
  assert.equal(snapshot.bytes[0], 0xef);
  writeFileSync(path, '{"a":1}'); // BOM removed, same JSON
  assert.throws(() => commitSettings(path, snapshot, "{}"), SettingsConflictError);
  const second = snapshotSettings(path);
  writeFileSync(path, '{ "a": 1 }'); // formatting only
  assert.throws(() => commitSettings(path, second, "{}"), SettingsConflictError);
  assert.equal(readFileSync(path, "utf8"), '{ "a": 1 }');
});

test("absent and empty are distinct states", (t) => {
  const absent = fixture(t);
  const absentSnap = snapshotSettings(absent.path);
  assert.equal(absentSnap.state, "absent");
  writeFileSync(absent.path, "");
  assert.throws(() => commitSettings(absent.path, absentSnap, "{}"), SettingsConflictError);

  const empty = fixture(t, "");
  const emptySnap = snapshotSettings(empty.path);
  assert.equal(emptySnap.state, "present");
  assert.equal(emptySnap.bytes.length, 0);
  rmSync(empty.path);
  assert.throws(() => commitSettings(empty.path, emptySnap, "{}"), SettingsConflictError);
  assert.equal(existsSync(empty.path), false);
});

test("creating from an absent snapshot works, including a missing parent directory", (t) => {
  const { dir } = fixture(t);
  const path = join(dir, "nested", "settings.json");
  const snapshot = snapshotSettings(path);
  assert.equal(snapshot.state, "absent");
  const result = commitSettings(path, snapshot, "{}", { backup: true });
  assert.equal(result.backupPath, undefined);
  assert.equal(readFileSync(path, "utf8"), "{}");
});

test("mode is preserved and backup name collisions do not clobber", (t) => {
  const { path, dir } = fixture(t, '{"a":1}');
  chmodSync(path, 0o640);
  const backupBase = join(dir, "settings.json.backup-fixed");
  writeFileSync(backupBase, "precious");
  const snapshot = snapshotSettings(path);
  const result = commitSettings(path, snapshot, '{"a":2}', { backup: backupBase });
  assert.equal(readFileSync(backupBase, "utf8"), "precious");
  assert.equal(result.backupPath, `${backupBase}-1`);
  assert.equal(readFileSync(result.backupPath, "utf8"), '{"a":1}');
  assert.equal(lstatSync(result.backupPath).mode & 0o777, 0o640);
  assert.equal(lstatSync(path).mode & 0o777, 0o640);
  assert.equal(result.identity.ino, lstatSync(path).ino);
});

test("conflict writes nothing: no backup, target unchanged, lock released", (t) => {
  const { path, dir, lock } = fixture(t, '{"a":1}');
  const snapshot = snapshotSettings(path);
  writeFileSync(path, '{"a":9}');
  assert.throws(
    () => commitSettings(path, snapshot, '{"a":2}', { backup: true }),
    (error) => error instanceof SettingsConflictError && error.outcome === "not-written",
  );
  assert.equal(readFileSync(path, "utf8"), '{"a":9}');
  assert.deepEqual(readdirSync(dir), ["settings.json"]);
  assert.equal(existsSync(lock), false);
});

test("foreign fresh and backdated locks are untouched and time out", (t) => {
  const { path, lock } = fixture(t, "{}");
  const snapshot = snapshotSettings(path);
  mkdirSync(lock);
  const ino = lstatSync(lock).ino;
  assert.throws(
    () => snapshotSettings(path, quick),
    (error) =>
      error instanceof SettingsLockTimeoutError &&
      error.lockPath === lock &&
      error.message.includes(lock),
  );
  assert.throws(() => commitSettings(path, snapshot, '{"x":1}', quick), SettingsLockTimeoutError);

  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  assert.throws(() => snapshotSettings(path, quick), SettingsLockTimeoutError);
  assert.throws(() => commitSettings(path, snapshot, '{"x":1}', quick), SettingsLockTimeoutError);
  assert.equal(lstatSync(lock).ino, ino);
  assert.equal(readFileSync(path, "utf8"), "{}");
});

test("unexpected lock types are rejected and left in place", (t) => {
  const file = fixture(t, "{}");
  writeFileSync(file.lock, "x");
  assert.throws(() => snapshotSettings(file.path, quick), SettingsLockUnexpectedTypeError);
  assert.equal(readFileSync(file.lock, "utf8"), "x");

  const link = fixture(t, "{}");
  symlinkSync(link.dir, link.lock);
  assert.throws(() => snapshotSettings(link.path, quick), SettingsLockUnexpectedTypeError);
  assert.ok(lstatSync(link.lock).isSymbolicLink());
});

test("lock is released when the write fails before rename", (t) => {
  const { path, lock } = fixture(t, "{}");
  const snapshot = snapshotSettings(path);
  assert.throws(
    () => commitSettings(path, snapshot, "{}", { backup: join(tmpdir(), "elsewhere-backup") }),
    (error) => error.outcome === "not-written",
  );
  assert.equal(existsSync(lock), false);
  assert.equal(readFileSync(path, "utf8"), "{}");
});

test("symlinked and non-regular targets are refused", (t) => {
  const link = fixture(t);
  writeFileSync(join(link.dir, "real.json"), "{}");
  symlinkSync(join(link.dir, "real.json"), link.path);
  assert.throws(() => snapshotSettings(link.path, quick), /symlink/i);
  assert.equal(existsSync(link.lock), false);

  const dirTarget = fixture(t);
  mkdirSync(dirTarget.path);
  assert.throws(() => snapshotSettings(dirTarget.path, quick));
  assert.equal(existsSync(dirTarget.lock), false);
});

for (const initial of [undefined, "old"]) {
  test(
    "default installation preserves an independent edit during staging (" +
      (initial ?? "absent") +
      ")",
    (t) => {
      const { path } = fixture(t, initial);
      const snapshot = snapshotSettings(path);
      const write = fs.writeFileSync;
      let edited = false;
      fs.writeFileSync = (target, ...args) => {
        write(target, ...args);
        if (!edited && String(target).includes(".settings.json.tmp.")) {
          edited = true;
          write(path, "user edit");
        }
      };
      syncBuiltinESMExports();
      try {
        assert.throws(
          () =>
            commitSettings(path, snapshot, "merged defaults", { protectIndependentEdits: true }),
          SettingsConflictError,
        );
        assert.equal(edited, true);
        assert.equal(readFileSync(path, "utf8"), "user edit");
      } finally {
        fs.writeFileSync = write;
        syncBuiltinESMExports();
      }
    },
  );
}
