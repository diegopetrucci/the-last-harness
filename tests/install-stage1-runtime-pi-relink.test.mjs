/**
 * GitHub #830: provisionPiRuntime recreates a missing bin/pi for an intact runtime.
 * Separate from install-stage1-runtime-provisioner.test.mjs, which is at the lint line limit.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  PI_BIN_SYMLINK_TARGET,
  RUNTIME_PREVIOUS_DIR_PREFIX,
  provisionPiRuntime,
} from "../scripts/lib/tlh-install-runtime.mjs";

/** Crash state: lib swapped in, prior lib and bin/pi set aside, new bin/pi never created. */
function setupMissingPiLink(t, { installedLock } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tlh-rt-unit-missing-link-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = join(root, "prefix");
  const shipped = {
    shippedPackageJsonPath: join(root, "package.json"),
    shippedLockPath: join(root, "package-lock.json"),
  };
  writeFileSync(shipped.shippedPackageJsonPath, JSON.stringify({ name: "tlh-pi-runtime" }));
  writeFileSync(shipped.shippedLockPath, JSON.stringify({ lockfileVersion: 3 }));
  const lib = join(prefix, "lib");
  const cli = join(lib, PI_BIN_SYMLINK_TARGET.slice("../lib/".length));
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, "#!/bin/sh\n");
  writeFileSync(join(lib, "package.json"), readFileSync(shipped.shippedPackageJsonPath));
  writeFileSync(
    join(lib, "package-lock.json"),
    installedLock ?? readFileSync(shipped.shippedLockPath),
  );
  const previousName = `${RUNTIME_PREVIOUS_DIR_PREFIX}4242`;
  mkdirSync(join(prefix, previousName));
  mkdirSync(join(prefix, "bin"));
  const binBackup = join(prefix, "bin", `${previousName}-bin-pi`);
  symlinkSync(PI_BIN_SYMLINK_TARGET, binBackup);
  const logs = [];
  const printedCommands = [];
  const npmCalls = [];
  const io = {
    log: (msg) => logs.push(msg),
    verboseLog: (msg) => logs.push(msg),
    printCommand: (args) => printedCommands.push([...args].join(" ")),
    checkVersion: (cmd) => readFileSync(cmd),
    runCommand: (args) => {
      npmCalls.push(args.join(" "));
      throw new Error("npm registry unavailable");
    },
  };
  const config = {
    prefix,
    ...shipped,
    pinnedVersion: "1.0.0",
    dryRun: false,
    origin: "created",
  };
  const piBin = join(prefix, "bin", "pi");
  const backups = [join(prefix, previousName), binBackup];
  return { prefix, piBin, config, io, logs, printedCommands, npmCalls, backups };
}

test("provisionPiRuntime: missing bin/pi with intact runtime is recreated without npm", (t) => {
  const f = setupMissingPiLink(t);

  const result = provisionPiRuntime(f.config, f.io);

  assert.deepEqual(result, { installed: false });
  assert.deepEqual(f.npmCalls, []);
  assert.equal(readlinkSync(f.piBin), PI_BIN_SYMLINK_TARGET);
  assert.ok(existsSync(f.piBin), "launcher must resolve");
});

test("provisionPiRuntime: recreated bin/pi is removed when the version check fails", (t) => {
  const f = setupMissingPiLink(t);
  const checked = [];
  f.io.checkVersion = (cmd) => {
    checked.push(cmd);
    throw new Error("wrong version");
  };

  assert.throws(() => provisionPiRuntime(f.config, f.io), /npm registry unavailable/);

  assert.deepEqual(checked, [f.piBin]);
  assert.equal(f.npmCalls.length, 1);
  assert.equal(lstatSync(f.piBin, { throwIfNoEntry: false }), undefined);
  for (const backup of f.backups) assert.ok(lstatSync(backup), `${backup} must be kept`);
});

for (const [name, options, origin] of [
  ["mismatched lock", { installedLock: "{}" }, "created"],
  ["migrated origin", {}, "migrated"],
]) {
  test(`provisionPiRuntime: missing bin/pi is not recreated for a ${name}`, (t) => {
    const f = setupMissingPiLink(t, options);

    assert.throws(
      () => provisionPiRuntime({ ...f.config, origin }, f.io),
      /npm registry unavailable/,
    );

    assert.equal(lstatSync(f.piBin, { throwIfNoEntry: false }), undefined);
    for (const backup of f.backups) assert.ok(lstatSync(backup), `${backup} must be kept`);
  });
}

test("provisionPiRuntime: dry-run only logs the planned bin/pi recreation", (t) => {
  const f = setupMissingPiLink(t);
  const before = readdirSync(f.prefix, { recursive: true }).sort();
  f.io.checkVersion = () => assert.fail("dry-run has no bin/pi to check");

  const result = provisionPiRuntime({ ...f.config, dryRun: true }, f.io);

  assert.deepEqual(result, { installed: false });
  assert.deepEqual(readdirSync(f.prefix, { recursive: true }).sort(), before);
  assert.deepEqual(f.printedCommands, [`ln -s ${PI_BIN_SYMLINK_TARGET} ${f.piBin}`]);
  assert.ok(f.logs.some((l) => l.includes("Would recreate")));
  assert.ok(!f.logs.some((l) => l.includes("Pinning")), f.logs.join(" | "));
});
