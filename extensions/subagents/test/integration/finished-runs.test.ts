import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fsDefault from "node:fs";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { listAsyncRuns, scanAsyncRunsForRestore } from "../../src/runs/background/async-status.ts";
import { reconcileAsyncRun } from "../../src/runs/background/stale-run-reconciler.ts";
import { SUBAGENT_CHILD_ENV } from "../../src/runs/shared/pi-args.ts";
import { pidGone } from "../support/async-job-tracker-fixtures.ts";
import { createTempDir, removeTempDir } from "../support/helpers.ts";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const LIVE_PID = 4_242;
const DEAD_PID = 4_243;
const LATER_MS = 60_000;

function withPatchedFs<K extends "openSync" | "lstatSync", T>(
  name: K,
  patch: (original: (typeof fsDefault)[K]) => (typeof fsDefault)[K],
  run: () => T,
): T {
  const original = fsDefault[name];
  fsDefault[name] = patch(original);
  syncBuiltinESMExports();
  try {
    return run();
  } finally {
    fsDefault[name] = original;
    syncBuiltinESMExports();
  }
}

function createFixture() {
  const root = createTempDir("pi-finished-runs-");
  const runsDir = path.join(root, "runs");
  const resultsDir = path.join(root, "results");
  const listPath = path.join(root, "finished-runs.json");
  fs.mkdirSync(runsDir);
  fs.mkdirSync(resultsDir);

  const statusPath = (id: string) => path.join(runsDir, id, "status.json");
  // Every status has the same size, so only its identity can reveal a change.
  const statusText = (id: string, state: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      runId: id,
      sessionId: "session-owner",
      mode: "single",
      state,
      startedAt: Date.now(),
      ...extra,
    }).padEnd(400);
  const writeRun = (id: string, state: string, extra?: Record<string, unknown>) => {
    fs.mkdirSync(path.join(runsDir, id), { recursive: true });
    const tempPath = path.join(root, `${id}.tmp`);
    fs.writeFileSync(tempPath, statusText(id, state, extra));
    fs.renameSync(tempPath, statusPath(id));
  };
  // Keeps the inode, size and mtime, and repeats until the disk's clock has ticked.
  const rewriteInPlace = (id: string, text: string) => {
    const { atime, mtime, ctimeMs, size } = fs.statSync(statusPath(id));
    do {
      fs.writeFileSync(statusPath(id), text.padEnd(size));
      fs.utimesSync(statusPath(id), atime, mtime);
    } while (fs.statSync(statusPath(id)).ctimeMs === ctimeMs);
  };
  const scan = (finishedRunsPath?: string, now = () => Date.now() + LATER_MS) => {
    const opened: string[] = [];
    const result = withPatchedFs(
      "openSync",
      (openSync) => (file, flags, mode) => {
        if (path.basename(String(file)) === "status.json")
          opened.push(path.basename(path.dirname(String(file))));
        return openSync(file, flags, mode);
      },
      () =>
        scanAsyncRunsForRestore(runsDir, {
          states: ["queued", "running"],
          sessionId: "session-owner",
          resultsDir,
          kill: (pid) => (pid === DEAD_PID ? pidGone() : true),
          now,
          statusRead: { sleep: () => {} },
          finishedRunsPath,
        }),
    );
    return { result, opened: [...new Set(opened)].sort(), ids: result.runs.map((run) => run.id) };
  };
  const listedRuns = () =>
    Object.keys((JSON.parse(fs.readFileSync(listPath, "utf-8")) as { runs: object }).runs).sort();
  return {
    root,
    runsDir,
    resultsDir,
    listPath,
    statusPath,
    statusText,
    writeRun,
    rewriteInPlace,
    scan,
    listedRuns,
  };
}

function withFixture(run: (fixture: ReturnType<typeof createFixture>) => void): void {
  const fixture = createFixture();
  try {
    run(fixture);
  } finally {
    removeTempDir(fixture.root);
  }
}

describe("finished runs list", () => {
  it("opens only unfinished runs once the finished ones are listed", () => {
    withFixture(({ runsDir, listPath, writeRun, scan }) => {
      const states = ["complete", "failed", "cancelled"];
      for (let i = 0; i < 60; i++) writeRun(`done-${i}`, states[i % states.length]!);
      writeRun("paused", "paused");
      writeRun("queued", "queued");
      writeRun("running", "running", { pid: LIVE_PID });
      const unfinished = ["paused", "queued", "running"];

      const first = scan(listPath);
      assert.equal(first.opened.length, 63);
      const second = scan(listPath);
      assert.deepEqual(second.opened, unfinished);
      assert.deepEqual(second.result, first.result);
      assert.deepEqual(second.result, scan().result);

      writeRun("newly-done", "complete");
      assert.deepEqual(scan(listPath).opened, ["newly-done", ...unfinished]);
      assert.deepEqual(scan(listPath).opened, unfinished);

      assert.equal(
        scanAsyncRunsForRestore(runsDir, { finishedRunsPath: listPath }).runs.length,
        64,
      );
      assert.equal(listAsyncRuns(runsDir, { reconcile: false }).length, 64);
    });
  });

  it("carries the list across sessions and launches of the real extension", () => {
    const tempRoot = createTempDir("pi-finished-runs-launch-");
    const script = String.raw`
      import fs from "node:fs";
      import * as path from "node:path";
      import { syncBuiltinESMExports } from "node:module";
      import registerSubagentExtension from "./src/extension/index.ts";
      import { ASYNC_DIR } from "./src/shared/types.ts";

      const realNow = Date.now;
      if (!fs.existsSync(path.join(ASYNC_DIR, "running"))) {
        for (let i = 0; i <= 20; i++) {
          const id = i === 20 ? "running" : "done-" + i;
          fs.mkdirSync(path.join(ASYNC_DIR, id), { recursive: true });
          fs.writeFileSync(path.join(ASYNC_DIR, id, "status.json"), JSON.stringify({
            runId: id,
            sessionId: "another-session",
            mode: "single",
            state: i === 20 ? "running" : "complete",
            pid: process.ppid,
            startedAt: realNow(),
          }));
        }
      }
      Date.now = () => realNow() + ${LATER_MS};

      const handlers = [];
      const target = {
        events: { on() { return () => {}; }, emit() {} },
        on(type, handler) { if (type === "session_start") handlers.push(handler); },
      };
      registerSubagentExtension(new Proxy(target, {
        get: (object, prop) => (prop in object ? object[prop] : () => undefined),
      }));

      let opened = new Set();
      const { openSync } = fs;
      fs.openSync = (file, ...rest) => {
        if (path.basename(String(file)) === "status.json") opened.add(String(file));
        return openSync(file, ...rest);
      };
      syncBuiltinESMExports();
      const counts = [];
      for (const reason of ["startup", "new"]) {
        opened = new Set();
        for (const handler of handlers) await handler({ type: "session_start", reason }, {
          cwd: process.cwd(),
          hasUI: false,
          sessionManager: {
            getSessionId: () => "session-" + reason,
            getSessionFile: () => null,
            getEntries: () => [],
          },
          modelRegistry: { getAvailable: () => [] },
        });
        counts.push(opened.size);
      }
      process.stdout.write(JSON.stringify(counts), () => process.exit(0));
    `;
    const env: NodeJS.ProcessEnv = { ...process.env, PI_SUBAGENTS_TEMP_ROOT: tempRoot };
    delete env[SUBAGENT_CHILD_ENV];
    const launch = () =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            "--experimental-strip-types",
            "--import",
            "./test/support/register-loader.mjs",
            "--input-type=module",
            "--eval",
            script,
          ],
          { cwd: projectRoot, env, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
        ),
      ) as number[];
    try {
      assert.deepEqual(launch(), [21, 1]);
      assert.deepEqual(launch(), [1, 1]);
    } finally {
      removeTempDir(tempRoot);
    }
  });

  it("notices a listed run that becomes active again, even at the same size and mtime", () => {
    for (const inPlace of [true, false]) {
      withFixture(({ listPath, statusPath, statusText, writeRun, rewriteInPlace, scan }) => {
        const mtime = new Date(Date.now() - LATER_MS);
        for (const id of ["revived", "died", "done"]) {
          writeRun(id, "complete");
          fs.utimesSync(statusPath(id), mtime, mtime);
        }
        scan(listPath);
        assert.deepEqual(scan(listPath).opened, []);

        for (const [id, pid] of [
          ["revived", LIVE_PID],
          ["died", DEAD_PID],
        ] as const) {
          const before = fs.statSync(statusPath(id));
          if (inPlace) rewriteInPlace(id, statusText(id, "running", { pid }));
          else {
            writeRun(id, "running", { pid });
            fs.utimesSync(statusPath(id), mtime, mtime);
          }
          const after = fs.statSync(statusPath(id));
          assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs]);
          assert.equal(after.ino === before.ino, inPlace);
        }

        const { ids, opened } = scan(listPath);
        assert.deepEqual(opened, ["died", "revived"]);
        assert.deepEqual(ids, ["revived"]);
        assert.equal(JSON.parse(fs.readFileSync(statusPath("died"), "utf-8")).state, "failed");
      });
    }
  });

  it("waits out coarse timestamps before it lists a run", () => {
    for (const frozen of ["mtimeMs", "ctimeMs"]) {
      withFixture(({ listPath, writeRun, scan }) => {
        let writtenAt = Math.floor(Date.now() / 2_000) * 2_000;
        const write = (state: string) => writeRun("run", state, { startedAt: writtenAt });
        // A reused inode and a two-second clock: only one timestamp reveals a change.
        withPatchedFs(
          "lstatSync",
          (lstatSync) =>
            ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
              const stat = lstatSync(file, options);
              const time = Math.floor(writtenAt / 2_000) * 2_000;
              return (
                stat && Object.assign(stat, { ino: 1, mtimeMs: time, ctimeMs: time, [frozen]: 0 })
              );
            }) as typeof fsDefault.lstatSync,
          () => {
            write("complete");
            scan(listPath, () => writtenAt + 1_000);
            writtenAt += 1_500;
            write("running");
            assert.deepEqual(scan(listPath, () => writtenAt + LATER_MS).ids, ["run"]);

            write("complete");
            const listedAt = writtenAt + LATER_MS;
            scan(listPath, () => listedAt);
            assert.deepEqual(scan(listPath, () => listedAt).opened, []);
            writtenAt = listedAt;
            write("running");
            assert.deepEqual(scan(listPath, () => listedAt).ids, ["run"]);
          },
        );
      });
    }
  });

  it("still repairs every dead run of every session", () => {
    withFixture(({ root, resultsDir, listPath, statusPath, writeRun, scan }) => {
      writeRun("done", "complete");
      scan(listPath);
      writeRun("dead-own", "running", { pid: DEAD_PID });
      writeRun("dead-foreign", "running", { pid: DEAD_PID, sessionId: "another-session" });
      writeRun("dead-pausing", "pausing", { pid: DEAD_PID, sessionId: "another-session" });

      const dead = ["dead-foreign", "dead-own", "dead-pausing"];
      assert.deepEqual(scan(listPath).opened, dead);
      for (const id of dead) {
        assert.equal(JSON.parse(fs.readFileSync(statusPath(id), "utf-8")).state, "failed");
        assert.equal(fs.existsSync(path.join(resultsDir, `${id}.json`)), true);
      }
      assert.deepEqual(scan(listPath).opened, dead);
      assert.deepEqual(scan(listPath).opened, []);
      assert.deepEqual(
        fs.readdirSync(root).filter((entry) => entry.endsWith(".tmp")),
        [],
      );
    });
  });

  it("skips only runs that reconciliation would leave untouched", () => {
    withFixture(({ root, runsDir, resultsDir, writeRun }) => {
      const states = ["complete", "completed", "continued", "failed", "cancelled"];
      for (const state of states) writeRun(state, state, { pid: DEAD_PID });
      const snapshot = () =>
        fs.readdirSync(root, { recursive: true, encoding: "utf-8" }).map((entry) => {
          const { ino, size, mtimeMs, ctimeMs } = fs.lstatSync(path.join(root, entry));
          return { entry, ino, size, mtimeMs, ctimeMs };
        });
      const before = snapshot();
      for (const state of states)
        assert.equal(
          reconcileAsyncRun(path.join(runsDir, state), { resultsDir, kill: pidGone }).repaired,
          false,
        );
      assert.deepEqual(snapshot(), before);
    });
  });

  it(
    "reports damaged and unsafe status files on every scan",
    { skip: process.platform === "win32" },
    () => {
      withFixture((fixture) => {
        const { root, runsDir, listPath, statusPath, statusText, writeRun, scan } = fixture;
        const damage: Record<string, (file: string) => void> = {
          "bad-json": (file) => fs.writeFileSync(file, statusText("x", "complete").slice(0, 60)),
          "bad-steps": (file) =>
            fs.writeFileSync(file, statusText("x", "complete", { steps: "no" })),
          directory: (file) => fs.mkdirSync(file),
          fifo: (file) => execFileSync("mkfifo", [file]),
          symlink: (file) => fs.symlinkSync(statusPath("done"), file),
          missing: () => {},
        };
        writeRun("done", "complete");
        writeRun("listed-then-damaged", "complete");
        fs.writeFileSync(path.join(runsDir, "not-a-directory"), "");
        fs.symlinkSync(path.join(runsDir, "gone"), path.join(runsDir, "dangling"));
        fs.symlinkSync(path.join(runsDir, "done"), path.join(runsDir, "linked-run"));
        for (const [id, apply] of Object.entries(damage)) {
          fs.mkdirSync(path.join(runsDir, id));
          apply(statusPath(id));
        }

        const expected = ["bad-json", "bad-steps", "directory", "fifo", "symlink"];
        for (let i = 0; i < 3; i++) {
          const { result } = scan(listPath);
          assert.deepEqual(result, scan().result);
          assert.deepEqual(result.issues.map((issue) => issue.entry).sort(), expected);
          assert.deepEqual(result.unsafeIssues.map((issue) => issue.entry).sort(), [
            "directory",
            "fifo",
            "symlink",
          ]);
        }

        fixture.rewriteInPlace("listed-then-damaged", "{");
        const { result, opened } = scan(listPath);
        assert.equal(opened.includes("done"), false);
        assert.deepEqual(result, scan().result);
        assert.deepEqual(result.issues.map((issue) => issue.entry).sort(), [
          ...expected.slice(0, 4),
          "listed-then-damaged",
          "symlink",
        ]);
        assert.deepEqual(
          fs.readdirSync(root).filter((entry) => entry.endsWith(".tmp")),
          [],
        );
      });
    },
  );

  it("falls back to a full scan when the list is lost, damaged, foreign or unwritable", () => {
    withFixture(({ root, listPath, writeRun, scan }) => {
      writeRun("done", "complete");
      writeRun("running", "running", { pid: LIVE_PID });
      scan(listPath);
      const list = fs.readFileSync(listPath, "utf-8");
      const { format, runs } = JSON.parse(list) as { format: string; runs: Record<string, string> };
      for (const content of [
        undefined,
        "",
        list.slice(0, list.length / 2),
        "[]",
        "null",
        JSON.stringify({ format, runs: null }),
        JSON.stringify({ format, runs: "done" }),
        JSON.stringify({ format, runs: { done: null } }),
        JSON.stringify({ format, runs: { done: "1:2:3:4", running: runs.done } }),
        JSON.stringify({ format: `${format},suspended`, runs }),
        JSON.stringify({ runs }),
      ]) {
        if (content === undefined) fs.rmSync(listPath);
        else fs.writeFileSync(listPath, content);
        const { ids, opened } = scan(listPath);
        assert.deepEqual(ids, ["running"], content);
        assert.deepEqual(opened, ["done", "running"], content);
        assert.deepEqual(scan(listPath).opened, ["running"], content);
      }

      fs.rmSync(listPath);
      fs.mkdirSync(listPath);
      for (let i = 0; i < 2; i++) assert.deepEqual(scan(listPath).opened, ["done", "running"]);
      assert.deepEqual(fs.readdirSync(root).sort(), ["finished-runs.json", "results", "runs"]);
    });
  });

  it("tolerates another window, the cleanup sweep and a revival in the middle of a scan", () => {
    withFixture(({ runsDir, listPath, statusPath, writeRun, scan, listedRuns }) => {
      for (const id of ["done", "revived", "swept"]) writeRun(id, "complete");
      let interrupted = false;
      const outer = withPatchedFs(
        "lstatSync",
        (lstatSync) =>
          ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
            const stat = lstatSync(file, options);
            if (!interrupted && file === statusPath("swept")) {
              interrupted = true;
              assert.deepEqual(scan(listPath).opened, ["done", "revived", "swept"]);
              fs.rmSync(path.join(runsDir, "swept"), { recursive: true });
              writeRun("revived", "running", { pid: LIVE_PID });
            }
            return stat;
          }) as typeof fsDefault.lstatSync,
        () => scan(listPath),
      );
      assert.equal(interrupted, true);
      assert.deepEqual(outer.ids, ["revived"]);
      assert.deepEqual(listedRuns(), ["done"]);

      const next = scan(listPath);
      assert.deepEqual(next.ids, ["revived"]);
      assert.deepEqual(next.opened, ["revived"]);
    });
  });

  it("drops removed runs and writes no list when nothing has finished", () => {
    withFixture(({ root, runsDir, listPath, writeRun, scan, listedRuns }) => {
      fs.rmdirSync(runsDir);
      assert.deepEqual(scan(listPath).ids, []);
      fs.mkdirSync(runsDir);
      assert.deepEqual(scan(listPath).ids, []);
      writeRun("running", "running", { pid: LIVE_PID });
      assert.deepEqual(scan(listPath).ids, ["running"]);
      assert.deepEqual(fs.readdirSync(root).sort(), ["results", "runs"]);

      writeRun("kept", "complete");
      writeRun("removed", "complete");
      scan(listPath);
      assert.deepEqual(listedRuns(), ["kept", "removed"]);
      const { ino } = fs.statSync(listPath);
      scan(listPath);
      assert.equal(fs.statSync(listPath).ino, ino, "an unchanged list is not rewritten");
      fs.rmSync(path.join(runsDir, "removed"), { recursive: true });
      scan(listPath);
      assert.deepEqual(listedRuns(), ["kept"]);
    });
  });
});
