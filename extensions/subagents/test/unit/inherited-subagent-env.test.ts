import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Runs as a test file of its own: reports what it inherited, and what a helper
// child sees when it is handed the variable on purpose.
const probe = `
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const helper = spawnSync(
  process.execPath,
  [
    "--experimental-strip-types",
    "--import",
    process.env.PROBE_LOADER,
    "--input-type=module",
    "--eval",
    "process.stdout.write(process.env.PI_SUBAGENT_CHILD ?? '')",
  ],
  { encoding: "utf8", env: { ...process.env, PI_SUBAGENT_CHILD: "1" } },
);
fs.writeFileSync(
  process.env.PROBE_RESULT,
  JSON.stringify({
    child: process.env.PI_SUBAGENT_CHILD ?? null,
    plural: process.env.PI_SUBAGENTS_PROBE ?? null,
    tempRoot: process.env.PI_SUBAGENTS_TEMP_ROOT,
    helperChild: helper.stdout,
  }),
);
`;

test("a directly run test file drops inherited subagent variables, but helper children keep theirs", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-env-probe-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const probePath = path.join(root, "probe.test.ts");
  const resultPath = path.join(root, "result.json");
  fs.writeFileSync(probePath, probe);

  const loader = new URL("../support/register-loader.mjs", import.meta.url).href;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_SUBAGENT_CHILD: "1",
    PI_SUBAGENTS_PROBE: "inherited",
    PI_SUBAGENTS_TEMP_ROOT: root,
    PROBE_LOADER: loader,
    PROBE_RESULT: resultPath,
  };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--import", loader, "--test", probePath],
    { encoding: "utf8", env },
  );

  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(resultPath, "utf8")), {
    child: null,
    plural: null,
    tempRoot: root,
    helperChild: "1",
  });
});
