import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";

import { SessionManager } from "@earendil-works/pi-coding-agent";

import { analyzeSubagentSessions, scanSessionFile } from "../scripts/lib/session-analysis.mjs";
import { sessionHeader, telemetryEnvelope, writeFixture } from "./session-analysis-fixtures.mjs";

function forkedRunFixture(t) {
  const timestamp = "2026-01-01T00:00:01.000Z";
  const telemetry = (runId, state, cost) => {
    const envelope = telemetryEnvelope(runId, "async", { outcome: { state } });
    envelope.usage.costUsd = cost;
    envelope.steps[0].usage.costUsd = cost;
    return envelope;
  };
  const completion = (id, parentId, at, state, cost) =>
    JSON.stringify({
      type: "custom_message",
      id,
      parentId,
      timestamp: at,
      customType: "subagent-notify",
      content: "Background task completed",
      details: {
        asyncId: "run-forked",
        status: "completed",
        triggersTurn: false,
        telemetry: telemetry("run-forked", state, cost),
      },
    }) + "\n";
  const original = writeFixture(t, [
    JSON.stringify({ type: "session", version: 3, id: "original", timestamp, cwd: "/workspace" }),
    JSON.stringify({
      type: "message",
      id: "callentry",
      parentId: null,
      timestamp,
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "call", name: "subagent", arguments: { agent: "developer" } },
        ],
      },
    }),
    JSON.stringify({
      type: "message",
      id: "receipt",
      parentId: "callentry",
      timestamp,
      message: {
        role: "toolResult",
        toolCallId: "call",
        toolName: "subagent",
        content: [],
        details: { runId: "run-forked", telemetry: telemetry("run-forked", "running", 1) },
      },
    }),
  ]);
  const fork = SessionManager.forkFrom(original, "/workspace", dirname(original)).getSessionFile();
  const analyze = async (paths) =>
    analyzeSubagentSessions(await Promise.all(paths.map((path) => scanSessionFile(path))));
  const assertCompleted = async (cost) => {
    for (const paths of [
      [original, fork],
      [fork, original],
    ]) {
      const output = await analyze(paths);
      assert.equal(output.runs.length, 1);
      assert.equal(output.runs[0]?.outcome?.state, "completed");
      assert.equal(output.aggregates.usage.costUsd, cost);
      assert.equal(output.coverage.telemetry.recordsObserved, 3);
      assert.equal(output.coverage.telemetry.recordsValid, 3);
      assert.equal(output.coverage.telemetry.recordsDeduplicated, 2);
    }
  };

  return { original, fork, completion, assertCompleted };
}

test("subagent analysis: a later completion in the original survives a forked copy", async (t) => {
  const { original, completion, assertCompleted } = forkedRunFixture(t);
  appendFileSync(
    original,
    completion("completion", "receipt", "2026-01-02T00:00:00.000Z", "completed", 5),
  );
  await assertCompleted(5);
});

test("subagent analysis: newer evidence recorded only in a fork wins", async (t) => {
  const { fork, completion, assertCompleted } = forkedRunFixture(t);
  appendFileSync(
    fork,
    completion("forkonly", "receipt", "2026-01-03T00:00:00.000Z", "completed", 7),
  );
  await assertCompleted(7);
});

test("subagent analysis: every telemetry record in one identified entry counts", async (t) => {
  const filePath = writeFixture(t, [
    sessionHeader("subagent-batch-identity"),
    JSON.stringify({
      type: "custom_message",
      id: "batchentry",
      timestamp: "2026-01-01T00:00:00.000Z",
      customType: "subagent-notify",
      content: "",
      details: {
        schemaVersion: 1,
        kind: "subagent_completion_batch",
        batchId: "batch",
        batchIndex: 0,
        batchCount: 1,
        triggersTurn: false,
        completions: ["run-one", "run-two"].map((runId) => ({
          agent: "code-agent",
          status: "completed",
          telemetry: telemetryEnvelope(runId, "async", { outcome: { state: "completed" } }),
        })),
      },
    }),
  ]);
  const output = analyzeSubagentSessions([await scanSessionFile(filePath)]);
  assert.equal(output.runs.length, 2);
  assert.equal(output.aggregates.usage.costUsd, 0.5);
});
