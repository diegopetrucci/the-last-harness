import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../scripts/run-test-tmpdir-guard.mjs";
import { createSandbox, selfEnding } from "./support/sandbox.mjs";

const runner = "scripts/run-focused-tests.mjs";
const rootFile = "tests/nested/root.test.mjs";
const unitFile = "extensions/subagents/test/unit/sample.test.ts";

function fixture(t) {
  const sandbox = createSandbox(t);
  const cwd = sandbox.makeDir();
  const tmp = sandbox.makeDir();
  const write = (file, body) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), body);
  };
  for (const file of [
    runner,
    "scripts/run-test-tmpdir-guard.mjs",
    "scripts/ci-timing-reporter.mjs",
    "scripts/live-test-reporter.mjs",
    "scripts/run-subagents-tests.mjs",
    "scripts/ci-timings.mjs",
    "scripts/test-concurrency.mjs",
    "tests/support/decoy-home.mjs",
  ]) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    copyFileSync(join(repoRoot, file), join(cwd, file));
  }
  const loader = "extensions/subagents/test/support/register-loader.mjs";
  write(loader, "import " + JSON.stringify(pathToFileURL(join(repoRoot, loader)).href) + ";");
  write("package.json", '{"type":"module"}');
  const env = {
    ...process.env,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    HOME: cwd,
    PI_SESSION_FILE: "ambient",
    PI_SUBAGENT_CHILD: "1",
    PI_SUBAGENTS_TEMP_ROOT: "ambient",
    PI_CODING_AGENT_DIR: join(cwd, "caller"),
    NODE_OPTIONS: "",
  };
  delete env.NODE_TEST_CONTEXT;
  const options = { cwd, env, encoding: "utf8" };
  function run(...args) {
    const result = spawnSync(process.execPath, [runner, ...args], { ...options, timeout: 30000 });
    assert.ifError(result.error);
    assert.deepEqual(
      readdirSync(tmp).filter((name) => name !== "node-compile-cache"),
      [],
    );
    return { status: result.status, output: result.stdout + result.stderr };
  }
  return { sandbox, cwd, write, run, options };
}

test("focus isolates mixed test files, loads TypeScript and counts only matching tests", (t) => {
  const { write, run } = fixture(t);
  write(
    rootFile,
    [
      'import test from "node:test"; import assert from "node:assert/strict";',
      'test("root", () => {',
      "  assert.match(process.env.HOME,/tlh-decoy-home-/);",
      "  assert.equal(process.env.PI_CODING_AGENT_DIR,undefined);",
      "  assert.equal(process.env.PI_SESSION_FILE,undefined);",
      "  assert.equal(process.env.PI_SUBAGENT_CHILD,undefined);",
      "});",
    ].join("\n"),
  );
  write("extensions/subagents/test/unit/value.ts", "export const value: number = 42;");
  write(
    unitFile,
    [
      'import test from "node:test"; import assert from "node:assert/strict";',
      'import {value} from "./value.js";',
      'test("selected unit", () => {',
      "  assert.equal(value,42);",
      "  assert.equal(process.env.PI_SESSION_FILE,undefined);",
      "  assert.equal(process.env.PI_SUBAGENT_CHILD,undefined);",
      "  assert.match(process.env.PI_CODING_AGENT_DIR,/tlh-focus-/);",
      "  assert.match(process.env.PI_SUBAGENTS_TEMP_ROOT,/pi-subagents-test-root-/);",
      "});",
    ].join("\n"),
  );
  write(
    "extensions/subagents/test/unit/unrelated.test.ts",
    'throw Error("unexpected suite discovery");',
  );
  write("tests/unrelated.test.mjs", 'throw Error("unexpected root discovery");');
  const both = run(rootFile, unitFile, "./" + rootFile);
  assert.equal(both.status, 0, both.output);
  assert.match(both.output, /Diagnostic only/);
  assert.match(both.output, /2\/2 selected tests passed/);
  const one = run(rootFile, "--test-name-pattern", "selected unit", unitFile);
  assert.equal(one.status, 0, one.output);
  assert.match(one.output, /1\/1 selected tests passed/);
  const none = run(rootFile, unitFile, "--test-name-pattern=typo");
  assert.equal(none.status, 1, none.output);
  assert.match(none.output, /zero passing tests/);
});

test("focus rejects invalid selections before executing any test", (t) => {
  const { cwd, write, run, options } = fixture(t);
  write(rootFile, 'import {writeFileSync} from "node:fs"; writeFileSync("started","yes");');
  write("elsewhere.test.mjs", "throw Error();");
  symlinkSync(join(cwd, "elsewhere.test.mjs"), join(cwd, "tests/link.test.mjs"));
  for (const args of [
    [],
    [rootFile, "tests/missing.test.mjs"],
    ["tests"],
    ["tests/*.test.mjs"],
    ["tests/link.test.mjs"],
    ["tests/../elsewhere.test.mjs"],
    ["--test-only", rootFile],
    ["--test-name-pattern=", rootFile],
    [rootFile, "--test-name-pattern=x", "--test-name-pattern=y"],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 2, result.output);
  }
  for (const flag of [
    "--test-name-pattern=unexpected",
    "--test-shard=1/2",
    "--test-isolation=none",
  ]) {
    options.env.NODE_OPTIONS = flag;
    const result = run(rootFile);
    assert.equal(result.status, 2, result.output);
    assert.match(result.output, /NODE_OPTIONS/);
  }
  assert.equal(existsSync(join(cwd, "started")), false);
});

test("focus fails on empty files, skips, failures and temp leaks", (t) => {
  const { write, run } = fixture(t);
  for (const [source, reason] of [
    ["", /zero passing tests/],
    ['import test from "node:test"; test.skip("skip",()=>{});', /skipped=1/],
    [
      'import test from "node:test"; test("fails",()=>{throw Error("deliberate failure")});',
      /deliberate failure/,
    ],
    [
      'import {writeFileSync} from "node:fs"; import test from "node:test"; test("leak",()=>writeFileSync(process.env.TMPDIR+"/leak-marker",""));',
      /temp-dir leaks detected[\s\S]*leak-marker/,
    ],
  ]) {
    write(rootFile, source);
    const result = run(rootFile);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, reason);
  }
});

test(
  "focus watch queues an edit during a run and drains the next tree on cancellation",
  { timeout: 45000 },
  async (t) => {
    const { cwd, sandbox, write, options } = fixture(t);
    const first = join(cwd, "first");
    const second = join(cwd, "second");
    const fixtureCode = [
      'import {writeFileSync,existsSync,readFileSync,renameSync} from "node:fs";',
      'import test from "node:test";',
      'import {setTimeout as sleep} from "node:timers/promises";',
      'function ready(name) { writeFileSync("ready.tmp",process.env.TMPDIR); renameSync("ready.tmp",name); }',
    ];
    write(
      rootFile,
      [
        ...fixtureCode,
        'test("first", async()=>{',
        '  ready("first");',
        '  for(let i=0; i<500 && !existsSync("release"); i++) await sleep(20);',
        "});",
      ].join("\n"),
    );
    const child = sandbox.spawnGroup(process.execPath, [runner, "--watch", rootFile], options);
    const done = once(child, "close");
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        output += chunk;
      });
    async function waitFor(file) {
      const deadline = Date.now() + 15000;
      while (!existsSync(file) && child.exitCode === null && Date.now() < deadline) await sleep(25);
      assert.ok(existsSync(file), output);
      return readFileSync(file, "utf8");
    }
    const firstDir = await waitFor(first);
    write(
      rootFile,
      [
        ...fixtureCode,
        'test("second",async()=>{',
        '  if(existsSync(readFileSync("first","utf8"))) throw Error("overlapping runs");',
        '  writeFileSync("pid",String(process.pid));',
        '  ready("second");',
        selfEnding(15000),
        "  await sleep(15000);",
        "});",
      ].join("\n"),
    );
    await sleep(200);
    write("release", "");
    const secondDir = await waitFor(second);
    assert.notEqual(firstDir, secondDir);
    assert.equal(existsSync(firstDir), false);
    const pid = Number(readFileSync(join(cwd, "pid"), "utf8"));
    assert.ok(pid > 1);
    child.kill("SIGTERM");
    assert.deepEqual(await done, [143, null], output);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(existsSync(secondDir), false);
    assert.match(output, /1\/1 selected tests passed/);
  },
);

for (const mode of ["dot", "subagent", "focus"]) {
  test(
    `${mode} reports the failure before later work completes and preserves final diagnostics`,
    { timeout: 30000 },
    async (t) => {
      const { cwd, write, options, sandbox } = fixture(t);
      const subagent = mode === "subagent";
      const file = subagent ? "extensions/subagents/test/e2e/first.test.ts" : rootFile;
      const second = subagent
        ? "extensions/subagents/test/e2e/second.test.ts"
        : "tests/nested/second.test.mjs";
      write(
        file,
        [
          'import {describe, it} from "node:test";',
          'describe("suite", () => it("early case", () => { throw Error("original diagnostic"); }));',
        ].join("\n"),
      );
      // The second file can only finish successfully if we see the live diagnostic.
      write(
        second,
        [
          'import {existsSync, writeFileSync} from "node:fs";',
          'import {setTimeout as sleep} from "node:timers/promises";',
          'import test from "node:test";',
          'test("later work", async () => {',
          '  for (let i=0; i<500 && !existsSync("release"); i++) await sleep(20);',
          '  if (existsSync("release")) writeFileSync("finished", "yes");',
          "});",
        ].join("\n"),
      );
      const args = {
        dot: [
          "--input-type=module",
          "-e",
          `
        import {runWithTmpdirGuard} from "./scripts/run-test-tmpdir-guard.mjs";
        process.exitCode = await runWithTmpdirGuard({dot:true, skipSubagentSuites:true});
      `,
        ],
        subagent: ["scripts/run-subagents-tests.mjs", "e2e"],
        focus: [runner, file, second],
      };
      options.env.TLH_TEST_CONCURRENCY = "1";
      const child = sandbox.spawnGroup(process.execPath, args[mode], options);
      const done = once(child, "close");
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        if (stderr.includes(`npm run test:focus -- ${file}`)) write("release", "");
      });
      const result = await done;
      assert.deepEqual(result, [1, null], stdout + stderr);
      assert.equal(existsSync(join(cwd, "finished")), true, stdout + stderr);
      assert.match(stderr, /\[tlh\] FAIL \+\d+\.\d+s .*"early case"/);
      assert.equal(stderr.match(/\[tlh\] FAIL/g)?.length, 1, stderr);
      assert.match(stdout + stderr, /original diagnostic/);
      if (mode !== "dot") assert.match(stdout, /# tests 2\b/);
    },
  );
}
