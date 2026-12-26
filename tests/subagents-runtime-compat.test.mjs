import assert from "node:assert/strict";
import { basename } from "node:path";
import test from "node:test";

import { buildPiArgs } from "../extensions/subagents/src/runs/shared/pi-args.js";

test("generated child Pi arguments select generated JavaScript runtime extensions", () => {
  const { args } = buildPiArgs({
    baseArgs: [],
    task: "child path smoke",
    sessionEnabled: false,
    inheritProjectContext: false,
    inheritSkills: false,
    tools: ["subagent"],
  });
  const paths = args.filter((_, index) => args[index - 1] === "--extension");
  assert.deepEqual(
    paths.map((path) => basename(path)),
    ["subagent-prompt-runtime.js"],
  );
});
