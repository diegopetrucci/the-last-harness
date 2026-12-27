import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createSandbox, runningInGroup, selfEnding } from "./support/sandbox.mjs";

const skip = process.platform === "win32" && "POSIX process groups";
const HELPER = new URL("support/sandbox.mjs", import.meta.url).href;

// Ignores polite signals and keeps its folder from being removed.
const BUSY = `
  process.on("SIGINT", () => {}).on("SIGTERM", () => {});
  ${selfEnding(30_000)}
  let next = 0;
  const busy = process.cwd() + "/busy/";
  setInterval(() => fs.mkdirSync(busy + (next++ % 100), { recursive: true }), 5);
  console.log("ready");
`;

/** Lets a test go wrong in a process of its own while two busy processes run in one group. */
function runFailingTest(t, body, timeout = 60_000) {
  const tmp = createSandbox(t).makeDir();
  const record = join(tmp, "group");
  const file = join(tmp, "failing.mjs");
  writeFileSync(
    file,
    `
      import assert from "node:assert/strict";
      import { once } from "node:events";
      import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
      import test from "node:test";
      import { createSandbox } from ${JSON.stringify(HELPER)};

      test("goes wrong", { timeout: ${timeout} }, async (t) => {
        const sandbox = createSandbox(t);
        const dir = sandbox.makeDir();
        const pair = ["-c", '"$0" -e "$1" & exec "$0" -e "$1"', process.execPath];
        const stdio = ["ignore", "pipe", "inherit"];
        const child = sandbox.spawnGroup("bash", [...pair, ${JSON.stringify(BUSY)}], { cwd: dir, stdio });
        writeFileSync(${JSON.stringify(record)}, String(child.pid));
        await once(child.stdout, "data");
        ${body}
      });
    `,
  );
  const env = { ...process.env, TMPDIR: tmp };
  delete env.NODE_TEST_CONTEXT;
  const { status, stdout } = spawnSync(process.execPath, ["--test-reporter=dot", file], {
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  return {
    status,
    output: stdout,
    running: runningInGroup(Number(readFileSync(record, "utf8"))),
    dirs: readdirSync(tmp)
      .filter((name) => name.startsWith("tlh-sandbox-"))
      .map((name) => join(tmp, name)),
  };
}

for (const [what, message, body, timeout] of [
  ["a failed assertion", /on purpose/, `assert.fail("on purpose");`],
  [
    "an error in a callback",
    /on purpose/,
    `setTimeout(() => { throw new Error("on purpose"); }); await new Promise(() => {});`,
  ],
  [
    "a timeout, although the test goes on",
    /timed out/,
    `await new Promise((resolve) => setTimeout(resolve, 1_500)); sandbox.makeDir();`,
    1_000,
  ],
]) {
  test(`no process and no folder is left after ${what}`, { skip }, (t) => {
    const result = runFailingTest(t, body, timeout);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, message);
    assert.deepEqual(result.running, []);
    assert.deepEqual(result.dirs, []);
  });
}

test(
  "a cleanup that fails is reported, even if the test has already failed",
  { skip: skip || (process.getuid() === 0 && "root may remove everything") },
  (t) => {
    const result = runFailingTest(
      t,
      `
        mkdirSync(dir + "/locked/folder", { recursive: true });
        chmodSync(dir + "/locked", 0o500);
        assert.fail("on purpose");
      `,
    );
    assert.equal(result.dirs.length, 1);
    chmodSync(join(result.dirs[0], "locked"), 0o700);
    assert.match(result.output, /on purpose/);
    assert.match(result.output, /cleanup failed in .*(EACCES|EPERM|ENOTEMPTY)/s);
    assert.deepEqual(result.running, []);
  },
);
