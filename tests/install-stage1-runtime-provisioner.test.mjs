/**
 * Unit tests for scripts/lib/tlh-install-runtime.mts — provisionPiRuntime,
 * isTlhOnlyLib (via provisionPiRuntime), cleanupStaleRuntimeDirs, and
 * RUNTIME_FAILED_DIR_PREFIX.  These tests import the generated .mjs directly
 * and use a fake IO so they do not invoke the real installer.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";

import {
  PI_BIN_SYMLINK_TARGET,
  RUNTIME_FAILED_DIR_PREFIX,
  RUNTIME_INSTALL_LOCK_NAME,
  RUNTIME_INSTALL_LOCK_RECLAIM_NAME,
  RUNTIME_PREVIOUS_DIR_PREFIX,
  RUNTIME_STAGING_DIR_PREFIX,
  acquireInstallLock,
  cleanupStaleRuntimeDirs,
  provisionPiRuntime,
  reclaimStaleLock,
  releaseInstallLock,
} from "../scripts/lib/tlh-install-runtime.mjs";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTmp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Build a minimal fake IO for provisionPiRuntime.  checkVersion may be overridden. */
function makeIo({ checkVersion, printedCommands = [], logs = [] } = {}) {
  return {
    log: (msg) => logs.push(msg),
    verboseLog: (msg) => logs.push(`[verbose] ${msg}`),
    printCommand: (args) => printedCommands.push([...args].join(" ")),
    runCommand: () => {},
    checkVersion: checkVersion ?? (() => {}),
  };
}

/** Replace regular-file bin/pi with the managed symlink to a CLI inside lib/. */
function linkPiToLibCli(prefix, { absolute = false } = {}) {
  const cli = join(
    prefix,
    "lib",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "bundle",
    "cli.js",
  );
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, "#!/bin/sh\n# pi\n", "utf8");
  const piBin = join(prefix, "bin", "pi");
  rmSync(piBin, { force: true });
  symlinkSync(absolute ? cli : PI_BIN_SYMLINK_TARGET, piBin);
  return cli;
}

/** Write the staged node_modules structure that simulates what npm ci would create. */
function writeStagedNodeModules(stagingDir, { piVersion = "1.0.0" } = {}) {
  const piCli = join(
    stagingDir,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "bundle",
    "cli.js",
  );
  mkdirSync(
    join(stagingDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle"),
    {
      recursive: true,
    },
  );
  writeFileSync(
    piCli,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '${piVersion}\\n'; fi\n`,
    "utf8",
  );
  chmodSync(piCli, 0o755);
}

// ---------------------------------------------------------------------------
// Fix #1: shippedPackageJsonPath / shippedLockPath API — explicit path names
// ---------------------------------------------------------------------------

test("provisionPiRuntime: accepts shippedPackageJsonPath / shippedLockPath with any filename", (t) => {
  const root = makeTmp("tlh-rt-unit-explicit-paths-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  const tmpDir = join(root, "tmpdir");
  mkdirSync(tmpDir, { recursive: true });

  // Files have remote tempPath names (simulating the stage-1 remote fetch).
  const shippedPackageJsonPath = join(tmpDir, "pi-runtime-package.json");
  const shippedLockPath = join(tmpDir, "pi-runtime-package-lock.json");
  writeFileSync(shippedPackageJsonPath, JSON.stringify({ name: "tlh-pi-runtime" }), "utf8");
  writeFileSync(shippedLockPath, JSON.stringify({ lockfileVersion: 3 }), "utf8");

  const printedCommands = [];
  const io = makeIo({ printedCommands });

  // Override runCommand to create the staged node_modules (simulating npm ci).
  let ranNpmCi = false;
  io.runCommand = (args, opts) => {
    if (args[0] === "npm" && args[1] === "ci") {
      ranNpmCi = true;
      writeStagedNodeModules(opts?.cwd ?? "");
    }
  };
  // checkVersion always succeeds.
  io.checkVersion = () => {};

  const result = provisionPiRuntime(
    {
      prefix,
      shippedPackageJsonPath,
      shippedLockPath,
      pinnedVersion: "1.0.0",
      dryRun: false,
      origin: "created",
    },
    io,
  );

  assert.equal(result.installed, true, "should have performed install");
  assert.ok(ranNpmCi, "npm ci should have been called");
  assert.equal(
    existsSync(join(prefix, "lib", "bin")),
    false,
    "lib/bin must not exist after staged swap",
  );
});

test("provisionPiRuntime: throws actionable error when shippedPackageJsonPath is missing (real run)", (t) => {
  const root = makeTmp("tlh-rt-unit-missing-pkg-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  // Pretend piBin doesn't exist so reuse check is skipped.
  const io = makeIo();

  assert.throws(
    () =>
      provisionPiRuntime(
        {
          prefix,
          shippedPackageJsonPath: "",
          shippedLockPath: "/nonexistent/pi-runtime-package-lock.json",
          pinnedVersion: "1.0.0",
          dryRun: false,
          origin: "created",
        },
        io,
      ),
    /shipped package\.json not found/i,
    "should throw about missing shipped package.json",
  );
});

test("provisionPiRuntime: throws actionable error when shippedLockPath is missing (real run)", (t) => {
  const root = makeTmp("tlh-rt-unit-missing-lock-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  const tmpDir = join(root, "tmpdir");
  mkdirSync(tmpDir, { recursive: true });
  const shippedPackageJsonPath = join(tmpDir, "pi-runtime-package.json");
  writeFileSync(shippedPackageJsonPath, JSON.stringify({ name: "tlh-pi-runtime" }), "utf8");

  const io = makeIo();

  assert.throws(
    () =>
      provisionPiRuntime(
        {
          prefix,
          shippedPackageJsonPath,
          shippedLockPath: "",
          pinnedVersion: "1.0.0",
          dryRun: false,
          origin: "created",
        },
        io,
      ),
    /shipped package-lock\.json not found/i,
    "should throw about missing shipped package-lock.json",
  );
});

test("provisionPiRuntime: dry-run tolerates empty shipped paths and prints exact npm ci flags", (t) => {
  const root = makeTmp("tlh-rt-unit-dryrun-empty-paths-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  const printedCommands = [];
  const io = makeIo({ printedCommands });

  // Should not throw even though paths are empty.
  const result = provisionPiRuntime(
    {
      prefix,
      shippedPackageJsonPath: "",
      shippedLockPath: "",
      pinnedVersion: "1.0.0",
      dryRun: true,
      origin: "created",
    },
    io,
  );

  assert.equal(result.installed, true, "dry-run should report installed=true");
  const npmCiCmd = printedCommands.find((cmd) => cmd.startsWith("npm ci"));
  assert.ok(npmCiCmd, `should print npm ci command; printed: ${printedCommands.join(", ")}`);
  assert.match(npmCiCmd, /--ignore-scripts/, "npm ci must include --ignore-scripts");
  assert.match(npmCiCmd, /--no-audit/, "npm ci must include --no-audit");
  assert.match(npmCiCmd, /--no-fund/, "npm ci must include --no-fund");
  // Must NOT be the synthetic bash -c form.
  assert.doesNotMatch(npmCiCmd, /bash -c/, "npm ci must not be wrapped in bash -c");
});

// ---------------------------------------------------------------------------
// Fix #3: tightened isTlhOnlyLib — tested via provisionPiRuntime migrated path
// ---------------------------------------------------------------------------

// Helper: set up a minimal migrated prefix (existing lib) and call
// provisionPiRuntime in dry-run=true so shipped paths are not needed.
// The migrated guard runs before the dry-run branch.
function assertMigratedGuard(libSetup, { expectOk, description }) {
  return (t) => {
    const root = makeTmp("tlh-rt-unit-migrated-guard-");
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const prefix = join(root, "prefix");
    const libDir = join(prefix, "lib");
    mkdirSync(libDir, { recursive: true });
    libSetup(libDir);

    const io = makeIo();

    if (expectOk) {
      // Should not throw.
      const result = provisionPiRuntime(
        {
          prefix,
          shippedPackageJsonPath: "",
          shippedLockPath: "",
          pinnedVersion: "1.0.0",
          dryRun: true,
          origin: "migrated",
        },
        io,
      );
      assert.equal(result.installed, true, `${description}: should proceed`);
    } else {
      assert.throws(
        () =>
          provisionPiRuntime(
            {
              prefix,
              shippedPackageJsonPath: "",
              shippedLockPath: "",
              pinnedVersion: "1.0.0",
              dryRun: true,
              origin: "migrated",
            },
            io,
          ),
        (err) => {
          assert.match(
            String(err),
            /does not own/i,
            `${description}: error must say entries TLH does not own`,
          );
          return true;
        },
        `${description}: should refuse`,
      );
    }
  };
}

// Old global layout: lib/node_modules/@earendil-works/pi-coding-agent + .package-lock.json → OK
test(
  "isTlhOnlyLib: old global layout (TLH-only) → proceeds",
  assertMigratedGuard(
    (libDir) => {
      mkdirSync(join(libDir, "node_modules", "@earendil-works", "pi-coding-agent"), {
        recursive: true,
      });
      mkdirSync(join(libDir, "node_modules", ".bin"), { recursive: true });
      writeFileSync(join(libDir, "node_modules", ".package-lock.json"), "{}", "utf8");
    },
    { expectOk: true, description: "old global layout" },
  ),
);

// lib has package.json + package-lock.json with correct name → OK
test(
  "isTlhOnlyLib: lib with TLH-named package.json + package-lock.json → proceeds",
  assertMigratedGuard(
    (libDir) => {
      writeFileSync(
        join(libDir, "package.json"),
        JSON.stringify({ name: "tlh-pi-runtime" }),
        "utf8",
      );
      writeFileSync(join(libDir, "package-lock.json"), "{}", "utf8");
      mkdirSync(join(libDir, "node_modules", "@earendil-works", "pi-coding-agent"), {
        recursive: true,
      });
    },
    { expectOk: true, description: "TLH-named package.json" },
  ),
);

// lib has package.json with wrong name → refuse
test(
  "isTlhOnlyLib: lib/package.json with foreign name → refuses",
  assertMigratedGuard(
    (libDir) => {
      writeFileSync(
        join(libDir, "package.json"),
        JSON.stringify({ name: "some-other-pkg" }),
        "utf8",
      );
    },
    { expectOk: false, description: "foreign package.json name" },
  ),
);

// lib top-level has a foreign file → refuse
test(
  "isTlhOnlyLib: lib/ top-level foreign file → refuses",
  assertMigratedGuard(
    (libDir) => {
      writeFileSync(join(libDir, "foreign-file.js"), "// foreign\n", "utf8");
    },
    { expectOk: false, description: "foreign lib top-level file" },
  ),
);

// lib/node_modules has a foreign scoped sibling @earendil-works/other → refuse
test(
  "isTlhOnlyLib: @earendil-works/other (foreign scoped sibling) → refuses",
  assertMigratedGuard(
    (libDir) => {
      mkdirSync(join(libDir, "node_modules", "@earendil-works", "pi-coding-agent"), {
        recursive: true,
      });
      mkdirSync(join(libDir, "node_modules", "@earendil-works", "other"), { recursive: true });
    },
    { expectOk: false, description: "foreign scoped sibling @earendil-works/other" },
  ),
);

// lib/node_modules has a top-level non-dotfile, non-@earendil-works entry → refuse
test(
  "isTlhOnlyLib: lib/node_modules top-level foreign package → refuses",
  assertMigratedGuard(
    (libDir) => {
      mkdirSync(join(libDir, "node_modules", "some-tool"), { recursive: true });
    },
    { expectOk: false, description: "foreign node_modules entry" },
  ),
);

// Unreadable lib dir → refuse (fail closed)
test("isTlhOnlyLib: unreadable lib dir → refuses (fail closed)", (t) => {
  // Skip if running as root (chmod has no effect).
  if (process.getuid?.() === 0) {
    t.skip("cannot test unreadable dirs as root");
    return;
  }

  const root = makeTmp("tlh-rt-unit-unreadable-lib-");
  t.after(() => {
    // Restore permissions before cleanup.
    try {
      chmodSync(join(root, "prefix", "lib"), 0o755);
    } catch {
      // ignore
    }
    rmSync(root, { recursive: true, force: true });
  });

  const prefix = join(root, "prefix");
  const libDir = join(prefix, "lib");
  mkdirSync(libDir, { recursive: true });
  // Make lib unreadable so readdirSync throws.
  chmodSync(libDir, 0o000);

  const io = makeIo();

  assert.throws(
    () =>
      provisionPiRuntime(
        {
          prefix,
          shippedPackageJsonPath: "",
          shippedLockPath: "",
          pinnedVersion: "1.0.0",
          dryRun: true,
          origin: "migrated",
        },
        io,
      ),
    /does not own/i,
    "should refuse with fail-closed error on unreadable lib dir",
  );
});

// ---------------------------------------------------------------------------
// Fix #4: RUNTIME_FAILED_DIR_PREFIX constant + cleanupStaleRuntimeDirs
// ---------------------------------------------------------------------------

test("RUNTIME_FAILED_DIR_PREFIX: exported as a dot-prefixed string", () => {
  assert.ok(
    typeof RUNTIME_FAILED_DIR_PREFIX === "string",
    "RUNTIME_FAILED_DIR_PREFIX should be a string",
  );
  assert.ok(
    RUNTIME_FAILED_DIR_PREFIX.startsWith("."),
    `RUNTIME_FAILED_DIR_PREFIX should start with '.'; got: ${RUNTIME_FAILED_DIR_PREFIX}`,
  );
  assert.match(
    RUNTIME_FAILED_DIR_PREFIX,
    /failed/,
    "RUNTIME_FAILED_DIR_PREFIX should include 'failed'",
  );
});

test("cleanupStaleRuntimeDirs: removes .tlh-runtime-failed-* dirs", (t) => {
  const prefix = makeTmp("tlh-rt-unit-cleanup-failed-");
  t.after(() => rmSync(prefix, { recursive: true, force: true }));

  // Create stale dirs with all three prefixes.
  const stagingDir = join(prefix, `${RUNTIME_STAGING_DIR_PREFIX}12345`);
  const previousDir = join(prefix, `${RUNTIME_PREVIOUS_DIR_PREFIX}12345`);
  const failedDir = join(prefix, `${RUNTIME_FAILED_DIR_PREFIX}12345`);
  const keepDir = join(prefix, "lib");
  mkdirSync(stagingDir, { recursive: true });
  mkdirSync(previousDir, { recursive: true });
  mkdirSync(failedDir, { recursive: true });
  mkdirSync(keepDir, { recursive: true });

  cleanupStaleRuntimeDirs(prefix);

  assert.equal(existsSync(stagingDir), false, "staging dir must be removed");
  assert.equal(existsSync(previousDir), false, "previous dir must be removed");
  assert.equal(existsSync(failedDir), false, "failed dir must be removed");
  assert.ok(existsSync(keepDir), "lib dir must be kept");
});

test("provisionPiRuntime: rollback cleans up the failed runtime directory", (t) => {
  const root = makeTmp("tlh-rt-unit-rollback-failed-dir-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  mkdirSync(join(prefix, "lib"), { recursive: true });
  const io = makeIo();
  io.runCommand = (_args, opts) => {
    writeStagedNodeModules(opts?.cwd ?? "");
  };
  // checkVersion succeeds for the staged bin, fails on the post-swap bin -> triggers rollback.
  io.checkVersion = (path) => {
    if (path === join(prefix, "bin", "pi")) throw new Error("Simulated post-swap version mismatch");
  };

  assert.throws(
    () =>
      provisionPiRuntime(
        {
          prefix,
          ...makeShipped(root),
          pinnedVersion: "1.0.0",
          dryRun: false,
          origin: "created",
        },
        io,
      ),
    /Simulated post-swap version mismatch/,
  );

  if (existsSync(prefix)) {
    const entries = readdirSync(prefix);
    const failedPrefixPattern = new RegExp(`^${RUNTIME_FAILED_DIR_PREFIX}`);
    const leaked = entries.filter((e) => failedPrefixPattern.test(e));
    assert.equal(leaked.length, 0, `no ${RUNTIME_FAILED_DIR_PREFIX} dirs should remain: ${leaked}`);
    // Regression guard: verify the old non-dot pattern is not used either.
    const oldStyleLeaked = entries.filter((e) => /lib\.failed-/.test(e));
    assert.equal(oldStyleLeaked.length, 0, `no non-dot .failed- dirs: ${oldStyleLeaked}`);
  }
});

// ---------------------------------------------------------------------------
// Item 1: symlinked bin/ or lib/ refused (both origins, incl. dry-run)
// ---------------------------------------------------------------------------

test("provisionPiRuntime: symlinked bin/ refused — sentinel external dir untouched", (t) => {
  const root = makeTmp("tlh-rt-unit-symlink-bin-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  const sentinelDir = join(root, "sentinel");
  mkdirSync(sentinelDir, { recursive: true });
  writeFileSync(join(sentinelDir, "sentinel.txt"), "external content", "utf8");

  // Create prefix/bin as a symlink pointing to the external sentinel dir.
  mkdirSync(prefix, { recursive: true });
  symlinkSync(sentinelDir, join(prefix, "bin"));

  const io = makeIo();

  // Should throw for both origins and in both real and dry-run modes.
  for (const dryRun of [false, true]) {
    for (const origin of ["created", "migrated"]) {
      assert.throws(
        () =>
          provisionPiRuntime(
            {
              prefix,
              shippedPackageJsonPath: "",
              shippedLockPath: "",
              pinnedVersion: "1.0.0",
              dryRun,
              origin,
            },
            io,
          ),
        (err) => {
          assert.match(String(err), /is a symlink/i, "error must mention symlink");
          return true;
        },
        `dryRun=${dryRun} origin=${origin}: should refuse symlinked bin/`,
      );
    }
  }

  // Sentinel external dir must be completely untouched.
  assert.ok(existsSync(join(sentinelDir, "sentinel.txt")), "sentinel file must survive");
  assert.equal(
    readFileSync(join(sentinelDir, "sentinel.txt"), "utf8"),
    "external content",
    "sentinel file content must be unchanged",
  );
});

test("provisionPiRuntime: symlinked lib/ refused — sentinel external dir untouched", (t) => {
  const root = makeTmp("tlh-rt-unit-symlink-lib-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  const sentinelDir = join(root, "sentinel");
  mkdirSync(sentinelDir, { recursive: true });
  writeFileSync(join(sentinelDir, "sentinel.txt"), "external content", "utf8");

  // Create prefix/lib as a symlink (dangling; target does not exist) to test
  // dangling-symlink detection.
  mkdirSync(prefix, { recursive: true });
  const danglingTarget = join(root, "nonexistent-target");
  symlinkSync(danglingTarget, join(prefix, "lib"));

  const io = makeIo();

  // Should throw for both origins and in both real and dry-run modes.
  for (const dryRun of [false, true]) {
    for (const origin of ["created", "migrated"]) {
      assert.throws(
        () =>
          provisionPiRuntime(
            {
              prefix,
              shippedPackageJsonPath: "",
              shippedLockPath: "",
              pinnedVersion: "1.0.0",
              dryRun,
              origin,
            },
            io,
          ),
        (err) => {
          assert.match(String(err), /is a symlink/i, "error must mention symlink");
          return true;
        },
        `dryRun=${dryRun} origin=${origin}: should refuse symlinked lib/`,
      );
    }
  }

  // Verify lib symlink target was NOT created (since the target was nonexistent
  // and we should not have written anything).
  assert.equal(existsSync(danglingTarget), false, "dangling target must not be created");
  // Sentinel dir (separate) must also be untouched.
  assert.ok(existsSync(join(sentinelDir, "sentinel.txt")), "sentinel file must survive");
});

// ---------------------------------------------------------------------------
// Item 2: bin/pi rename-aside; rollback restores byte-identical previous entry
// ---------------------------------------------------------------------------

for (const failure of ["rename", "symlink", "validation"]) {
  for (const original of ["file", "dangling symlink"]) {
    test(`provisionPiRuntime: bin/pi ${failure} failure preserves previous ${original} and lib`, (t) => {
      const root = makeTmp("tlh-rt-unit-rollback-");
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const prefix = join(root, "prefix");
      const binDir = join(prefix, "bin");
      const piBin = join(binDir, "pi");
      const libDir = join(prefix, "lib");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(libDir);
      writeFileSync(join(libDir, "sentinel"), "previous runtime");
      const oldPi = original === "file" ? "#!/bin/sh\n# previous pi\n" : "../lib/old-cli.js";
      if (original === "file") writeFileSync(piBin, oldPi);
      else symlinkSync(oldPi, piBin);

      const io = makeIo();
      io.runCommand = (_args, opts) => writeStagedNodeModules(opts.cwd);
      if (failure === "rename") {
        failFsCallTo(
          t,
          "renameSync",
          join(binDir, `${RUNTIME_PREVIOUS_DIR_PREFIX}${process.pid}-bin-pi`),
        );
      } else if (failure === "symlink") {
        failFsCallTo(t, "symlinkSync", piBin);
      } else {
        io.checkVersion = (path) => {
          // A regular file is also checked for reuse, before the staged install.
          if (
            path === piBin &&
            lstatSync(path).isSymbolicLink() &&
            readlinkSync(path) === PI_BIN_SYMLINK_TARGET
          ) {
            throw new Error("injected validation failure");
          }
        };
      }

      const config = {
        prefix,
        ...makeShipped(root),
        pinnedVersion: "1.0.0",
        dryRun: false,
        origin: "created",
      };
      assert.throws(
        () => provisionPiRuntime(config, io),
        new RegExp(`injected ${failure} failure`),
      );
      assert.equal(readFileSync(join(libDir, "sentinel"), "utf8"), "previous runtime");
      assert.equal(lstatSync(piBin).isSymbolicLink(), original === "dangling symlink");
      assert.equal(original === "file" ? readFileSync(piBin, "utf8") : readlinkSync(piBin), oldPi);
      assert.deepEqual(readdirSync(binDir), ["pi"]);
    });
  }
}

for (const failures of [1, 2]) {
  const outcome =
    failures === 1 ? "restores the original after validation fails" : "reports the retained backup";
  test(`provisionPiRuntime: bin/pi lstat fails ${failures === 1 ? "once" : "twice"}, rollback ${outcome}`, (t) => {
    const root = makeTmp("tlh-rt-unit-rollback-stat-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const prefix = join(root, "prefix");
    const binDir = join(prefix, "bin");
    const piBin = join(binDir, "pi");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(piBin, "original");

    // Fail only reads of the newly created symlink. Rollback can inspect it again.
    let injected = 0;
    const realLstat = fs.lstatSync;
    const mock = t.mock.method(fs, "lstatSync", (path, ...args) => {
      const stat = realLstat(path, ...args);
      if (path === piBin && stat?.isSymbolicLink() && injected < failures) {
        injected++;
        throw Object.assign(new Error("injected lstat failure"), { code: "EIO" });
      }
      return stat;
    });
    syncBuiltinESMExports();
    t.after(() => {
      mock.mock.restore();
      syncBuiltinESMExports();
    });

    const io = makeIo();
    io.runCommand = (_args, opts) => writeStagedNodeModules(opts.cwd);
    io.checkVersion = (path) => {
      if (path === piBin && realLstat(path).isSymbolicLink()) {
        throw new Error("injected validation failure");
      }
    };
    const config = {
      prefix,
      ...makeShipped(root),
      pinnedVersion: "1.0.0",
      dryRun: false,
      origin: "created",
    };
    const run = () => provisionPiRuntime(config, io);
    if (failures === 1) {
      assert.throws(run, /injected validation failure/);
      assert.deepEqual(readdirSync(binDir), ["pi"]);
      assert.equal(readFileSync(piBin, "utf8"), "original");
    } else {
      const backup = join(binDir, `${RUNTIME_PREVIOUS_DIR_PREFIX}${process.pid}-bin-pi`);
      assert.throws(run, (error) => {
        assert.match(error.message, /injected lstat failure/);
        assert.ok(error.message.includes(backup));
        return true;
      });
      assert.equal(readFileSync(backup, "utf8"), "original");
      assert.equal(readlinkSync(piBin), PI_BIN_SYMLINK_TARGET);
    }
    assert.equal(injected, failures);
    assert.equal(existsSync(join(prefix, "lib")), false);
  });
}

for (const mode of ["fresh install", "upgrade", "upgrade rollback rename"]) {
  test(`provisionPiRuntime: rollback preserves a replacement lib during ${mode}`, (t) => {
    const root = makeTmp("tlh-rt-unit-rollback-lib-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const prefix = join(root, "prefix");
    const lib = join(prefix, "lib");
    const pi = join(prefix, "bin", "pi");
    if (mode !== "fresh install") {
      mkdirSync(dirname(pi), { recursive: true });
      linkPiToLibCli(prefix);
      writeFileSync(join(lib, "sentinel"), "previous runtime");
    }

    const io = makeIo();
    io.runCommand = (_args, opts) => writeStagedNodeModules(opts.cwd);
    io.checkVersion = (path) => {
      if (path !== pi || !existsSync(join(lib, "package-lock.json"))) return;
      const rename = fs.renameSync;
      const replaceLib = () => {
        rename(lib, join(root, "displaced"));
        mkdirSync(lib);
        writeFileSync(join(lib, "sentinel"), "replacement");
      };
      if (mode === "upgrade rollback rename") {
        const mock = t.mock.method(fs, "renameSync", (from, to) => {
          if (from === lib) replaceLib();
          rename(from, to);
        });
        syncBuiltinESMExports();
        t.after(() => {
          mock.mock.restore();
          syncBuiltinESMExports();
        });
      } else replaceLib();
      throw new Error("validation interrupted");
    };
    const config = {
      prefix,
      ...makeShipped(root),
      pinnedVersion: "1.0.0",
      dryRun: false,
      origin: "created",
    };
    assert.throws(
      () => provisionPiRuntime(config, io),
      (error) => {
        assert.match(error.message, /validation interrupted/);
        assert.equal(readFileSync(join(lib, "sentinel"), "utf8"), "replacement");
        assert.equal(lstatSync(pi, { throwIfNoEntry: false }), undefined);
        assert.ok(error.message.includes(lib));
        if (mode !== "fresh install") {
          const name = `${RUNTIME_PREVIOUS_DIR_PREFIX}${process.pid}`;
          const backup = join(prefix, name);
          const launcher = join(dirname(pi), `${name}-bin-pi`);
          assert.equal(readFileSync(join(backup, "sentinel"), "utf8"), "previous runtime");
          assert.equal(readlinkSync(launcher), PI_BIN_SYMLINK_TARGET);
          assert.ok(error.message.includes(backup));
          assert.ok(error.message.includes(launcher));
        }
        return true;
      },
    );
  });
}

for (const replacement of ["file", "same-target symlink"]) {
  test(`provisionPiRuntime: rollback preserves a replacement ${replacement} and the original bin/pi backup`, (t) => {
    const root = makeTmp("tlh-rt-unit-rollback-replaced-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const prefix = join(root, "prefix");
    const binDir = join(prefix, "bin");
    const piBin = join(binDir, "pi");
    const other = join(root, "other");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(piBin, "original");
    if (replacement === "file") writeFileSync(other, "replacement");
    else symlinkSync(PI_BIN_SYMLINK_TARGET, other);
    const replacementInode = lstatSync(other).ino;

    const io = makeIo();
    io.runCommand = (_args, opts) => writeStagedNodeModules(opts.cwd);
    io.checkVersion = (path) => {
      if (path !== piBin || !lstatSync(path).isSymbolicLink()) return;
      fs.renameSync(other, piBin);
      throw new Error("validation interrupted");
    };
    const config = {
      prefix,
      ...makeShipped(root),
      pinnedVersion: "1.0.0",
      dryRun: false,
      origin: "created",
    };
    assert.throws(() => provisionPiRuntime(config, io), /validation interrupted/);
    assert.equal(lstatSync(piBin).ino, replacementInode);
    const backup = join(binDir, `${RUNTIME_PREVIOUS_DIR_PREFIX}${process.pid}-bin-pi`);
    assert.equal(readFileSync(backup, "utf8"), "original");
    assert.equal(existsSync(join(prefix, "lib")), false);
  });
}

// ---------------------------------------------------------------------------
// Item 3: interrupted-swap recovery before reuse check
// ---------------------------------------------------------------------------

test("provisionPiRuntime: interrupted-swap recovery restores lib and bin/pi before reuse check", (t) => {
  const root = makeTmp("tlh-rt-unit-recovery-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  const tmpDir = join(root, "tmpdir");
  mkdirSync(tmpDir, { recursive: true });
  const shippedPackageJsonPath = join(tmpDir, "package.json");
  // Use a different content for the shipped lock so the lock check fails and
  // we know the reuse check made a decision based on the restored state.
  const shippedLockPath = join(tmpDir, "package-lock.json");
  writeFileSync(shippedPackageJsonPath, JSON.stringify({ name: "tlh-pi-runtime" }), "utf8");
  writeFileSync(shippedLockPath, JSON.stringify({ lockfileVersion: 3, different: true }), "utf8");

  // Simulate an interrupted swap state: lib absent, previous-lib backup present.
  mkdirSync(prefix, { recursive: true });
  const prevDirName = `${RUNTIME_PREVIOUS_DIR_PREFIX}${process.pid}`;
  const prevDir = join(prefix, prevDirName);
  mkdirSync(prevDir, { recursive: true });
  // Write working runtime content into the backup.
  writeFileSync(join(prevDir, "package.json"), JSON.stringify({ name: "tlh-pi-runtime" }), "utf8");

  // Simulate that bin/pi is also absent (crash happened after rename-aside).
  const piBinDir = join(prefix, "bin");
  const piBin = join(piBinDir, "pi");
  mkdirSync(piBinDir, { recursive: true });
  const prevPiBinName = `${prevDirName}-bin-pi`;
  const prevPiBin = join(piBinDir, prevPiBinName);
  const prevPiContent = "#!/bin/sh\n# recovered-pi\n";
  writeFileSync(prevPiBin, prevPiContent, "utf8");

  // npm ci will fail after recovery attempt (simulates a failing reinstall).
  const npmError = new Error("Simulated npm ci failure after recovery");
  const io = makeIo();
  io.runCommand = () => {
    throw npmError;
  };
  // checkVersion must succeed for the reuse check to possibly return early;
  // but since the lock won't match, we expect to proceed to install.
  io.checkVersion = () => {};

  assert.throws(
    () =>
      provisionPiRuntime(
        {
          prefix,
          shippedPackageJsonPath,
          shippedLockPath,
          pinnedVersion: "1.0.0",
          dryRun: false,
          origin: "created",
        },
        io,
      ),
    /Simulated npm ci failure after recovery/,
  );

  // After a failed npm ci, the recovery-restored lib and bin/pi must survive.
  // (npm ci failure only removes the staging dir, not the restored runtime.)
  assert.ok(existsSync(join(prefix, "lib")), "recovered lib must survive a failing npm ci");
  assert.ok(existsSync(piBin), "recovered bin/pi must survive a failing npm ci");

  // The previous backup should no longer exist (it was renamed to lib).
  assert.equal(existsSync(prevDir), false, "previous backup must have been consumed by recovery");
});

test("provisionPiRuntime: interrupted-swap recovery dry-run only logs (no actual rename)", (t) => {
  const root = makeTmp("tlh-rt-unit-recovery-dryrun-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  mkdirSync(prefix, { recursive: true });

  // Simulate interrupted swap: lib absent, backup present.
  const prevDirName = `${RUNTIME_PREVIOUS_DIR_PREFIX}${process.pid}`;
  const prevDir = join(prefix, prevDirName);
  mkdirSync(prevDir, { recursive: true });

  const logs = [];
  const io = makeIo({ logs });

  provisionPiRuntime(
    {
      prefix,
      shippedPackageJsonPath: "",
      shippedLockPath: "",
      pinnedVersion: "1.0.0",
      dryRun: true,
      origin: "created",
    },
    io,
  );

  // In dry-run, the backup must NOT have been renamed.
  assert.ok(existsSync(prevDir), "dry-run must not rename the backup");
  assert.equal(existsSync(join(prefix, "lib")), false, "dry-run must not create lib");

  // Should have logged the planned recovery.
  const recoveryLog = logs.find((l) => l.includes("Would recover interrupted swap"));
  assert.ok(recoveryLog, `dry-run must log planned recovery; logs: ${logs.join(" | ")}`);
});

// ---------------------------------------------------------------------------
// Follow-up review fixes for tlha-5ljv
// ---------------------------------------------------------------------------

// Item 1 (ordering): symlinked bin/ refused BEFORE recovery runs — sentinel
// and the previous backup inside the sentinel are both untouched.
test("provisionPiRuntime: symlinked bin/ refused before recovery — sentinel and backup untouched", (t) => {
  const root = makeTmp("tlh-rt-unit-symlink-before-recovery-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  const sentinelDir = join(root, "sentinel");
  mkdirSync(sentinelDir, { recursive: true });

  // Place a .tlh-runtime-previous-1-bin-pi file in the sentinel dir so we
  // can confirm recovery did NOT try to clean or rename it.
  const sentinelBinPiBkup = join(sentinelDir, `${RUNTIME_PREVIOUS_DIR_PREFIX}1-bin-pi`);
  const sentinelContent = "#!/bin/sh\n# sentinel-pi-backup\n";
  writeFileSync(sentinelBinPiBkup, sentinelContent, "utf8");

  // Make prefix/bin a symlink to the sentinel dir.
  mkdirSync(prefix, { recursive: true });
  symlinkSync(sentinelDir, join(prefix, "bin"));

  // Put a previous-lib backup in the prefix (simulates interrupted swap).
  const prevDir = join(prefix, `${RUNTIME_PREVIOUS_DIR_PREFIX}99`);
  mkdirSync(prevDir, { recursive: true });
  writeFileSync(join(prevDir, "package.json"), JSON.stringify({ name: "tlh-pi-runtime" }), "utf8");
  // lib/ absent — recovery would try to rename prevDir → lib if not blocked.

  const io = makeIo();

  // Should refuse for all origin/dryRun combinations.
  for (const dryRun of [false, true]) {
    for (const origin of ["created", "migrated"]) {
      assert.throws(
        () =>
          provisionPiRuntime(
            {
              prefix,
              shippedPackageJsonPath: "",
              shippedLockPath: "",
              pinnedVersion: "1.0.0",
              dryRun,
              origin,
            },
            io,
          ),
        (err) => {
          assert.match(String(err), /is a symlink/i, "error must mention symlink");
          return true;
        },
        `dryRun=${dryRun} origin=${origin}: should refuse symlinked bin/`,
      );
    }
  }

  // Sentinel and its backup file must be completely untouched.
  assert.ok(existsSync(sentinelBinPiBkup), "sentinel backup file must survive");
  assert.equal(
    readFileSync(sentinelBinPiBkup, "utf8"),
    sentinelContent,
    "sentinel backup file content must be byte-identical",
  );

  // The previous-lib backup must be untouched (recovery must NOT have run).
  assert.ok(existsSync(prevDir), "previous lib backup must be untouched");

  // lib/ must still be absent (recovery must NOT have renamed the backup).
  assert.equal(existsSync(join(prefix, "lib")), false, "lib must still be absent");
});

// Item 3: cleanupStaleRuntimeDirs also removes bin/.tlh-runtime-previous-*-bin-pi.
test("cleanupStaleRuntimeDirs: removes bin/.tlh-runtime-previous-*-bin-pi entries", (t) => {
  const prefix = makeTmp("tlh-rt-unit-cleanup-bin-bkup-");
  t.after(() => rmSync(prefix, { recursive: true, force: true }));

  const binDir = join(prefix, "bin");
  mkdirSync(binDir, { recursive: true });

  const backup1 = join(binDir, `${RUNTIME_PREVIOUS_DIR_PREFIX}12345-bin-pi`);
  const backup2 = join(binDir, `${RUNTIME_PREVIOUS_DIR_PREFIX}99999-bin-pi`);
  const keepPi = join(binDir, "pi"); // actual pi binary — must NOT be removed
  writeFileSync(backup1, "#!/bin/sh\n# backup 1\n", "utf8");
  writeFileSync(backup2, "#!/bin/sh\n# backup 2\n", "utf8");
  writeFileSync(keepPi, "#!/bin/sh\n# pi\n", "utf8");

  // Also create a prefix-level stale dir to confirm the existing cleanup still works.
  const stalePrefix = join(prefix, `${RUNTIME_STAGING_DIR_PREFIX}111`);
  mkdirSync(stalePrefix, { recursive: true });

  cleanupStaleRuntimeDirs(prefix);

  assert.equal(existsSync(backup1), false, "bin/pi backup 1 must be removed");
  assert.equal(existsSync(backup2), false, "bin/pi backup 2 must be removed");
  assert.ok(existsSync(keepPi), "actual bin/pi must be kept");
  assert.equal(existsSync(stalePrefix), false, "prefix-level stale staging dir must be removed");
});

// ---------------------------------------------------------------------------
// tlha-3tdj: stale cleanup on the reuse path
// ---------------------------------------------------------------------------

test("provisionPiRuntime reuse path: removes stale dirs and bin backup while keeping lib, bin/pi, and lockfile", (t) => {
  const root = makeTmp("tlh-rt-unit-reuse-stale-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  const tmpDir = join(root, "tmpdir");
  mkdirSync(tmpDir, { recursive: true });

  // Identical lockfile content so runtimeLockIsIdentical returns true.
  const lockContent = JSON.stringify({ lockfileVersion: 3, name: "tlh-pi-runtime" });
  const shippedLockPath = join(tmpDir, "package-lock.json");
  const shippedPackageJsonPath = join(tmpDir, "package.json");
  writeFileSync(shippedLockPath, lockContent, "utf8");
  writeFileSync(shippedPackageJsonPath, JSON.stringify({ name: "tlh-pi-runtime" }), "utf8");

  // Set up a valid runtime: lib/package-lock.json (byte-identical to shipped) and bin/pi.
  const libDir = join(prefix, "lib");
  const binDir = join(prefix, "bin");
  const piBin = join(binDir, "pi");
  mkdirSync(libDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(libDir, "package-lock.json"), lockContent, "utf8");
  writeFileSync(piBin, "#!/bin/sh\n# pi\n", "utf8");
  linkPiToLibCli(prefix);

  // Leftover stale entries from a previous crashed install.
  const stalePrevDir = join(prefix, `${RUNTIME_PREVIOUS_DIR_PREFIX}9001`);
  const staleStagingDir = join(prefix, `${RUNTIME_STAGING_DIR_PREFIX}9001`);
  const staleBinBackup = join(binDir, `${RUNTIME_PREVIOUS_DIR_PREFIX}9001-bin-pi`);
  mkdirSync(stalePrevDir, { recursive: true });
  mkdirSync(staleStagingDir, { recursive: true });
  writeFileSync(staleBinBackup, "#!/bin/sh\n# stale bin backup\n", "utf8");

  // Also write a sentinel file inside lib to confirm lib is untouched.
  const libSentinel = join(libDir, "sentinel.txt");
  writeFileSync(libSentinel, "keep me", "utf8");

  const result = provisionPiRuntime(
    {
      prefix,
      shippedPackageJsonPath,
      shippedLockPath,
      pinnedVersion: "1.0.0",
      dryRun: false,
      origin: "created",
    },
    makeIo(),
  );

  assert.equal(result.installed, false, "reuse path must return installed:false");

  // All three stale leftovers must be gone.
  assert.equal(existsSync(stalePrevDir), false, "stale previous dir must be removed");
  assert.equal(existsSync(staleStagingDir), false, "stale staging dir must be removed");
  assert.equal(existsSync(staleBinBackup), false, "stale bin/pi backup must be removed");

  // lib, bin/pi and the lockfile inside lib must be untouched.
  assert.ok(existsSync(libDir), "lib dir must be untouched");
  assert.ok(existsSync(piBin), "bin/pi must be untouched");
  assert.equal(
    readFileSync(join(libDir, "package-lock.json"), "utf8"),
    lockContent,
    "lockfile must be untouched",
  );
  assert.equal(readFileSync(libSentinel, "utf8"), "keep me", "lib sentinel must be untouched");
});

test("provisionPiRuntime reuse path dry-run: leaves stale dirs in place and logs what would be removed", (t) => {
  const root = makeTmp("tlh-rt-unit-reuse-stale-dryrun-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  const tmpDir = join(root, "tmpdir");
  mkdirSync(tmpDir, { recursive: true });

  // Identical lockfile content so runtimeLockIsIdentical returns true.
  const lockContent = JSON.stringify({ lockfileVersion: 3, name: "tlh-pi-runtime" });
  const shippedLockPath = join(tmpDir, "package-lock.json");
  const shippedPackageJsonPath = join(tmpDir, "package.json");
  writeFileSync(shippedLockPath, lockContent, "utf8");
  writeFileSync(shippedPackageJsonPath, JSON.stringify({ name: "tlh-pi-runtime" }), "utf8");

  // Set up a valid runtime.
  const libDir = join(prefix, "lib");
  const binDir = join(prefix, "bin");
  const piBin = join(binDir, "pi");
  mkdirSync(libDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(libDir, "package-lock.json"), lockContent, "utf8");
  writeFileSync(piBin, "#!/bin/sh\n# pi\n", "utf8");
  linkPiToLibCli(prefix);

  // Leftover stale entries.
  const stalePrevDir = join(prefix, `${RUNTIME_PREVIOUS_DIR_PREFIX}9002`);
  const staleStagingDir = join(prefix, `${RUNTIME_STAGING_DIR_PREFIX}9002`);
  const staleBinBackup = join(binDir, `${RUNTIME_PREVIOUS_DIR_PREFIX}9002-bin-pi`);
  mkdirSync(stalePrevDir, { recursive: true });
  mkdirSync(staleStagingDir, { recursive: true });
  writeFileSync(staleBinBackup, "#!/bin/sh\n# stale bin backup\n", "utf8");

  const logs = [];
  const result = provisionPiRuntime(
    {
      prefix,
      shippedPackageJsonPath,
      shippedLockPath,
      pinnedVersion: "1.0.0",
      dryRun: true,
      origin: "created",
    },
    makeIo({ logs }),
  );

  assert.equal(result.installed, false, "dry-run reuse path must return installed:false");

  // Stale entries must NOT have been removed in dry-run.
  assert.ok(existsSync(stalePrevDir), "dry-run must not remove stale previous dir");
  assert.ok(existsSync(staleStagingDir), "dry-run must not remove stale staging dir");
  assert.ok(existsSync(staleBinBackup), "dry-run must not remove stale bin/pi backup");

  // Logs must mention each stale entry that would be removed.
  const staleEntriesToMention = [stalePrevDir, staleStagingDir, staleBinBackup];
  for (const entry of staleEntriesToMention) {
    const mentioned = logs.some((l) => l.includes(entry));
    assert.ok(mentioned, `dry-run must log planned removal of ${entry}; logs: ${logs.join(" | ")}`);
  }
});

// ---------------------------------------------------------------------------
// Lock tests (tlha-uhbj)
// ---------------------------------------------------------------------------

/**
 * Helper: write a valid TLH pi runtime layout (bin/pi + lib/package-lock.json +
 * lib/node_modules/...) so the reuse-check passes without running npm ci.
 */
function writeReuseableRuntime(prefix, lockContent) {
  const libDir = join(prefix, "lib");
  const binDir = join(prefix, "bin");
  const piBin = join(binDir, "pi");
  mkdirSync(libDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(libDir, "package-lock.json"), lockContent, "utf8");
  writeFileSync(piBin, "#!/bin/sh\n# pi\n", "utf8");
  linkPiToLibCli(prefix);
  return { libDir, binDir, piBin };
}

test("Lock-1: live lock held by live pid → refused with actionable message, staging/previous dirs untouched", async (t) => {
  const root = makeTmp("tlh-rt-lock1-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  mkdirSync(prefix, { recursive: true });

  // Spawn a sleeping child process whose pid is definitely alive.
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], {
    detached: false,
    stdio: "ignore",
  });
  t.after(() => {
    try {
      child.kill();
    } catch {
      /* best-effort */
    }
  });
  // Wait briefly for the child to start.
  await new Promise((resolve) => setTimeout(resolve, 50));

  const lockDir = join(prefix, RUNTIME_INSTALL_LOCK_NAME);
  mkdirSync(lockDir);
  writeFileSync(
    join(lockDir, "owner.json"),
    JSON.stringify({ pid: child.pid, hostname: hostname(), startedAt: new Date().toISOString() }),
  );

  // Seed a staging dir and previous dir alongside the lock to verify they are untouched.
  const stagingDir = join(prefix, `${RUNTIME_STAGING_DIR_PREFIX}9001`);
  const previousDir = join(prefix, `${RUNTIME_PREVIOUS_DIR_PREFIX}9001`);
  mkdirSync(stagingDir);
  mkdirSync(previousDir);

  const tmpDir = join(root, "tmpdir");
  mkdirSync(tmpDir, { recursive: true });
  const lockContent = JSON.stringify({ lockfileVersion: 3, name: "tlh-pi-runtime" });
  const shippedLockPath = join(tmpDir, "package-lock.json");
  const shippedPackageJsonPath = join(tmpDir, "package.json");
  writeFileSync(shippedLockPath, lockContent, "utf8");
  writeFileSync(shippedPackageJsonPath, JSON.stringify({ name: "tlh-pi-runtime" }), "utf8");

  let errorMessage = "";
  try {
    provisionPiRuntime(
      {
        prefix,
        shippedPackageJsonPath,
        shippedLockPath,
        pinnedVersion: "1.0.0",
        dryRun: false,
        origin: "created",
      },
      makeIo(),
    );
  } catch (e) {
    errorMessage = e instanceof Error ? e.message : String(e);
  }

  assert.ok(
    errorMessage.includes("Another TLH install"),
    `must include actionable message; got: ${errorMessage}`,
  );
  assert.ok(
    errorMessage.includes(String(child.pid)),
    `must name the holder pid; got: ${errorMessage}`,
  );
  // Lock must still exist (not removed by the refused run).
  assert.ok(existsSync(lockDir), "lock dir must still exist after refusal");
  // Staging/previous dirs of the holder must be untouched.
  assert.ok(existsSync(stagingDir), "staging dir must be untouched");
  assert.ok(existsSync(previousDir), "previous dir must be untouched");
});

test("Lock-2: stale lock with dead pid → reclaimed, provisioning proceeds, lock removed afterwards", (t) => {
  const root = makeTmp("tlh-rt-lock2-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  const tmpDir = join(root, "tmpdir");
  mkdirSync(tmpDir, { recursive: true });

  const lockContent = JSON.stringify({ lockfileVersion: 3, name: "tlh-pi-runtime" });
  const shippedLockPath = join(tmpDir, "package-lock.json");
  const shippedPackageJsonPath = join(tmpDir, "package.json");
  writeFileSync(shippedLockPath, lockContent, "utf8");
  writeFileSync(shippedPackageJsonPath, JSON.stringify({ name: "tlh-pi-runtime" }), "utf8");

  // Set up a runtime that will reuse (no npm ci needed).
  writeReuseableRuntime(prefix, lockContent);

  // Seed a stale lock with a dead pid (pid 1 is unlikely to be ESRCH; use a
  // definitely-dead pid by finding a PID that doesn't exist).
  const lockDir = join(prefix, RUNTIME_INSTALL_LOCK_NAME);
  mkdirSync(lockDir);
  // Use pid 0 which is never a valid user process: process.kill(0, 0) sends to
  // process group, not a specific dead pid. Instead use a very high pid unlikely to exist.
  const deadPid = 2147483647; // INT_MAX; safe to assume dead
  writeFileSync(
    join(lockDir, "owner.json"),
    JSON.stringify({ pid: deadPid, hostname: hostname(), startedAt: new Date().toISOString() }),
  );

  const logs = [];
  const result = provisionPiRuntime(
    {
      prefix,
      shippedPackageJsonPath,
      shippedLockPath,
      pinnedVersion: "1.0.0",
      dryRun: false,
      origin: "created",
    },
    makeIo({ logs }),
  );

  assert.equal(result.installed, false, "must reuse existing runtime (installed:false)");
  // Lock must be gone after successful run.
  assert.equal(existsSync(lockDir), false, "lock must be removed after completion");
  // Must have logged reclaim.
  const reclaimed = logs.some((l) => l.includes("reclaiming stale lock"));
  assert.ok(reclaimed, `must log stale-lock reclaim; logs: ${logs.join(" | ")}`);
});

test("Lock-3: lock released after success and after failed npm ci (rollback path)", (t) => {
  const root = makeTmp("tlh-rt-lock3-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // ── 3a: success path ──
  {
    const prefix = join(root, "success");
    const tmpDir = join(root, "tmpdir-success");
    mkdirSync(tmpDir, { recursive: true });

    const lockContent = JSON.stringify({ lockfileVersion: 3, name: "tlh-pi-runtime" });
    const shippedLockPath = join(tmpDir, "package-lock.json");
    const shippedPackageJsonPath = join(tmpDir, "package.json");
    writeFileSync(shippedLockPath, lockContent, "utf8");
    writeFileSync(shippedPackageJsonPath, JSON.stringify({ name: "tlh-pi-runtime" }), "utf8");
    writeReuseableRuntime(prefix, lockContent);

    provisionPiRuntime(
      {
        prefix,
        shippedPackageJsonPath,
        shippedLockPath,
        pinnedVersion: "1.0.0",
        dryRun: false,
        origin: "created",
      },
      makeIo(),
    );

    const lockDir = join(prefix, RUNTIME_INSTALL_LOCK_NAME);
    assert.equal(existsSync(lockDir), false, "lock must be removed after successful reuse run");
  }

  // ── 3b: failed npm ci path — lock must still be released ──
  {
    const prefix = join(root, "failed-npm");
    const config = {
      prefix,
      ...makeShipped(root),
      pinnedVersion: "1.0.0",
      dryRun: false,
      origin: "created",
    };
    assert.throws(() => provisionPiRuntime(config, npmFailingIo([])), /Simulated npm ci failure/);
    const lockDir = join(prefix, RUNTIME_INSTALL_LOCK_NAME);
    assert.equal(existsSync(lockDir), false, "lock must be released even after error");
  }
});

test("Lock-4: dry-run never creates the lock dir", (t) => {
  const root = makeTmp("tlh-rt-lock4-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  mkdirSync(prefix, { recursive: true });

  const tmpDir = join(root, "tmpdir");
  mkdirSync(tmpDir, { recursive: true });
  const lockContent = JSON.stringify({ lockfileVersion: 3, name: "tlh-pi-runtime" });
  const shippedLockPath = join(tmpDir, "package-lock.json");
  const shippedPackageJsonPath = join(tmpDir, "package.json");
  writeFileSync(shippedLockPath, lockContent, "utf8");
  writeFileSync(shippedPackageJsonPath, JSON.stringify({ name: "tlh-pi-runtime" }), "utf8");

  // Set up a reuseable runtime so we exercise the reuse branch in dry-run.
  writeReuseableRuntime(prefix, lockContent);

  provisionPiRuntime(
    {
      prefix,
      shippedPackageJsonPath,
      shippedLockPath,
      pinnedVersion: "1.0.0",
      dryRun: true,
      origin: "created",
    },
    makeIo(),
  );

  const lockDir = join(prefix, RUNTIME_INSTALL_LOCK_NAME);
  assert.equal(existsSync(lockDir), false, "dry-run must not create the lock dir");
});

test("Lock-5a: malformed owner.json recent → refused as in-use", (t) => {
  const root = makeTmp("tlh-rt-lock5a-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  mkdirSync(prefix, { recursive: true });

  const lockDir = join(prefix, RUNTIME_INSTALL_LOCK_NAME);
  mkdirSync(lockDir);
  writeFileSync(join(lockDir, "owner.json"), "not-json-at-all");
  // mtime is current (fresh); should be treated as in-use.

  const logs = [];
  let errorMessage = "";
  try {
    acquireInstallLock(lockDir, (msg) => logs.push(msg));
  } catch (e) {
    errorMessage = e instanceof Error ? e.message : String(e);
  }

  assert.ok(
    errorMessage.includes("malformed owner.json"),
    `must refuse recent malformed lock; got: ${errorMessage}`,
  );
  assert.ok(existsSync(lockDir), "lock must not be removed when recent");
});

test("Lock-5b: malformed owner.json with old mtime → reclaimed", (t) => {
  const root = makeTmp("tlh-rt-lock5b-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  mkdirSync(prefix, { recursive: true });

  const lockDir = join(prefix, RUNTIME_INSTALL_LOCK_NAME);
  mkdirSync(lockDir);
  writeFileSync(join(lockDir, "owner.json"), "not-json-at-all");
  // Set mtime to 11 minutes ago (older than the 10-minute threshold).
  const oldTime = new Date(Date.now() - 11 * 60 * 1000);
  utimesSync(lockDir, oldTime, oldTime);

  const logs = [];
  // acquireInstallLock should reclaim the stale lock and acquire it.
  const token = acquireInstallLock(lockDir, (msg) => logs.push(msg));
  // Lock must now be held by this process.
  assert.ok(existsSync(lockDir), "lock must exist after acquisition");
  const owner = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8"));
  assert.equal(owner.pid, process.pid, "lock owner must be current pid");
  // Must have logged reclaim.
  const reclaimed = logs.some((l) => l.includes("reclaiming stale lock"));
  assert.ok(reclaimed, `must log stale reclaim for old malformed lock; logs: ${logs.join(" | ")}`);
  // Clean up: release the lock using the returned token.
  releaseInstallLock(lockDir, token);
  assert.equal(existsSync(lockDir), false, "lock must be gone after release");
});

test("Lock-6: retry after reclaim reports a competing installer and preserves its lock", (t) => {
  const root = makeTmp("tlh-rt-lock6-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockDir = join(root, RUNTIME_INSTALL_LOCK_NAME);
  mkdirSync(lockDir);
  utimesSync(lockDir, 1, 1);
  const owner = JSON.stringify({ pid: process.pid, hostname: hostname(), token: "contender" });
  const mkdir = fs.mkdirSync;
  let attempts = 0;
  const mock = t.mock.method(fs, "mkdirSync", (path, ...args) => {
    if (path === lockDir && ++attempts === 2) {
      mkdir(path);
      writeFileSync(join(path, "owner.json"), owner);
    }
    return mkdir(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });

  assert.throws(
    () => acquireInstallLock(lockDir, () => {}),
    /Another TLH install.*reappeared after reclaiming/,
  );
  assert.equal(attempts, 2);
  assert.equal(readFileSync(join(lockDir, "owner.json"), "utf8"), owner);
});

// ---------------------------------------------------------------------------
// Concurrency-safety tests (tlha-zne2)
// ---------------------------------------------------------------------------

test("Lock-7 (two-contender regression): reclaimStaleLock does not delete a lock re-acquired with a different token", (t) => {
  // Simulate PID reuse. Only the token distinguishes the new owner.
  const root = makeTmp("tlh-rt-lock7-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  mkdirSync(prefix, { recursive: true });
  const lockDir = join(prefix, RUNTIME_INSTALL_LOCK_NAME);

  // Write the new lock (A's lock) with token T2 and a live pid.
  const tokenT2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  mkdirSync(lockDir);
  writeFileSync(
    join(lockDir, "owner.json"),
    JSON.stringify({
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      token: tokenT2,
    }),
  );

  const observedOwnerB = {
    pid: process.pid,
    hostname: hostname(),
    token: "11111111-2222-3333-4444-555555555555",
  };

  const logs = [];
  // B's reclaimStaleLock call must not throw and must not remove A's lock.
  reclaimStaleLock(lockDir, observedOwnerB, (msg) => logs.push(msg));

  // A's lock must still exist with T2.
  assert.ok(existsSync(lockDir), "A's lock must still exist after B's failed reclaim");
  const ownerAfter = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8"));
  assert.equal(ownerAfter.token, tokenT2, "lock must still hold A's token T2");

  // Reclaim dir must be gone (removed in finally even on no-op path).
  const reclaimDir = join(prefix, RUNTIME_INSTALL_LOCK_RECLAIM_NAME);
  assert.equal(
    existsSync(reclaimDir),
    false,
    "reclaim dir must be cleaned up after reclaimStaleLock",
  );

  // Clean up A's lock.
  rmSync(lockDir, { recursive: true, force: true });
});

test("Lock-8: releaseInstallLock with non-matching token leaves lock intact", (t) => {
  const root = makeTmp("tlh-rt-lock8-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  mkdirSync(prefix, { recursive: true });
  const lockDir = join(prefix, RUNTIME_INSTALL_LOCK_NAME);

  const token = acquireInstallLock(lockDir, () => {});

  // Release with a wrong token — lock must survive.
  releaseInstallLock(lockDir, "wrong-token-00000000-0000-0000-0000-000000000000");
  assert.ok(existsSync(lockDir), "lock must still exist after release with wrong token");

  // Also verify: same pid but wrong token still refuses.
  const ownerRaw = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8"));
  assert.equal(ownerRaw.pid, process.pid, "lock owner pid must be current process");

  // Release with correct token — lock must be gone.
  releaseInstallLock(lockDir, token);
  assert.equal(existsSync(lockDir), false, "lock must be removed with correct token");
});

test("Lock-9: pre-existing reclaim dir causes reclaimStaleLock to throw and leaves reclaim dir in place", (t) => {
  const root = makeTmp("tlh-rt-lock9-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  mkdirSync(prefix, { recursive: true });
  const lockDir = join(prefix, RUNTIME_INSTALL_LOCK_NAME);
  const reclaimDir = join(prefix, RUNTIME_INSTALL_LOCK_RECLAIM_NAME);

  // Create both the stale lock and a pre-existing reclaim dir (simulates another process reclaiming).
  mkdirSync(lockDir);
  writeFileSync(
    join(lockDir, "owner.json"),
    JSON.stringify({
      pid: 2147483647,
      hostname: hostname(),
      startedAt: "2020-01-01T00:00:00.000Z",
      token: "stale-tok",
    }),
  );
  mkdirSync(reclaimDir);

  const observedOwner = { pid: 2147483647, hostname: hostname(), token: "stale-tok" };
  let errorMessage = "";
  try {
    reclaimStaleLock(lockDir, observedOwner, () => {});
  } catch (e) {
    errorMessage = e instanceof Error ? e.message : String(e);
  }

  assert.ok(
    errorMessage.includes("Another TLH install"),
    `must throw actionable error; got: ${errorMessage}`,
  );
  assert.ok(
    errorMessage.includes("reclaim mutex"),
    `must mention reclaim mutex; got: ${errorMessage}`,
  );
  // Reclaim dir must NOT have been removed by the refused run (it was pre-existing).
  assert.ok(existsSync(reclaimDir), "reclaim dir must still exist after refused reclaimStaleLock");
  // Stale lock must also still exist.
  assert.ok(existsSync(lockDir), "stale lock must still exist after refused reclaimStaleLock");

  // Clean up.
  rmSync(reclaimDir, { recursive: true, force: true });
  rmSync(lockDir, { recursive: true, force: true });
});

test("Lock-10: reclaimStaleLock removes reclaim dir after successful reclaim", (t) => {
  const root = makeTmp("tlh-rt-lock10-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  mkdirSync(prefix, { recursive: true });
  const lockDir = join(prefix, RUNTIME_INSTALL_LOCK_NAME);
  const reclaimDir = join(prefix, RUNTIME_INSTALL_LOCK_RECLAIM_NAME);

  // Set up a stale lock with a dead pid.
  const deadPid = 2147483647;
  const staleToken = "dead-dead-dead-dead-dead00000000";
  mkdirSync(lockDir);
  writeFileSync(
    join(lockDir, "owner.json"),
    JSON.stringify({
      pid: deadPid,
      hostname: hostname(),
      startedAt: "2020-01-01T00:00:00.000Z",
      token: staleToken,
    }),
  );

  const observedOwner = { pid: deadPid, hostname: hostname(), token: staleToken };
  const logs = [];
  reclaimStaleLock(lockDir, observedOwner, (msg) => logs.push(msg));

  // Lock must be gone.
  assert.equal(existsSync(lockDir), false, "stale lock must be removed after successful reclaim");
  // Reclaim dir must be cleaned up in finally.
  assert.equal(
    existsSync(reclaimDir),
    false,
    "reclaim dir must be removed after successful reclaim",
  );
  // Must have logged reclaim.
  const reclaimed = logs.some((l) => l.includes("reclaiming stale lock"));
  assert.ok(reclaimed, `must log reclaim; logs: ${logs.join(" | ")}`);
});

// ---------------------------------------------------------------------------
// tlh-0wrz: recovery failures are reported and backups survive until replacement
// ---------------------------------------------------------------------------

function makeShipped(root) {
  const tmpDir = join(root, "tmpdir");
  mkdirSync(tmpDir, { recursive: true });
  const shippedPackageJsonPath = join(tmpDir, "package.json");
  const shippedLockPath = join(tmpDir, "package-lock.json");
  writeFileSync(shippedPackageJsonPath, JSON.stringify({ name: "tlh-pi-runtime" }), "utf8");
  writeFileSync(shippedLockPath, JSON.stringify({ lockfileVersion: 3 }), "utf8");
  return { shippedPackageJsonPath, shippedLockPath };
}

/**
 * Fail one filesystem operation for a chosen destination, independent of permissions.
 */
function failFsCallTo(t, method, destination) {
  const real = fs[method];
  const mock = t.mock.method(fs, method, (from, to, ...args) => {
    if (to === destination)
      throw new Error(`injected ${method.replace("Sync", "")} failure to ${to}`);
    return real(from, to, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

function setupRecoveryFixture(root) {
  const prefix = join(root, "prefix");
  const prevDir = join(prefix, `${RUNTIME_PREVIOUS_DIR_PREFIX}4242`);
  mkdirSync(prevDir, { recursive: true });
  writeFileSync(join(prevDir, "sentinel"), "recoverable runtime", "utf8");
  const binDir = join(prefix, "bin");
  mkdirSync(binDir, { recursive: true });
  const prevPiBin = join(binDir, `${RUNTIME_PREVIOUS_DIR_PREFIX}4242-bin-pi`);
  writeFileSync(prevPiBin, "#!/bin/sh\n# recoverable pi\n", "utf8");
  return { prefix, prevDir, prevPiBin, piBin: join(binDir, "pi") };
}

function npmFailingIo(logs) {
  const io = makeIo({ logs });
  io.runCommand = () => {
    throw new Error("Simulated npm ci failure");
  };
  return io;
}

test("provisionPiRuntime: interrupted-swap recovery skips newer files and symlinks to directories", (t) => {
  const root = makeTmp("tlh-rt-unit-recovery-invalid-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { prefix, prevDir, piBin, prevPiBin } = setupRecoveryFixture(root);
  const oldPi = readFileSync(prevPiBin, "utf8");
  utimesSync(prevDir, 1, 1);
  const file = join(prefix, `${RUNTIME_PREVIOUS_DIR_PREFIX}9000`);
  const link = join(prefix, `${RUNTIME_PREVIOUS_DIR_PREFIX}9001`);
  const external = join(root, "external");
  mkdirSync(external);
  writeFileSync(file, "invalid backup");
  symlinkSync(external, link);

  const config = {
    prefix,
    ...makeShipped(root),
    pinnedVersion: "1.0.0",
    dryRun: false,
    origin: "created",
  };
  assert.throws(() => provisionPiRuntime(config, npmFailingIo()), /Simulated npm ci failure/);
  const lib = join(prefix, "lib");
  assert.ok(lstatSync(lib).isDirectory());
  assert.equal(readFileSync(join(lib, "sentinel"), "utf8"), "recoverable runtime");
  assert.equal(readFileSync(piBin, "utf8"), oldPi);
  assert.equal(readFileSync(file, "utf8"), "invalid backup");
  assert.equal(readlinkSync(link), external);
});

test("provisionPiRuntime: failed bin/pi restore is reported with the surviving bin backup, then npm failure keeps backups", (t) => {
  const root = makeTmp("tlh-rt-unit-recovery-fail-bin-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { prefix, prevPiBin, piBin } = setupRecoveryFixture(root);
  const shipped = makeShipped(root);
  failFsCallTo(t, "renameSync", piBin);

  const logs = [];
  assert.throws(
    () =>
      provisionPiRuntime(
        { prefix, ...shipped, pinnedVersion: "1.0.0", dryRun: false, origin: "created" },
        npmFailingIo(logs),
      ),
    /Simulated npm ci failure/,
  );

  const warning = logs.find((l) => l.includes("could not fully recover"));
  assert.ok(warning, `recovery failure must be reported; logs: ${JSON.stringify(logs)}`);
  assert.ok(warning.includes("injected rename failure"), warning);
  assert.ok(warning.includes(prevPiBin), `warning must name surviving bin backup: ${warning}`);
  assert.ok(existsSync(prevPiBin), "bin/pi backup must survive");
  assert.ok(existsSync(join(prefix, "lib", "sentinel")), "lib restored by recovery must survive");
});

test("provisionPiRuntime: failed lib restore is reported with the surviving lib backup, then npm failure keeps backups", (t) => {
  const root = makeTmp("tlh-rt-unit-recovery-fail-lib-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { prefix, prevDir, prevPiBin } = setupRecoveryFixture(root);
  const shipped = makeShipped(root);
  failFsCallTo(t, "renameSync", join(prefix, "lib"));

  const logs = [];
  assert.throws(
    () =>
      provisionPiRuntime(
        { prefix, ...shipped, pinnedVersion: "1.0.0", dryRun: false, origin: "created" },
        npmFailingIo(logs),
      ),
    /Simulated npm ci failure/,
  );

  const warning = logs.find((l) => l.includes("could not fully recover"));
  assert.ok(warning, `recovery failure must be reported; logs: ${JSON.stringify(logs)}`);
  assert.ok(warning.includes(prevDir), `warning must name surviving lib backup: ${warning}`);
  assert.ok(existsSync(join(prevDir, "sentinel")), "previous-runtime backup must survive");
  assert.ok(existsSync(prevPiBin), "bin/pi backup must survive");
});

test("provisionPiRuntime: same-pid recoverable backup survives a post-swap validation failure", (t) => {
  const root = makeTmp("tlh-rt-unit-samepid-backup-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = join(root, "prefix");
  const shipped = makeShipped(root);
  // Broken live lib plus a recoverable backup that collides with this process's pid.
  mkdirSync(join(prefix, "lib"), { recursive: true });
  writeFileSync(join(prefix, "lib", "sentinel"), "broken live lib", "utf8");
  const samePidBackup = join(prefix, `${RUNTIME_PREVIOUS_DIR_PREFIX}${process.pid}`);
  mkdirSync(samePidBackup, { recursive: true });
  writeFileSync(join(samePidBackup, "sentinel"), "last good runtime", "utf8");
  const piBin = join(prefix, "bin", "pi");

  const io = makeIo();
  io.runCommand = (args, o) => {
    if (args[0] === "npm") writeStagedNodeModules(o.cwd);
  };
  io.checkVersion = (path) => {
    if (path === piBin) throw new Error("Simulated post-swap validation failure");
  };

  assert.throws(
    () =>
      provisionPiRuntime(
        { prefix, ...shipped, pinnedVersion: "1.0.0", dryRun: false, origin: "created" },
        io,
      ),
    /Simulated post-swap validation failure/,
  );

  assert.equal(
    lstatSync(piBin, { throwIfNoEntry: false }),
    undefined,
    "remove the new link on rollback",
  );
  assert.equal(
    readFileSync(join(samePidBackup, "sentinel"), "utf8"),
    "last good runtime",
    "same-pid recoverable backup must not be deleted or overwritten",
  );
  assert.equal(
    readFileSync(join(prefix, "lib", "sentinel"), "utf8"),
    "broken live lib",
    "rollback must restore the previous live lib",
  );
});

test("provisionPiRuntime: stale backups are kept when npm ci fails and removed after a successful install", (t) => {
  const root = makeTmp("tlh-rt-unit-backup-lifecycle-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, "prefix");
  const shipped = makeShipped(root);
  mkdirSync(join(prefix, "lib"), { recursive: true });
  mkdirSync(join(prefix, "bin"), { recursive: true });
  const stalePrev = join(prefix, `${RUNTIME_PREVIOUS_DIR_PREFIX}9001`);
  const staleBin = join(prefix, "bin", `${RUNTIME_PREVIOUS_DIR_PREFIX}9001-bin-pi`);
  const staleStaging = join(prefix, `${RUNTIME_STAGING_DIR_PREFIX}9001`);
  mkdirSync(stalePrev, { recursive: true });
  mkdirSync(staleStaging, { recursive: true });
  writeFileSync(staleBin, "backup", "utf8");
  const opts = { prefix, ...shipped, pinnedVersion: "1.0.0", dryRun: false, origin: "created" };

  const failingIo = makeIo();
  failingIo.runCommand = () => {
    throw new Error("Simulated npm ci failure");
  };
  assert.throws(() => provisionPiRuntime(opts, failingIo), /Simulated npm ci failure/);
  assert.ok(existsSync(stalePrev), "previous backup must survive failed npm ci");
  assert.ok(existsSync(staleBin), "bin/pi backup must survive failed npm ci");

  const okIo = makeIo();
  okIo.runCommand = (args, o) => {
    if (args[0] === "npm") writeStagedNodeModules(o.cwd);
  };
  assert.deepEqual(provisionPiRuntime(opts, okIo), { installed: true });
  assert.equal(existsSync(stalePrev), false, "previous backup removed after success");
  assert.equal(existsSync(staleBin), false, "bin/pi backup removed after success");
  assert.equal(existsSync(staleStaging), false, "stale staging removed");
});

// ---------------------------------------------------------------------------
// Reuse identity: bin/pi must resolve to the current lib's CLI
// ---------------------------------------------------------------------------

const SHIPPED_LOCK_CONTENT = JSON.stringify({ lockfileVersion: 3 });

function setupIdentityFixture(t, label) {
  const root = makeTmp(`tlh-rt-identity-${label}-`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = join(root, "prefix");
  const shipped = makeShipped(root);
  writeReuseableRuntime(prefix, SHIPPED_LOCK_CONTENT);
  const logs = [];
  const npmCalls = [];
  const io = makeIo({ logs });
  io.runCommand = (args, o) => {
    npmCalls.push(args.join(" "));
    if (args[0] === "npm") writeStagedNodeModules(o.cwd);
  };
  return { root, prefix, shipped, logs, npmCalls, io };
}

test("provisionPiRuntime reuse: same-version regular-file bin/pi in a TLH-created runtime is repaired", (t) => {
  const f = setupIdentityFixture(t, "regular");
  const piBin = join(f.prefix, "bin", "pi");
  // Simulate an interrupted swap: same-version regular-file bin/pi left behind.
  rmSync(piBin, { force: true });
  writeFileSync(piBin, "#!/bin/sh\n# stale pi\n", "utf8");
  assert.equal(lstatSync(piBin).isSymbolicLink(), false, "precondition: regular file");

  const result = provisionPiRuntime(
    { prefix: f.prefix, ...f.shipped, pinnedVersion: "1.0.0", dryRun: false, origin: "created" },
    f.io,
  );

  assert.deepEqual(result, { installed: true });
  assert.ok(
    f.npmCalls.some((c) => c.startsWith("npm ci")),
    "must reprovision via npm ci",
  );
  assert.equal(lstatSync(piBin).isSymbolicLink(), true, "bin/pi must be the managed symlink");
  assert.equal(
    realpathSync(piBin),
    realpathSync(
      join(
        f.prefix,
        "lib",
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "bundle",
        "cli.js",
      ),
    ),
  );
});

test("provisionPiRuntime reuse: equivalent absolute symlink is reused unchanged", (t) => {
  const f = setupIdentityFixture(t, "absolute");
  const cli = linkPiToLibCli(f.prefix, { absolute: true });
  const piBin = join(f.prefix, "bin", "pi");

  const result = provisionPiRuntime(
    { prefix: f.prefix, ...f.shipped, pinnedVersion: "1.0.0", dryRun: false, origin: "created" },
    f.io,
  );

  assert.deepEqual(result, { installed: false });
  assert.deepEqual(f.npmCalls, []);
  assert.equal(readlinkSync(piBin), cli, "link text must be left as-is");
});

test("provisionPiRuntime reuse: custom prefix reached through a symlinked path is reused", (t) => {
  const f = setupIdentityFixture(t, "custom");
  const alias = join(f.root, "alias-prefix");
  symlinkSync(f.prefix, alias);

  const result = provisionPiRuntime(
    { prefix: alias, ...f.shipped, pinnedVersion: "1.0.0", dryRun: false, origin: "created" },
    f.io,
  );

  assert.deepEqual(result, { installed: false });
  assert.deepEqual(f.npmCalls, []);
});

test("provisionPiRuntime reuse: migrated prefix with non-resolving bin/pi is not replaced (warn only)", (t) => {
  const f = setupIdentityFixture(t, "migrated");
  const piBin = join(f.prefix, "bin", "pi");
  rmSync(piBin, { force: true });
  writeFileSync(piBin, "#!/bin/sh\n# foreign pi\n", "utf8");
  // Foreign lib content must keep today's behavior too (reuse, no refusal).
  mkdirSync(join(f.prefix, "lib", "node_modules", "left-pad"), { recursive: true });

  const result = provisionPiRuntime(
    { prefix: f.prefix, ...f.shipped, pinnedVersion: "1.0.0", dryRun: false, origin: "migrated" },
    f.io,
  );

  assert.deepEqual(result, { installed: false });
  assert.deepEqual(f.npmCalls, []);
  assert.equal(readFileSync(piBin, "utf8"), "#!/bin/sh\n# foreign pi\n");
  assert.ok(
    f.logs.some((l) => l.includes("does not resolve to the TLH runtime CLI")),
    `must warn; logs: ${JSON.stringify(f.logs)}`,
  );
});

test("provisionPiRuntime reuse: dangling bin/pi symlink is not reused", (t) => {
  const f = setupIdentityFixture(t, "dangling");
  const piBin = join(f.prefix, "bin", "pi");
  rmSync(piBin, { force: true });
  symlinkSync(join(f.root, "does-not-exist"), piBin);

  const result = provisionPiRuntime(
    { prefix: f.prefix, ...f.shipped, pinnedVersion: "1.0.0", dryRun: false, origin: "created" },
    f.io,
  );

  assert.deepEqual(result, { installed: true });
  assert.equal(realpathSync(piBin).endsWith("dist/bundle/cli.js"), true);
});
