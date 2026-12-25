/**
 * Tests for the compiled extension (jiti) cache that provisionPiRuntime keeps
 * inside the private Pi runtime.  Kept separate from the provisioner suite
 * (max-lines limit).
 */
import assert from "node:assert/strict";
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
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  PI_BIN_SYMLINK_TARGET,
  RUNTIME_STAGING_DIR_PREFIX,
  jitiCacheDir,
  provisionPiRuntime,
} from "../scripts/lib/tlh-install-runtime.mjs";

/** Fake npm ci output: just the Pi CLI. */
function writeStagedNodeModules(stagingDir) {
  const cli = join(stagingDir, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, "#!/bin/sh\n", "utf8");
  chmodSync(cli, 0o755);
}

/** Existing runtime: lib/ with the given lock, and the managed bin/pi symlink. */
function writeRuntime(prefix, lockContent) {
  writeStagedNodeModules(join(prefix, "lib"));
  writeFileSync(join(prefix, "lib", "package-lock.json"), lockContent, "utf8");
  mkdirSync(join(prefix, "bin"), { recursive: true });
  symlinkSync(PI_BIN_SYMLINK_TARGET, join(prefix, "bin", "pi"));
}

const JITI_ENTRY = "node_modules/@earendil-works/pi-coding-agent/node_modules/jiti";
const CHUNKS_REL = dirname(dirname(dirname(jitiCacheDir(""))));

function lockWithJiti(version, extra = {}) {
  const packages = version === null ? {} : { [JITI_ENTRY]: { version } };
  return JSON.stringify({ lockfileVersion: 3, packages, ...extra });
}

function writeFiles(dir, files) {
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
}

function readFiles(dir) {
  return Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), "utf8")]),
  );
}

/** Every path below dir with its file content or link target, without following links. */
function snapshotTree(dir) {
  if (!existsSync(dir)) return null;
  return readdirSync(dir, { recursive: true })
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const st = lstatSync(path);
      if (st.isSymbolicLink()) return [name, readlinkSync(path)];
      return [name, st.isFile() ? readFileSync(path, "utf8") : null];
    });
}

/**
 * Fixture for the cache tests.  With `old`, a runtime exists whose lock differs
 * from the shipped one (so it is replaced); `reuse` makes the locks identical.
 */
function setupCacheFixture(
  t,
  {
    old = true,
    reuse = false,
    oldJiti = "2.7.0",
    newJiti = "2.7.0",
    oldFiles = { "a.mjs": "compiled a", "b.cjs": "compiled b" },
    stagedChunks = true,
    prepareStaging = () => {},
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "tlh-rt-jiti-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = join(root, "prefix");
  const libDir = join(prefix, "lib");
  const shipped = {
    shippedPackageJsonPath: join(root, "package.json"),
    shippedLockPath: join(root, "package-lock.json"),
  };
  writeFileSync(shipped.shippedPackageJsonPath, JSON.stringify({ name: "tlh-pi-runtime" }));
  writeFileSync(shipped.shippedLockPath, lockWithJiti(newJiti));
  if (old) {
    const oldLock = reuse ? lockWithJiti(newJiti) : lockWithJiti(oldJiti, { old: true });
    writeRuntime(prefix, oldLock);
    mkdirSync(join(libDir, CHUNKS_REL), { recursive: true });
    if (oldFiles) writeFiles(jitiCacheDir(libDir), oldFiles);
  }
  const logs = [];
  const io = {
    log: (msg) => logs.push(msg),
    verboseLog: (msg) => logs.push(`[verbose] ${msg}`),
    printCommand: () => {},
    runCommand: (_args, opts) => {
      writeStagedNodeModules(opts.cwd);
      if (stagedChunks) mkdirSync(join(opts.cwd, CHUNKS_REL), { recursive: true });
      prepareStaging(opts.cwd);
    },
    checkVersion: () => {},
  };
  const provision = (overrides = {}) =>
    provisionPiRuntime(
      {
        prefix,
        ...shipped,
        pinnedVersion: "1.0.0",
        dryRun: false,
        origin: "created",
        ...overrides,
      },
      io,
    );
  const warnings = () => logs.filter((l) => l.startsWith("Warning:"));
  const assertNoStaging = () =>
    assert.deepEqual(
      readdirSync(prefix).filter((e) => e.startsWith(RUNTIME_STAGING_DIR_PREFIX)),
      [],
    );
  return { root, prefix, libDir, shipped, io, logs, provision, warnings, assertNoStaging };
}

test("jiti cache: fresh install creates the folder", (t) => {
  const f = setupCacheFixture(t, { old: false });
  assert.deepEqual(f.provision(), { installed: true });
  assert.deepEqual(readdirSync(jitiCacheDir(f.libDir)), []);
  assert.deepEqual(f.warnings(), []);
});

test("jiti cache: replace copies the files before the swap", (t) => {
  const f = setupCacheFixture(t);
  const realRename = fs.renameSync;
  let atSwap;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === f.libDir) atSwap = readFiles(jitiCacheDir(from));
    return realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });

  assert.deepEqual(f.provision(), { installed: true });
  const expected = { "a.mjs": "compiled a", "b.cjs": "compiled b" };
  assert.deepEqual(atSwap, expected);
  assert.deepEqual(readFiles(jitiCacheDir(f.libDir)), expected);
  assert.deepEqual(f.warnings(), []);
});

test("jiti cache: post-swap failure restores the old lib with its compiled files", (t) => {
  const f = setupCacheFixture(t);
  f.io.checkVersion = (path) => {
    // The reuse-check also probes bin/pi; fail only once the new lib is in place.
    if (path !== join(f.prefix, "bin", "pi")) return;
    const lock = JSON.parse(readFileSync(join(f.libDir, "package-lock.json"), "utf8"));
    if (!lock.old) throw new Error("Simulated post-swap failure");
  };
  const before = snapshotTree(f.libDir);

  assert.throws(() => f.provision(), /Simulated post-swap failure/);
  assert.deepEqual(snapshotTree(f.libDir), before);
});

for (const [name, options] of [
  ["over 50 MB", {}],
  ["a different jiti version", { oldJiti: "2.6.0" }],
  ["an unreadable current jiti version", { oldJiti: null }],
  ["an unreadable new jiti version", { newJiti: null }],
]) {
  test(`jiti cache: ${name} gives an empty folder`, (t) => {
    const f = setupCacheFixture(t, options);
    if (name === "over 50 MB") {
      truncateSync(join(jitiCacheDir(f.libDir), "a.mjs"), 50 * 1024 * 1024);
    }
    assert.deepEqual(f.provision(), { installed: true });
    assert.deepEqual(readdirSync(jitiCacheDir(f.libDir)), []);
    assert.deepEqual(f.warnings(), []);
  });
}

test("jiti cache: reuse creates a missing folder", (t) => {
  const f = setupCacheFixture(t, { reuse: true, oldFiles: null });
  assert.deepEqual(f.provision(), { installed: false });
  assert.deepEqual(readdirSync(jitiCacheDir(f.libDir)), []);
  assert.deepEqual(f.warnings(), []);
});

test("jiti cache: reuse leaves an existing folder and its files alone", (t) => {
  const f = setupCacheFixture(t, { reuse: true });
  const before = snapshotTree(f.libDir);
  assert.deepEqual(f.provision(), { installed: false });
  assert.deepEqual(snapshotTree(f.libDir), before);
  assert.deepEqual(f.warnings(), []);
});

test("jiti cache: migrated runtime whose bin/pi points elsewhere is not written to", (t) => {
  const f = setupCacheFixture(t, { reuse: true, oldFiles: null });
  const piBin = join(f.prefix, "bin", "pi");
  rmSync(piBin);
  writeFileSync(piBin, "#!/bin/sh\n# foreign pi\n");
  const before = snapshotTree(f.libDir);

  assert.deepEqual(f.provision({ origin: "migrated" }), { installed: false });
  assert.deepEqual(snapshotTree(f.libDir), before);
});

/** Replace lib/<chunks>/<part> with a link to an outside dir (or to nothing). */
function linkCachePartOutside(root, libDir, part, { dangling }) {
  const parts = ["node_modules", ".cache", "jiti"];
  const path = join(libDir, CHUNKS_REL, ...parts.slice(0, parts.indexOf(part) + 1));
  const outside = join(root, `outside-${readdirSync(root).length}`);
  if (!dangling) {
    writeFiles(join(outside, ...parts.slice(parts.indexOf(part) + 1)), { "evil.mjs": "outside" });
  }
  rmSync(path, { recursive: true, force: true });
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(outside, path);
  return outside;
}

for (const part of ["node_modules", ".cache", "jiti"]) {
  for (const dangling of [false, true]) {
    const label = `${dangling ? "dangling" : "live"} symlinked ${part}`;

    test(`jiti cache: ${label} in the current lib is refused`, (t) => {
      const f = setupCacheFixture(t);
      const outside = linkCachePartOutside(f.root, f.libDir, part, { dangling });
      const before = snapshotTree(outside);

      assert.deepEqual(f.provision(), { installed: true });
      assert.deepEqual(snapshotTree(outside), before);
      assert.deepEqual(readdirSync(jitiCacheDir(f.libDir)), []);
      assert.match(f.warnings().join("\n"), /is a symlink/);
      f.assertNoStaging();
    });

    test(`jiti cache: ${label} in the staged lib is refused`, (t) => {
      let outside;
      let before;
      const f = setupCacheFixture(t, {
        prepareStaging: (stagingDir) => {
          outside = linkCachePartOutside(f.root, stagingDir, part, { dangling });
          before = snapshotTree(outside);
        },
      });

      assert.deepEqual(f.provision(), { installed: true });
      assert.deepEqual(snapshotTree(outside), before);
      assert.match(f.warnings().join("\n"), /is a symlink/);
      f.assertNoStaging();
    });

    test(`jiti cache: ${label} is refused on reuse`, (t) => {
      const f = setupCacheFixture(t, { reuse: true });
      const outside = linkCachePartOutside(f.root, f.libDir, part, { dangling });
      const before = snapshotTree(outside);

      assert.deepEqual(f.provision(), { installed: false });
      assert.deepEqual(snapshotTree(outside), before);
      assert.match(f.warnings().join("\n"), /is a symlink/);
    });
  }
}

test("jiti cache: symlinked parent of chunks/ is refused", (t) => {
  const f = setupCacheFixture(t, { reuse: true, oldFiles: null });
  const bundle = dirname(join(f.libDir, CHUNKS_REL));
  const outside = join(f.root, "outside-bundle");
  fs.renameSync(bundle, outside);
  symlinkSync(outside, bundle);
  const before = snapshotTree(outside);

  assert.deepEqual(f.provision(), { installed: false });
  assert.deepEqual(snapshotTree(outside), before);
  assert.match(f.warnings().join("\n"), /is a symlink/);
});

test("jiti cache: symlinks and subfolders in the old cache are not copied", (t) => {
  const f = setupCacheFixture(t, { oldFiles: { "a.mjs": "compiled a" } });
  const cache = jitiCacheDir(f.libDir);
  const outsideFile = join(f.root, "outside.mjs");
  writeFileSync(outsideFile, "outside");
  symlinkSync(outsideFile, join(cache, "link.mjs"));
  symlinkSync(join(f.root, "missing"), join(cache, "dangling.mjs"));
  writeFiles(join(cache, "sub"), { "c.mjs": "nested" });

  assert.deepEqual(f.provision(), { installed: true });
  assert.deepEqual(readFiles(jitiCacheDir(f.libDir)), { "a.mjs": "compiled a" });
  assert.deepEqual(f.warnings(), []);
});

for (const reuse of [false, true]) {
  test(`jiti cache: missing chunks/ is not created (${reuse ? "reuse" : "replace"})`, (t) => {
    const f = setupCacheFixture(t, { reuse, stagedChunks: false });
    rmSync(join(f.libDir, CHUNKS_REL), { recursive: true });

    assert.deepEqual(f.provision(), { installed: !reuse });
    assert.equal(existsSync(join(f.libDir, CHUNKS_REL)), false);
    assert.match(f.warnings().join("\n"), /chunks is missing/);
    f.assertNoStaging();
  });
}

test("jiti cache: a copy failure warns and the install succeeds", (t) => {
  const f = setupCacheFixture(t);
  const mock = t.mock.method(fs, "copyFileSync", () => {
    throw new Error("injected copy failure");
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });

  assert.deepEqual(f.provision(), { installed: true });
  assert.match(f.warnings().join("\n"), /injected copy failure/);
  assert.equal(existsSync(jitiCacheDir(f.libDir)), true);
  f.assertNoStaging();
});

for (const reuse of [false, true]) {
  test(`jiti cache: dry run writes nothing (${reuse ? "reuse" : "replace"})`, (t) => {
    const f = setupCacheFixture(t, { reuse, oldFiles: null });
    const before = snapshotTree(f.prefix);

    f.provision({ dryRun: true });
    assert.deepEqual(snapshotTree(f.prefix), before);
    assert.ok(
      f.logs.includes(`[verbose] [dry-run] Would create ${jitiCacheDir(f.libDir)}`),
      JSON.stringify(f.logs),
    );
  });
}

test("jiti cache: shipped runtime lock records the jiti version the installer reads", () => {
  const lock = JSON.parse(
    readFileSync(new URL("../config/pi-runtime/package-lock.json", import.meta.url), "utf8"),
  );
  assert.match(lock.packages[JITI_ENTRY]?.version ?? "", /^\d+\.\d+\.\d+/);
});
