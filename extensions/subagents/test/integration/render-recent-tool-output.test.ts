import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { createPlainTheme } from "../support/themes.ts";
import { appendRecentTool, type RecentTool } from "../../src/shared/recent-progress.ts";
import type { AgentProgress, AsyncJobState } from "../../src/shared/types.ts";
import { buildWidgetLines, renderSubagentResult } from "../../src/tui/render.ts";

const theme = createPlainTheme();
const width = 140;

const recentTools: RecentTool[] = [];
appendRecentTool(
  recentTools,
  { tool: "bash", args: "npm test", endMs: 1 },
  "ok\n42 tests passed\n",
);
appendRecentTool(
  recentTools,
  { tool: "bash", args: "cat bundle.js", endMs: 2 },
  "x".repeat(45_000),
);

function card(agents: string[], expanded: boolean): readonly string[] {
  const results = agents.map((agent, index) => {
    const progress: AgentProgress = {
      index,
      agent,
      status: "running",
      task: "Check the build.",
      recentTools,
      recentOutput: [],
      toolCount: 2,
      tokens: 0,
      durationMs: 1,
    };
    return {
      agent,
      task: progress.task,
      exitCode: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
      progress,
    };
  });
  return renderSubagentResult(
    {
      content: [{ type: "text", text: "running" }],
      details: {
        mode: agents.length > 1 ? "parallel" : "single",
        totalSteps: agents.length,
        results,
      },
    },
    { expanded },
    theme,
  ).render(width);
}

function widget(expanded: boolean): string[] {
  const job: AsyncJobState = {
    asyncId: "detached",
    asyncDir: "/tmp/detached",
    status: "running",
    mode: "single",
    agents: ["developer"],
    stepsTotal: 1,
    updatedAt: 3,
    steps: [{ index: 0, agent: "developer", status: "running", recentTools, recentOutput: [] }],
  };
  return buildWidgetLines([job], theme, width, expanded);
}

describe("output of finished commands", () => {
  const displays: Array<[string, number, (expanded: boolean) => readonly string[]]> = [
    ["single card", 1, (expanded) => card(["developer"], expanded)],
    ["parallel card", 2, (expanded) => card(["developer", "reviewer"], expanded)],
    ["detached widget", 1, widget],
  ];
  for (const [name, subagents, render] of displays) {
    it(`sits below its command in the expanded ${name}, one row per line`, () => {
      const rows = render(true).map((row) => stripTerminalSequences(row).trimEnd());
      const starts = rows.flatMap((row, index) => (row.endsWith("bash: npm test") ? [index] : []));
      assert.equal(starts.length, subagents);
      for (const start of starts) {
        const indent = rows[start]!.indexOf("bash");
        const block = rows.slice(start, start + 5).map((row) => row.slice(indent));
        assert.deepEqual(block.slice(0, 4), [
          "bash: npm test",
          "  ok",
          "  42 tests passed",
          "bash: cat bundle.js",
        ]);
        assert.match(block[4]!, /^ {2}x{80,}…$/);
      }
      assert.equal(rows.filter((row) => row.includes("42 tests passed")).length, subagents);
      assert.equal(rows.filter((row) => row.includes("xxxx")).length, subagents);
    });

    it(`stays out of the collapsed ${name}`, () => {
      assert.doesNotMatch(render(false).join("\n"), /42 tests passed|xxxx/);
    });
  }
});
