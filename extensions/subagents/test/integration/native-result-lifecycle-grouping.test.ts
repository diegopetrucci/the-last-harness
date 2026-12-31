/** Native result grouping coverage. */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import type { MockPi } from "../support/helpers.ts";
import { createMockPi, createTempDir, makeAgent, removeTempDir } from "../support/helpers.ts";
import { makeMinimalCtx } from "../support/sdk-fixtures.ts";
import {
  makeNativeResultLifecycleExecutor,
  type NativeExecutorOptions,
} from "../support/native-result-lifecycle-fixtures.ts";

describe("native result grouping", () => {
  let tempDir: string;
  let mockPi: MockPi;

  before(() => {
    mockPi = createMockPi();
    mockPi.install();
  });

  after(() => {
    mockPi.uninstall();
  });

  beforeEach(() => {
    tempDir = createTempDir("pi-subagent-native-result-");
    mockPi.reset();
  });

  afterEach(() => {
    removeTempDir(tempDir);
  });

  function makeExecutor(options: NativeExecutorOptions = {}) {
    return makeNativeResultLifecycleExecutor(tempDir, options);
  }

  it("single awaited runs return one native grouped result", async () => {
    mockPi.onCall({ output: "Full child output from worker" });
    const { executor } = makeExecutor();

    const result = await executor.execute(
      "single-native",
      { agent: "worker", task: "Summarize feature status" },
      new AbortController().signal,
      undefined,
      makeMinimalCtx(tempDir),
    );
    assert.match(result.content[0]?.text ?? "", /^subagent results/m);
    assert.match(result.content[0]?.text ?? "", /Mode: single/);
    assert.match(result.content[0]?.text ?? "", /Status: completed/);
    assert.match(result.content[0]?.text ?? "", /Children: 1 completed/);
    assert.match(result.content[0]?.text ?? "", /1\/1\. worker — completed/);
    assert.match(result.content[0]?.text ?? "", /Summary:\nFull child output from worker/);
    assert.equal(
      (result.content[0]?.text ?? "").match(/Full child output from worker/g)?.length ?? 0,
      1,
    );
    assert.equal(result.details?.results?.[0]?.finalOutput, "Full child output from worker");
  });

  it("public artifacts:false disables child artifacts but keeps file-only output and sessions", async () => {
    const outputPath = path.join(tempDir, "artifacts-disabled-report.md");
    const parentSessionFile = path.join(tempDir, "parent", "session.jsonl");
    const childArtifactsDir = path.join(path.dirname(parentSessionFile), "subagent-artifacts");
    const ctx = makeMinimalCtx(tempDir);
    ctx.sessionManager.getSessionFile = () => parentSessionFile;
    mockPi.onCall({ output: "saved output with artifacts disabled" });
    const { executor } = makeExecutor();

    const result = await executor.execute(
      "single-artifacts-disabled",
      {
        agent: "worker",
        task: "Write the report",
        artifacts: false,
        output: outputPath,
        outputMode: "file-only",
      },
      new AbortController().signal,
      undefined,
      ctx,
    );

    const child = result.details?.results?.[0];
    assert.equal(result.isError, undefined);
    assert.equal(child?.artifactPaths, undefined);
    assert.equal(fs.existsSync(childArtifactsDir), false);
    assert.equal(child?.outputMode, "file-only");
    assert.equal(child?.savedOutputPath, outputPath);
    assert.equal(fs.readFileSync(outputPath, "utf8"), "saved output with artifacts disabled");
    assert.ok(child?.sessionFile, "expected canonical child session path");
    assert.equal(path.basename(child.sessionFile), "session.jsonl");
    assert.equal(path.basename(path.dirname(child.sessionFile)), "run-0");
    assert.ok(fs.existsSync(child.sessionFile), "expected persisted canonical child session file");
  });

  it("native single runs always use the grouped result", async () => {
    mockPi.onCall({ output: "Legacy awaited output" });
    const { executor } = makeExecutor();

    const result = await executor.execute(
      "single-native-default",
      { agent: "worker", task: "Summarize feature" },
      new AbortController().signal,
      undefined,
      makeMinimalCtx(tempDir),
    );
    assert.match(result.content[0]?.text ?? "", /Mode: single/);
    assert.match(result.content[0]?.text ?? "", /Summary:\nLegacy awaited output/);
  });

  it("native awaited results return without external delivery", async () => {
    mockPi.onCall({ output: "Unacknowledged awaited output" });
    const { executor } = makeExecutor();

    const result = await executor.execute(
      "single-no-ack",
      { agent: "worker", task: "Summarize feature" },
      new AbortController().signal,
      undefined,
      makeMinimalCtx(tempDir),
    );
    assert.match(result.content[0]?.text ?? "", /Summary:\nUnacknowledged awaited output/);
  });

  it("native awaited results are independent of external extension files", async () => {
    mockPi.onCall({ output: "No external extension awaited output" });
    const { executor } = makeExecutor();

    const result = await executor.execute(
      "single-no-package",
      { agent: "worker", task: "Summarize feature" },
      new AbortController().signal,
      undefined,
      makeMinimalCtx(tempDir),
    );
    assert.match(result.content[0]?.text ?? "", /Summary:\nNo external extension awaited output/);
  });

  it("native awaited summaries honor maxOutput truncation without discarding full structured output", async () => {
    const fullOutput = `first visible line\n${"second hidden line".repeat(700)}\nthird hidden line`;
    mockPi.onCall({ output: fullOutput });
    const { executor } = makeExecutor();

    const result = await executor.execute(
      "single-truncated",
      { agent: "worker", task: "Summarize lines", maxOutput: { lines: 1, bytes: 100 } },
      new AbortController().signal,
      undefined,
      makeMinimalCtx(tempDir),
    );

    const text = result.content[0]?.text ?? "";
    assert.match(text, /\[TRUNCATED: showing first 1 of \d+ lines/);
    assert.doesNotMatch(text, /second hidden line/);
    assert.equal(result.details?.results?.[0]?.finalOutput, fullOutput);
    assert.equal(result.details?.results?.[0]?.truncation?.truncated, true);
    assert.ok(text.length <= 8_000);
  });

  it("native awaited summaries preserve file-only references even when maxOutput is smaller", async () => {
    mockPi.onCall({ output: "full saved native output\nwith hidden details" });
    const { executor } = makeExecutor();

    const result = await executor.execute(
      "single-file-only",
      {
        agent: "worker",
        task: "Write report",
        output: "native-file-only.md",
        outputMode: "file-only",
        maxOutput: { lines: 1, bytes: 10 },
      },
      new AbortController().signal,
      undefined,
      makeMinimalCtx(tempDir),
    );

    const text = result.content[0]?.text ?? "";
    assert.match(text, /Summary:\nOutput saved to:/);
    assert.match(text, /native-file-only\.md/);
    assert.doesNotMatch(text, /full saved native output/);
    assert.doesNotMatch(text, /\[TRUNCATED:/);
    assert.match(result.details?.results?.[0]?.finalOutput ?? "", /^Output saved to:/);
    assert.equal(result.details?.results?.[0]?.outputMode, "file-only");
  });

  it("failed file-only awaited runs return truncated native error context without leaking full output", async () => {
    mockPi.onCall({
      output: "single visible partial\nsingle hidden partial\nsingle final hidden",
      stderr: "single terminal failure",
      exitCode: 1,
    });
    const { executor } = makeExecutor();

    const result = await executor.execute(
      "single-failed",
      {
        agent: "worker",
        task: "Summarize failure",
        output: "failed-file-only.md",
        outputMode: "file-only",
        maxOutput: { lines: 1, bytes: 100 },
      },
      new AbortController().signal,
      undefined,
      makeMinimalCtx(tempDir),
    );

    const text = result.content[0]?.text ?? "";
    assert.equal(result.isError, true);
    assert.match(text, /Mode: single/);
    assert.match(text, /Status: failed/);
    assert.match(text, /Children: 1 failed/);
    assert.match(text, /1\/1\. worker — failed/);
    assert.match(text, /single terminal failure/);
    assert.match(text, /Output:\n\[TRUNCATED: showing first 1 of \d+ lines/);
    assert.doesNotMatch(text, /single hidden partial/);
    assert.equal(result.details?.results?.[0]?.outputMode, "file-only");
    assert.equal(result.details?.results?.[0]?.savedOutputPath, undefined);
    assert.equal(
      result.details?.results?.[0]?.finalOutput,
      "single visible partial\nsingle hidden partial\nsingle final hidden",
    );
  });

  it("file-only output-save failures return truncated output plus an actionable save error", async () => {
    const blockedParent = path.join(tempDir, "not-a-directory");
    fs.writeFileSync(blockedParent, "blocking file", "utf-8");
    const requestedOutput = path.join(blockedParent, "report.md");
    mockPi.onCall({ output: "save visible line\nsave hidden line\nsave final hidden" });
    const { executor } = makeExecutor();

    const result = await executor.execute(
      "single-file-save-failed",
      {
        agent: "worker",
        task: "Write report",
        output: requestedOutput,
        outputMode: "file-only",
        maxOutput: { lines: 1, bytes: 100 },
      },
      new AbortController().signal,
      undefined,
      makeMinimalCtx(tempDir),
    );

    const text = result.content[0]?.text ?? "";
    assert.equal(result.isError, undefined);
    assert.match(text, /Status: completed/);
    assert.match(text, /\[TRUNCATED: showing first 1 of \d+ lines/);
    assert.doesNotMatch(text, /save hidden line/);
    assert.match(text, /Output file error:/);
    assert.equal(text.match(/Output file error:/g)?.length ?? 0, 1);
    assert.match(text, /not-a-directory/);
    assert.ok(text.indexOf("Output file error:") < text.indexOf("[TRUNCATED:"));
    assert.ok(text.length <= 8_000);
    assert.match(text, /(?:EEXIST|ENOTDIR|not a directory|file already exists)/i);
    assert.equal(result.details?.results?.[0]?.savedOutputPath, undefined);
    assert.ok(result.details?.results?.[0]?.outputSaveError);
    assert.equal(
      result.details?.results?.[0]?.finalOutput,
      "save visible line\nsave hidden line\nsave final hidden",
    );
  });

  it("parallel native summaries retain save errors without leaking output beyond maxOutput", async () => {
    const blockedParent = path.join(tempDir, "parallel-not-a-directory");
    fs.writeFileSync(blockedParent, "blocking file", "utf-8");
    const requestedOutput = path.join(blockedParent, "report.md");
    mockPi.onCall({
      output: "parallel visible line\nparallel hidden line\nparallel final hidden",
    });
    const { executor } = makeExecutor();

    const result = await executor.execute(
      "parallel-file-save-failed",
      {
        tasks: [
          {
            agent: "worker",
            task: "Write parallel report",
            output: requestedOutput,
            outputMode: "file-only",
          },
        ],
        maxOutput: { lines: 1, bytes: 100 },
      },
      new AbortController().signal,
      undefined,
      makeMinimalCtx(tempDir),
    );

    const text = result.content[0]?.text ?? "";
    assert.equal(result.isError, undefined);
    assert.match(text, /Status: completed/);
    assert.match(text, /\[TRUNCATED: showing first 1 of \d+ lines/);
    assert.doesNotMatch(text, /parallel hidden line/);
    assert.match(text, /Output file error:/);
    const saveError = result.details?.results?.[0]?.outputSaveError;
    assert.ok(saveError);
    assert.match(saveError, new RegExp(blockedParent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(text, new RegExp(saveError.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.ok(text.indexOf("Output file error:") < text.indexOf("[TRUNCATED:"));
    assert.equal(
      result.details?.results?.[0]?.finalOutput,
      "parallel visible line\nparallel hidden line\nparallel final hidden",
    );
    assert.ok(text.length <= 8_000);
  });

  it("top-level parallel runs bound oversized grouped native output while retaining full details", async () => {
    const fullOutput = `Parallel child output ${"P".repeat(12_000)}`;
    mockPi.onCall({ output: fullOutput });
    const { executor } = makeExecutor({ agents: [makeAgent("a"), makeAgent("b")] });

    const result = await executor.execute(
      "parallel-native",
      {
        tasks: [
          { agent: "a", task: "task-a" },
          { agent: "b", task: "task-b" },
        ],
      },
      new AbortController().signal,
      undefined,
      makeMinimalCtx(tempDir),
    );
    assert.match(result.content[0]?.text ?? "", /Mode: parallel/);
    assert.match(result.content[0]?.text ?? "", /Children: 2 completed/);
    assert.match(result.content[0]?.text ?? "", /1\/2\. a — completed/);
    assert.match(result.content[0]?.text ?? "", /2\/2\. b — completed/);
    assert.match(result.content[0]?.text ?? "", /Summary:\nParallel child output/);
    assert.equal(
      result.details?.results?.every((entry) => entry.finalOutput === fullOutput),
      true,
    );
    assert.ok((result.content[0]?.text ?? "").length <= 8_000);
  });

  it("mixed awaited outcomes produce failed native grouped status and counts", async () => {
    mockPi.onCall({ matchArgIncludes: "task-a", output: "Parallel child success", exitCode: 0 });
    mockPi.onCall({
      matchArgIncludes: "task-b",
      output: "Parallel child failure",
      stderr: "Parallel child failure",
      exitCode: 1,
    });
    const { executor } = makeExecutor({ agents: [makeAgent("a"), makeAgent("b")] });

    const result = await executor.execute(
      "parallel-mixed-native",
      {
        tasks: [
          { agent: "a", task: "task-a" },
          { agent: "b", task: "task-b" },
        ],
      },
      new AbortController().signal,
      undefined,
      makeMinimalCtx(tempDir),
    );

    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /Status: failed/);
    assert.match(result.content[0]?.text ?? "", /Children: 1 completed, 1 failed/);
    assert.match(result.content[0]?.text ?? "", /1\/2\. a — completed/);
    assert.match(result.content[0]?.text ?? "", /2\/2\. b — failed/);
    assert.match(result.content[0]?.text ?? "", /Parallel child failure/);
  });
});
