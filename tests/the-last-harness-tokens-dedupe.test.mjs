import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { analyzeSessionEntries } = await jiti.import(
  "../extensions/the-last-harness/tokens-analyzer.ts",
);

const CHILD_USAGE = {
  input: 100,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 120,
  cost: { total: 0.5 },
};
const PRIMARY_USAGE = {
  ...CHILD_USAGE,
  input: 10,
  output: 5,
  totalTokens: 15,
  cost: { total: 0.1 },
};

const resultsView = () => [
  {
    agent: "worker",
    task: "synthetic task",
    exitCode: 0,
    usage: { ...CHILD_USAGE, turns: 1 },
    model: "m-child",
    artifactPaths: {},
    sessionFile: "/tmp/synthetic/child.jsonl",
    toolCalls: [],
  },
];
const telemetryView = () => ({
  schemaVersion: 1,
  run: { runId: "run-1", mode: "single", agent: "worker" },
  steps: [
    {
      index: 0,
      agent: "worker",
      model: "m-child",
      usage: { ...CHILD_USAGE, turns: 1 },
      activity: {},
      timing: {},
      outcome: {},
    },
  ],
  usage: { ...CHILD_USAGE, turns: 1 },
  timing: {},
  outcome: {},
  provenance: {},
  controls: {},
});

function analyze(details, extra = []) {
  return analyzeSessionEntries(
    [
      {
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: "2026-05-01T10:00:00Z",
        message: {
          role: "assistant",
          provider: "p",
          model: "m",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "tc1", name: "subagent", arguments: {} }],
          usage: PRIMARY_USAGE,
        },
      },
      {
        type: "message",
        id: "r1",
        parentId: "a1",
        timestamp: "2026-05-01T10:00:05Z",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "subagent",
          isError: false,
          content: [{ type: "text", text: "ok" }],
          details,
        },
      },
      ...extra,
    ],
    {},
  );
}

for (const [name, details] of [
  ["results + telemetry", { results: resultsView(), telemetry: telemetryView() }],
  ["results only", { results: resultsView() }],
  ["telemetry only", { telemetry: telemetryView() }],
]) {
  test(`subagent usage is counted once for ${name}`, () => {
    const report = analyze(details);
    assert.equal(report.totals.subagents.totalTokens, 120);
    assert.equal(report.totals.subagents.costUsd, 0.5);
  });
}

test("compaction and branch_summary usage is non-turn primary spend", () => {
  const base = analyze({ results: resultsView() });
  const report = analyze({ results: resultsView() }, [
    {
      type: "compaction",
      id: "c1",
      parentId: "r1",
      timestamp: "2026-05-01T10:01:00Z",
      summary: "s",
      usage: CHILD_USAGE,
    },
    {
      type: "branch_summary",
      id: "b1",
      parentId: "c1",
      timestamp: "2026-05-01T10:02:00Z",
      summary: "s",
      usage: CHILD_USAGE,
    },
  ]);
  assert.equal(report.totals.primary.totalTokens, base.totals.primary.totalTokens + 240);
  assert.equal(report.totals.combined.totalTokens, base.totals.combined.totalTokens + 240);
  assert.equal(report.totals.primary.turns, base.totals.primary.turns);
  assert.equal(report.totals.primary.assistantMessages, base.totals.primary.assistantMessages);
  // Summary spend gets its own non-turn bucket; primary totals are unchanged.
  assert.equal(report.primaryAssistant.summaryUsage.totalTokens, 240);
  assert.equal(report.primaryAssistant.summaryUsage.costUsd, 1);
  assert.equal(report.primaryAssistant.summaryUsage.turns, 0);
  assert.equal(report.primaryAssistant.summaryUsage.assistantMessages, 0);
  assert.equal(report.primaryAssistant.cacheWarmUsage.totalTokens, 0);
  assert.equal(base.primaryAssistant.summaryUsage.totalTokens, 0);
});

// ---------------------------------------------------------------------------
// Nested Pi-recorded usage (issue #965)
// ---------------------------------------------------------------------------

const piUsage = (input, output, cost) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input + output,
  cost: { input: cost / 2, output: cost / 2, cacheRead: 0, cacheWrite: 0, total: cost },
});

const assistantA1 = () => ({
  type: "message",
  id: "a1",
  parentId: null,
  timestamp: "2026-05-01T10:00:00Z",
  message: {
    role: "assistant",
    provider: "p",
    model: "m",
    stopReason: "stop",
    content: [],
    usage: PRIMARY_USAGE,
  },
});

const usageEntry = (id, extra) => ({
  type: "usage",
  id,
  parentId: "a1",
  timestamp: "2026-05-01T10:00:02Z",
  provider: "prov",
  model: "mod",
  usage: piUsage(40, 10, 0.2),
  ...extra,
});

const nestedToolResult = (id, extraMessage) => ({
  type: "message",
  id,
  parentId: "a1",
  timestamp: "2026-05-01T10:00:05Z",
  message: {
    role: "toolResult",
    toolCallId: `${id}-call`,
    toolName: "oracle",
    isError: false,
    content: [{ type: "text", text: "ok" }],
    usage: piUsage(200, 50, 1),
    details: {
      modelRef: "x/y",
      provider: "x",
      modelId: "y",
      thinkingLevel: "high",
      usage: piUsage(200, 50, 1),
      stderr: "",
      exitCode: 0,
      durationMs: 5,
      cwd: "/tmp/x",
    },
    ...extraMessage,
  },
});

test("non-cache_warm usage entry counts as nested, not primary or cache-miss", () => {
  const baseline = analyzeSessionEntries([assistantA1()], {});
  const analysis = analyzeSessionEntries(
    [assistantA1(), usageEntry("u1", { kind: "subagent", note: "scout run" })],
    {},
  );
  assert.deepEqual(analysis.totals.primary, baseline.totals.primary);
  assert.deepEqual(analysis.cacheMisses, baseline.cacheMisses);
  assert.equal(analysis.totals.nested.totalTokens, 50);
  assert.equal(analysis.totals.nested.costUsd, 0.2);
  assert.equal(analysis.totals.nested.turns, 0);
  assert.equal(analysis.totals.nested.assistantMessages, 0);
  assert.equal(analysis.totals.combined.totalTokens, baseline.totals.primary.totalTokens + 50);
  assert.equal(analysis.totals.combined.turns, 1);
  assert.equal(analysis.primaryAssistant.cacheWarmRequestCount, 0);
  assert.deepEqual(
    analysis.nested.usageEntries.map((g) => [g.label, g.count]),
    [["subagent: scout run", 1]],
  );
  assert.equal(analysis.nested.models.length, 1);
  assert.equal(analysis.nested.models[0].provider, "prov");
  assert.equal(analysis.nested.models[0].modelId, "mod");
  assert.equal(analysis.nested.models[0].source, "nested");
  assert.equal(analysis.primaryAssistant.models.length, 1);
});

test("long multiline kind/note labels are single-line and capped at 80 chars", () => {
  const analysis = analyzeSessionEntries(
    [assistantA1(), usageEntry("u1", { kind: "k\nind", note: `line1\n${"x".repeat(300)}` })],
    {},
  );
  const [group] = analysis.nested.usageEntries;
  assert.ok(!/[\r\n]/.test(group.label));
  assert.ok(group.label.length <= 80);
  assert.ok(group.label.startsWith("k ind: line1 xxx"));
});

test("tool result with top-level usage and no run signals counts as nested by tool name", () => {
  const analysis = analyzeSessionEntries(
    [assistantA1(), nestedToolResult("r1"), nestedToolResult("r2", { isError: true })],
    {},
  );
  assert.equal(analysis.subagents.runCount, 0);
  assert.equal(analysis.totals.nested.totalTokens, 500);
  assert.equal(analysis.totals.nested.turns, 0);
  assert.deepEqual(
    analysis.nested.toolResults.map((g) => [g.label, g.count]),
    [["oracle", 2]],
  );
  assert.equal(analysis.nested.models.length, 0);
  assert.equal(analysis.totals.combined.totalTokens, 15 + 500);
});

test("tool result with top-level usage and discovered runs spends once via nested", () => {
  const analysis = analyzeSessionEntries(
    [
      assistantA1(),
      nestedToolResult("r1", {
        toolName: "subagent",
        details: { results: resultsView(), telemetry: telemetryView() },
      }),
    ],
    {},
  );
  assert.equal(analysis.subagents.runCount, 1);
  assert.equal(analysis.subagents.runs[0].usageCountedIn, "tool-result");
  assert.equal(analysis.subagents.usage.totalTokens, 0);
  assert.equal(analysis.subagents.models.length, 0);
  assert.equal(analysis.subagents.byAgent.length, 0);
  assert.equal(analysis.totals.nested.totalTokens, 250);
  assert.equal(analysis.totals.combined.totalTokens, 15 + 250);
});

test("runs from tool results without top-level usage still count as subagent usage", () => {
  const analysis = analyze({ results: resultsView() });
  assert.equal(analysis.subagents.runs[0].usageCountedIn, undefined);
  assert.equal(analysis.subagents.usage.totalTokens, 120);
  assert.equal(analysis.totals.nested.totalTokens, 0);
});
