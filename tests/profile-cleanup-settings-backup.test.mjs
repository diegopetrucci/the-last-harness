import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { backupExistingSettingsBeforePiInstall } from "../scripts/lib/tlh-install-profile-cleanup.mjs";

const io = { log() {}, detailLog() {}, warn() {}, absolutePiCmd: () => "pi" };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "tlh-preinstall-backup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const settingsPath = join(agentDir, "settings.json");
  const config = { agentDir, settingsPath, dryRun: false, quiet: true, verbose: false };
  const backups = () => readdirSync(agentDir).filter((n) => n.includes(".backup-before-install-"));
  return { agentDir, settingsPath, config, backups };
}

test("pre-install backup copies the locked snapshot bytes and releases the lock", (t) => {
  const fx = fixture(t);
  const bytes = Buffer.from('\uFEFF{ "theme" :  "dark" }\r\n');
  writeFileSync(fx.settingsPath, bytes, { mode: 0o640 });
  chmodSync(fx.settingsPath, 0o640); // independent of the inherited umask

  backupExistingSettingsBeforePiInstall(fx.config, io);

  const [name, ...rest] = fx.backups();
  assert.equal(rest.length, 0);
  const backupPath = join(fx.agentDir, name);
  assert.deepEqual(readFileSync(backupPath), bytes);
  assert.equal(statSync(backupPath).mode & 0o777, 0o640);
  assert.equal(existsSync(`${fx.settingsPath}.lock`), false);
  assert.deepEqual(
    readdirSync(fx.agentDir).filter((n) => n.startsWith(".")),
    [],
  );
});

test("pre-install backup waits on the settings lock and writes nothing when it is held", (t) => {
  const fx = fixture(t);
  writeFileSync(fx.settingsPath, "{}\n");
  mkdirSync(`${fx.settingsPath}.lock`);

  assert.throws(() => backupExistingSettingsBeforePiInstall(fx.config, io), /settings lock/);

  assert.deepEqual(fx.backups(), []);
  assert.equal(existsSync(`${fx.settingsPath}.lock`), true);
});

test("pre-install backup does nothing for absent settings and dry-run", (t) => {
  const fx = fixture(t);
  backupExistingSettingsBeforePiInstall(fx.config, io);
  writeFileSync(fx.settingsPath, "{}\n");
  backupExistingSettingsBeforePiInstall({ ...fx.config, dryRun: true }, io);
  assert.deepEqual(fx.backups(), []);
  assert.equal(existsSync(`${fx.settingsPath}.lock`), false);
});
