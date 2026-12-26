import assert from "node:assert/strict";
import test from "node:test";
import {
  appendRecentProgressItem,
  appendRecentStepOutput,
  appendRecentTool,
  RECENT_PROGRESS_ITEM_LIMIT,
  type RecentTool,
} from "../../src/shared/recent-progress.ts";

test("recent progress storage keeps the newest 50 exact tool records", () => {
  const retained: Array<{ tool: string; args: string; endMs: number }> = [];
  const records = Array.from({ length: RECENT_PROGRESS_ITEM_LIMIT + 25 }, (_, index) => ({
    tool: `tool-${index}`,
    args: `--exact-${index}=${"argument-value-".repeat(200)}tail-${index}`,
    endMs: index,
  }));

  for (const record of records) appendRecentProgressItem(retained, record);

  assert.equal(retained.length, RECENT_PROGRESS_ITEM_LIMIT);
  assert.strictEqual(retained[0], records[25]);
  assert.strictEqual(retained.at(-1), records.at(-1));
  assert.equal(retained[0]?.args, records[25]?.args);
  assert.equal(retained.at(-1)?.args, records.at(-1)?.args);
});

test("recent output skips blank lines without trimming retained lines", () => {
  const step: { recentOutput?: string[] } = {};
  appendRecentStepOutput(step, ["  "]);
  assert.deepEqual(step, {});
  const lines = Array.from({ length: RECENT_PROGRESS_ITEM_LIMIT }, (_, i) => " " + i + " ");
  appendRecentStepOutput(step, ["older", ...lines, ""]);
  assert.deepEqual(step.recentOutput, lines);
});

test("the newest three tools share five lines of output, newest first", () => {
  const tools: RecentTool[] = [];
  const finish = (args: string, output: string) => {
    appendRecentTool(tools, { tool: "bash", args, endMs: 1 }, output);
    return tools.map((tool) => tool.output);
  };

  assert.deepEqual(finish("a", "1\n2\n\n3\n  \n4\n5\n6\n"), [["2", "3", "4", "5", "6"]]);
  assert.deepEqual(finish("b", "7\n8"), [
    ["4", "5", "6"],
    ["7", "8"],
  ]);
  assert.deepEqual(finish("c", "\n"), [["4", "5", "6"], ["7", "8"], undefined]);
  assert.deepEqual(finish("d", "9"), [undefined, ["7", "8"], undefined, ["9"]]);
});

test("very long lines are cut before they are stored", () => {
  const tools: RecentTool[] = [];
  const output = Array.from({ length: 20 }, () => "🙂".repeat(22_500)).join("\n");
  appendRecentTool(tools, { tool: "bash", args: "cat data.json", endMs: 1 }, output);

  assert.equal(tools[0]?.output?.length, 5);
  for (const line of tools[0]?.output ?? []) {
    assert.ok(line.length <= 400);
    assert.ok(line.endsWith("🙂…"));
  }
});
