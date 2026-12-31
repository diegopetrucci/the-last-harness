import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { main, planChangedTests } from "../scripts/run-changed-tests.mjs";
import { makeTempDir } from "./test-fixture-helpers.mjs";

const unit = "extensions/subagents/test/unit/zz-leaf.test.ts";
const helper = "extensions/subagents/test/support/zz-helper.ts";
const root = "tests/nested/zz-root.test.mjs";
const child = "tests/support/zz-child.mjs";
const runtime = "extensions/shared/zz-module.ts";
const mirror = "extensions/shared/zz-module.js";

function fixture(t, paths, extra = {}) {
  const cwd = makeTempDir("tlh-changed-tests-", t);
  const files = {
    [unit]: 'import "../support/zz-helper.js";',
    [helper]: 'export * from "./zz-cycle.ts";',
    "extensions/subagents/test/support/zz-cycle.ts": 'import "./zz-helper.ts";',
    [root]: 'spawn(node, [join(dir, "zz-child.mjs")]);',
    [child]: 'await import("../../extensions/shared/zz-module.js");',
    [runtime]: "export const x = 1;",
    [mirror]: "export const x = 1;",
    "tests/zz-jiti.test.mjs": 'await jiti.import("../extensions/shared/zz-module.ts");',
    "tests/zz-unrelated.test.mjs": 'import "./support/other-zz-child.mjs";',
    ...extra,
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }
  const output = [];
  return {
    cwd,
    listChanged: () => paths,
    log: (line) => output.push(line),
    output,
    run: assert.fail,
    runFocus: assert.fail,
    runFull: assert.fail,
  };
}

test("direct files, spawned children and cyclic TS helpers reach the guarded runner once", async (t) => {
  const options = fixture(t, [unit, helper, child, root]);
  const status = await main([], {
    ...options,
    runFocus(files) {
      assert.deepEqual(files, [unit, root]);
      return 7;
    },
  });
  assert.equal(status, 7);
  const plan = planChangedTests({
    ...options,
    listChanged: () => [child, "extensions/subagents/test/support/zz-cycle.ts"],
  });
  assert.deepEqual(plan.selected.get(root), [child, root]);
  assert.deepEqual(plan.selected.get(unit), [
    "extensions/subagents/test/support/zz-cycle.ts",
    helper,
    helper.replace(".ts", ".js"),
    unit,
  ]);
});

test("print explains Jiti, mirror, indirect subprocess and discovery paths without executing anything", async (t) => {
  const scanner = "tests/package-runtime-smoke.test.mjs";
  const options = fixture(t, [runtime], { [scanner]: "" });
  assert.equal(await main(["--print"], options), 0);
  assert.deepEqual(
    options.output.slice(2).map((line) => line.trim()),
    [
      [runtime, mirror, child, root].join(" -> "),
      [runtime, "directory scan", scanner].join(" -> "),
      [runtime, "tests/zz-jiti.test.mjs"].join(" -> "),
    ],
  );
  assert.match(options.output[1], /check:runtime/);
  assert.deepEqual(
    planChangedTests({ ...options, listChanged: () => [mirror] }).selected.get(
      "tests/zz-jiti.test.mjs",
    ),
    [mirror, runtime, "tests/zz-jiti.test.mjs"],
  );
});

test("generated freshness is mandatory before runtime diagnostics", async (t) => {
  const options = fixture(t, [mirror]);
  assert.equal(
    await main([], {
      ...options,
      run(argv) {
        assert.deepEqual(argv, ["npm", "run", "check:runtime"]);
        return 8;
      },
    }),
    8,
  );
  const calls = [];
  assert.equal(
    await main([], {
      ...options,
      run() {
        calls.push("checked");
        return 0;
      },
      runFocus(files) {
        calls.push(...files);
        return 0;
      },
    }),
    0,
  );
  assert.deepEqual(calls, ["checked", root, "tests/zz-jiti.test.mjs"]);
});

test("a single unknown input overrides a known test, including unreferenced helpers and deletes", async (t) => {
  const orphan = "tests/support/zz-orphan.mjs";
  const options = fixture(t, [], {
    [orphan]: "",
    "tests/the-last-harness-bundled-model-default-restatement.test.mjs": "",
  });
  for (const path of [
    orphan,
    "tests/zz-gone.mjs",
    "extensions/subagents/test/support/ts-loader.mjs",
    "tests/support/decoy-home.mjs",
    "scripts/run-subagents-tests.mjs",
    "tsconfig.json",
    "config/zz.json",
    "agents/zz.md",
    "skills/zz/SKILL.md",
    "prompts/zz.md",
    "install.sh",
  ]) {
    const plan = planChangedTests({ ...options, listChanged: () => [unit, path] });
    assert.equal(plan.mode, "full", path);
    assert.ok(plan.reason.includes(path));
  }
  assert.equal(await main(["--print"], options), 0);
  assert.match(options.output.at(-1), /Full validation.*no changed files/);
  assert.equal(
    await main([], {
      ...options,
      listChanged() {
        throw new Error("no merge base");
      },
      runFull: () => 6,
    }),
    6,
  );
  assert.match(options.output.at(-1), /no merge base/);
  await assert.rejects(main(["--prnit"], options), /Unknown option/);
});

test("docs reuse the existing selector, including root tests alongside subagent changes", async (t) => {
  const guide = "docs/zz-changed-guide.md";
  const reader = "tests/zz-reads-guide.test.mjs";
  const options = fixture(t, [guide], { [reader]: 'readFileSync("docs/zz-changed-guide.md");' });
  assert.equal(await main(["--print"], options), 0);
  assert.match(options.output.at(-1), /Docs only/);
  assert.equal(
    await main([], {
      ...options,
      run(argv) {
        assert.deepEqual(argv, ["npm", "run", "validate:changed"]);
        return 3;
      },
    }),
    3,
  );
  const mixed = planChangedTests({ ...options, listChanged: () => [guide, unit] });
  assert.deepEqual([...mixed.selected.keys()].sort(), [unit, reader]);
  assert.equal(
    planChangedTests({ ...options, listChanged: () => ["docs/zz-check.sh"] }).mode,
    "full",
  );
});
