import assert from "node:assert/strict";
import { test } from "node:test";
import { SUBAGENT_ACTIONS } from "../extensions/subagents/src/shared/types.js";
import { SAFE_SUBAGENT_ACTIONS } from "../extensions/the-last-harness-subagent-safety.mjs";
import { SUBAGENT_ACTIONS as analyzed } from "../scripts/lib/subagent-analysis-parser.mjs";
test("primary permissions and offline recognition stay aligned with reviewed actions", () => {
  const approved = new Set(["list", "get", "status", "interrupt", "resume", "steer", "doctor"]);
  assert.deepEqual(new Set(SAFE_SUBAGENT_ACTIONS), approved);
  assert.deepEqual(new Set(SUBAGENT_ACTIONS), approved);
  assert.deepEqual(analyzed, approved);
});
