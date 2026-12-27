import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const STOP_TIMEOUT_MS = 10_000;

/** The processes of a group that still run. Exited ones that nobody collected yet don't count. */
export function runningInGroup(group) {
  const { error, status, stdout, stderr } = spawnSync(
    "ps",
    ["-A", "-o", "pgid=,pid=,stat=,comm="],
    { encoding: "utf8" },
  );
  if (status !== 0) throw new Error(`cannot list processes: ${error ?? stderr}`);
  return stdout.split("\n").filter((line) => {
    const [pgid, , state] = line.trim().split(/\s+/);
    return Number(pgid) === group && !state.startsWith("Z");
  });
}

async function stopGroup(group) {
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  for (let quiet = 0; quiet < 2;) {
    let refusal;
    try {
      process.kill(-group, "SIGKILL");
    } catch (error) {
      if (error.code === "ESRCH") return;
      // macOS answers EPERM when only exited processes are left.
      refusal = error;
    }
    const running = runningInGroup(group);
    // One list alone can miss a process that is just being created.
    quiet = running.length === 0 ? quiet + 1 : 0;
    if (running.length > 0 && Date.now() > deadline) {
      throw new Error(`process group ${group} still runs:\n${running.join("\n")}`, {
        cause: refusal,
      });
    }
    await sleep(20);
  }
}

/**
 * Code for a Node process that a test leaves running. It ends after `ms`, or as soon as this test
 * process is gone, even if that was killed and could not clean up.
 */
export function selfEnding(ms) {
  return `
    setTimeout(() => process.exit(), ${ms});
    setInterval(() => process.kill(${process.pid}, 0), 50); // Throws once that process is gone.
  `;
}

/**
 * Directories and process groups of one test. However the test ends, its groups are killed first,
 * and the directories are removed only when none of those processes runs any more.
 *
 * Nothing here runs if the test process itself is killed. A process that a test leaves running must
 * therefore also end by itself: see `selfEnding`, or use a short `sleep`.
 */
export function createSandbox(t) {
  const dirs = [];
  const groups = new Set();
  let over = false;

  // A test that timed out goes on in the background.
  const assertNotOver = () => {
    if (over) throw new Error("the test is over and its sandbox is gone");
  };
  const stop = async (group) => {
    if (!groups.has(group)) throw new Error(`process group ${group} was not started here`);
    await stopGroup(group);
    groups.delete(group);
  };

  // One hook for everything: node:test skips the remaining hooks when one of them throws.
  t.after(async () => {
    over = true;
    const errors = [];
    for (const group of groups) {
      await stop(group).catch((error) => errors.push(error));
    }
    for (const dir of errors.length === 0 ? dirs : []) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 0) return;
    const message = `cleanup failed in ${dirs.join(", ")}`;
    if (!t.error) throw new AggregateError(errors, message);
    // node:test ignores what a hook throws if the test has already failed.
    t.error.cause = new AggregateError([t.error.cause, ...errors], `test and ${message}`);
  });

  return {
    makeDir() {
      assertNotOver();
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "tlh-sandbox-")));
      dirs.push(dir);
      return dir;
    },
    /** Like `spawn`, but in a process group of its own, whose number is the child's pid. */
    spawnGroup(command, args, options) {
      assertNotOver();
      const child = spawn(command, args, { ...options, detached: true });
      if (child.pid) groups.add(child.pid);
      return child;
    },
    stop,
  };
}
