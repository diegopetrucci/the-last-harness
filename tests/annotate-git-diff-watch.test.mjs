import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs, {
  appendFileSync,
  chmodSync,
  mkdirSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createRepoChangeWatcher } from "../extensions/annotate-git-diff/watch.js";
import { makeTempDir } from "./test-fixture-helpers.mjs";

const HANG_GUARD = { timeout: 60_000 };
const SOURCE_FILES = [
  "src/app.ts",
  "packages/a/src/index.ts",
  "Samples~/demo.cs",
  "mail.tmp/body.txt",
];
const IGNORED_FILES = [
  "node_modules/pkg/lib/index.js",
  "packages/a/node_modules/dep/index.js",
  ".git/objects/ab/cd",
  "dist/assets/app.js",
];

function writeFiles(root, files) {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "");
  }
}

function makeRepo(t, files, name = "repo") {
  const root = join(makeTempDir("tlh-annotate-git-diff-watch-", t), name);
  writeFiles(root, files);
  return root;
}

function openWatcher(t, root) {
  const opened = { notices: 0, errors: [] };
  opened.watcher = createRepoChangeWatcher(root, () => (opened.notices += 1), {
    debounceMs: 1,
    onError: (error) => opened.errors.push(error),
  });
  t.after(() => opened.watcher.dispose());
  return opened;
}

async function until(t, done, act = () => {}) {
  while (!done()) {
    act();
    await delay(20, undefined, { signal: t.signal });
  }
}

async function editUntilNoticed(t, opened, path) {
  opened.notices = 0;
  await until(
    t,
    () => opened.notices > 0,
    () => appendFileSync(path, "x"),
  );
}

// Node holds one watch per tracked folder on Linux and a single recursive one elsewhere.
function heldWatches() {
  return process.getActiveResourcesInfo().filter((kind) => kind === "FSEventWrap").length;
}

function openWithStubbedWatch(t, root) {
  const calls = [];
  const stub = t.mock.method(fs, "watch", (_root, options, listener) => {
    const handle = Object.assign(new EventEmitter(), { close: t.mock.fn() });
    calls.push({ options, listener, handle });
    return handle;
  });
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => {
    t.mock.timers.reset();
    stub.mock.restore();
    syncBuiltinESMExports();
  });

  const errors = [];
  let notices = 0;
  const watcher = createRepoChangeWatcher(root, () => (notices += 1), {
    onError: (error) => errors.push(error),
  });
  assert.equal(calls.length, 1);
  const takeNotices = () => {
    t.mock.timers.tick(60_000);
    const taken = notices;
    notices = 0;
    return taken;
  };
  return { ...calls[0], watcher, errors, takeNotices };
}

test("ignored folders add no watches, also when they are rebuilt", HANG_GUARD, async (t) => {
  const sourceOnly = openWatcher(t, makeRepo(t, SOURCE_FILES));
  const expected = heldWatches();
  assert.ok(expected > 0);
  sourceOnly.watcher.dispose();
  await until(t, () => heldWatches() === 0);

  const root = makeRepo(t, [...SOURCE_FILES, ...IGNORED_FILES]);
  const opened = openWatcher(t, root);
  assert.equal(heldWatches(), expected);

  rmSync(join(root, "node_modules"), { recursive: true });
  writeFiles(root, ["node_modules/pkg/lib/index.js", "node_modules/new/lib/index.js"]);
  await editUntilNoticed(t, opened, join(root, "src/app.ts"));
  assert.equal(heldWatches(), expected);
  assert.deepEqual(opened.errors, []);
});

test("reports source edits and stays quiet for ignored paths", HANG_GUARD, async (t) => {
  const root = makeRepo(t, [...SOURCE_FILES, ...IGNORED_FILES]);
  const opened = openWatcher(t, root);
  // Opened second, so an event it has seen was already handed to the watcher under test.
  const delivered = new Set();
  const witness = watch(root, { recursive: true }, (_eventType, file) => delivered.add(file));
  t.after(() => witness.close());
  const editUntilDelivered = async (files) => {
    delivered.clear();
    await until(
      t,
      () => files.every((file) => delivered.has(file)),
      () => files.forEach((file) => appendFileSync(join(root, file), "x")),
    );
    await delay(20);
  };

  await editUntilDelivered([IGNORED_FILES[0]]);
  opened.notices = 0;
  await editUntilDelivered([
    ...IGNORED_FILES,
    "src/a.swp",
    "src/a.tmp",
    "src/app.ts~",
    "src/.DS_Store",
  ]);
  assert.equal(opened.notices, 0);

  for (const file of SOURCE_FILES) await editUntilNoticed(t, opened, join(root, file));
  assert.deepEqual(opened.errors, []);
});

for (const name of ["build", "dist", "out", "target", "tmp"]) {
  test(`watches a repository folder that is itself named ${name}`, HANG_GUARD, async (t) => {
    const root = makeRepo(t, SOURCE_FILES, name);
    const opened = openWatcher(t, root);
    await editUntilNoticed(t, opened, join(root, "src/app.ts"));

    if (process.platform === "linux") {
      opened.notices = 0;
      renameSync(root, `${root}-moved`);
      await until(t, () => opened.notices > 0);
    }
    assert.deepEqual(opened.errors, []);
  });
}

test("an unreadable ignored folder does not stop change detection", HANG_GUARD, async (t) => {
  const root = makeRepo(t, SOURCE_FILES);
  const locked = join(root, "tmp/db");
  mkdirSync(locked, { recursive: true });
  chmodSync(locked, 0);
  try {
    const opened = openWatcher(t, root);
    assert.deepEqual(opened.errors, []);
    await editUntilNoticed(t, opened, join(root, "src/app.ts"));
  } finally {
    chmodSync(locked, 0o700);
  }
});

test("skips a folder only when no change inside it could be reported", (t) => {
  const { options, listener, takeNotices } = openWithStubbedWatch(t, "/work/dist");
  const skipped = ["node_modules", "packages/a/node_modules", ".git", "build", "dist/nested"];
  const kept = ["src", "builder", "Samples~", "mail.tmp", "old.swp", ".DS_Store"];

  for (const folder of [...skipped, ...kept]) {
    assert.equal(options.ignore(folder), skipped.includes(folder), folder);
    listener("change", `${folder}/file.ts`);
    assert.equal(takeNotices(), skipped.includes(folder) ? 0 : 1, folder);
  }

  assert.equal(options.ignore("dist"), false, "the repository's own name");
  for (const file of ["dist", "src/a.swp", "src/a.tmp", "src/a~", "src/.DS_Store"]) {
    listener("change", file);
    assert.equal(takeNotices(), 0, file);
  }
});

test("dispose drops a pending notice and everything that arrives later", (t) => {
  const { listener, handle, watcher, errors, takeNotices } = openWithStubbedWatch(t, "/work/repo");
  listener("change", "src/app.ts");
  watcher.dispose();
  listener("change", "src/app.ts");
  handle.emit("error", new Error("late"));
  assert.equal(takeNotices(), 0);
  assert.deepEqual(errors, []);
  assert.equal(handle.close.mock.callCount(), 1);
});

test("dispose releases every watch", HANG_GUARD, async (t) => {
  const root = makeRepo(t, SOURCE_FILES);
  const opened = openWatcher(t, root);
  assert.ok(heldWatches() > 0);
  opened.watcher.dispose();
  await until(t, () => heldWatches() === 0);
  appendFileSync(join(root, "src/app.ts"), "x");
  await delay(50);
  assert.equal(opened.notices, 0);
});

test("reports a missing repository through onError", (t) => {
  const { errors } = openWatcher(t, join(makeTempDir("tlh-annotate-git-diff-watch-", t), "gone"));
  assert.deepEqual(
    errors.map((error) => error.code),
    ["ENOENT"],
  );
});
