/**
 * Integration tests for async execution – deadlines and process failures.
 *
 * Requires pi packages to be importable.
 */

import {
  DISABLED_ARTIFACT_CONFIG,
  DISABLED_COMPACT_ARTIFACT_CONFIG,
} from "../support/artifact-config-fixtures.ts";
import childProcess, { ChildProcess, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createEventBus, createMockPi, createTempDir, makeAgent } from "../support/helpers.ts";
import type { MockPi } from "../support/helpers.ts";
import { INVALID_LAZY_SKILL_TOOL_POLICY_ERROR } from "../../src/runs/shared/pi-args.ts";
import {
  ASYNC_DIR,
  RESULTS_DIR,
  type AsyncResultPayload,
  type AsyncStatusPayload,
  TEMP_ROOT_DIR,
  executeAsyncParallel,
  executeAsyncSingle,
  readAsyncPayload,
  teardownAsyncTestTempDir,
  waitForAsyncResultFile,
  waitForMockPiCall,
} from "../support/async-execution-helpers.ts";
import { scaleTestTimeout } from "../support/scale-timeout.ts";
import { reserveFreshRun } from "../../src/runs/background/async-execution.ts";
import { getAsyncConfigPath } from "../../src/shared/types.ts";
import type {
  RunnerSubagentStep,
  SubagentRunConfig,
  SubagentRunPlan,
} from "../../src/runs/shared/parallel-utils.ts";

describe("async execution runner deadlines and process failures", () => {
  let tempDir: string;
  let previousAgentDir: string | undefined;
  let mockPi: MockPi;

  before(() => {
    mockPi = createMockPi();
    mockPi.install();
  });

  after(() => {
    mockPi.uninstall();
  });

  beforeEach(() => {
    tempDir = createTempDir();
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    mockPi.reset();
  });

  afterEach(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await teardownAsyncTestTempDir(tempDir, mockPi);
  });

  it("does not fire or retain an above-Node-boundary async agent ceiling", async () => {
    mockPi.onCall({ output: "agent ceiling async done" });
    const id = `async-agent-ceiling-${Date.now().toString(36)}`;
    const result = executeAsyncSingle(id, {
      agent: "worker",
      task: "Say agent ceiling async done. Do not edit files.",
      agentConfig: makeAgent("worker", { maxExecutionTimeMs: 2_147_483_648 }),
      ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-1" },
      artifactConfig: DISABLED_ARTIFACT_CONFIG,
      sessionRoot: path.join(tempDir, "sessions"),
    });

    assert.equal(result.isError, undefined);
    assert.equal(result.details.timeoutMs, 2_147_483_648);
    const payload = await readAsyncPayload(id);
    // The role ceiling is persisted on the direct plan/step; root artifacts
    // no longer copy timeoutMs into the executable run envelope.
    assert.equal(payload.timeoutMs, undefined);
    const status = JSON.parse(
      fs.readFileSync(path.join(ASYNC_DIR, id, "status.json"), "utf-8"),
    ) as AsyncStatusPayload;
    assert.equal(status.steps?.[0]?.timeoutMs, 2_147_483_648);
    assert.equal(payload.success, true);
    assert.equal(payload.results[0]?.timedOut, undefined);
  });

  it("derives the async-single deadline from the role ceiling", async () => {
    mockPi.onCall({ output: "caller timeout async done" });
    const id = `async-caller-timeout-${Date.now().toString(36)}`;
    const startedAt = Date.now();
    const result = executeAsyncSingle(id, {
      agent: "worker",
      task: "Say caller timeout async done. Do not edit files.",
      agentConfig: makeAgent("worker", { maxExecutionTimeMs: 500 }),
      ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-1" },
      artifactConfig: DISABLED_ARTIFACT_CONFIG,
      sessionRoot: path.join(tempDir, "sessions"),
    });

    assert.equal(result.isError, undefined);
    assert.equal(result.details.timeoutMs, 500);
    assert.ok(result.details.deadlineAt !== undefined);
    assert.ok(result.details.deadlineAt >= startedAt + 500);
    assert.ok(result.details.deadlineAt <= Date.now() + 500);
    const payload = await readAsyncPayload(id);
    // Async-single role enforcement is persisted as an absolute root deadline.
    // The root timeoutMs field is reserved for historical artifacts and is not
    // copied into a newly generated executable result.
    assert.equal(payload.timeoutMs, undefined);
    assert.equal(payload.deadlineAt, result.details.deadlineAt);
  });

  it("saturates max-safe run and role async deadlines", async () => {
    const maxSafeDuration = Number.MAX_SAFE_INTEGER;
    const artifactConfig: SubagentRunConfig["artifactConfig"] = DISABLED_COMPACT_ARTIFACT_CONFIG;
    const ctx = {
      pi: { events: { emit() {} } },
      cwd: tempDir,
      currentSessionId: "session-1",
    };
    const assertConfig = async (id: string, expectedDeadlineAt: number | undefined) => {
      const config = JSON.parse(
        fs.readFileSync(getAsyncConfigPath(id), "utf-8"),
      ) as SubagentRunConfig;
      assert.equal(config.deadlineAt, expectedDeadlineAt);
      if (expectedDeadlineAt !== undefined) assert.ok(Number.isSafeInteger(expectedDeadlineAt));
      const payload = await readAsyncPayload(id);
      assert.equal(payload.success, true);
    };

    const parallelId = `async-max-safe-parallel-${Date.now().toString(36)}`;
    mockPi.onCall({ output: "max-safe parallel done" });
    const parallel = executeAsyncParallel(parallelId, {
      tasks: [{ agent: "worker", task: "Run with a max-safe role duration." }],
      agents: [makeAgent("worker", { maxExecutionTimeMs: maxSafeDuration })],
      ctx,
      artifactConfig,
      sessionRoot: path.join(tempDir, "sessions"),
    });
    assert.equal(parallel.isError, undefined);
    await assertConfig(parallelId, undefined);

    const singleRunId = `async-max-safe-run-${Date.now().toString(36)}`;
    mockPi.onCall({ output: "unbounded custom run done" });
    const singleRun = executeAsyncSingle(singleRunId, {
      agent: "worker",
      task: "Run without a role duration.",
      agentConfig: makeAgent("worker"),
      ctx,
      artifactConfig,
      sessionRoot: path.join(tempDir, "sessions"),
    });
    assert.equal(singleRun.isError, undefined);
    await assertConfig(singleRunId, undefined);

    const singleRoleId = `async-max-safe-role-${Date.now().toString(36)}`;
    mockPi.onCall({ output: "max-safe role done" });
    const singleRole = executeAsyncSingle(singleRoleId, {
      agent: "worker",
      task: "Run with a max-safe role duration.",
      agentConfig: makeAgent("worker", { maxExecutionTimeMs: maxSafeDuration }),
      ctx,
      artifactConfig,
      sessionRoot: path.join(tempDir, "sessions"),
    });
    assert.equal(singleRole.isError, undefined);
    await assertConfig(singleRoleId, maxSafeDuration);
  });

  it("rejects malformed persisted timeoutOwner values before spawn", () => {
    const runnerPath = path.resolve(
      process.cwd(),
      "extensions/subagents/src/runs/background/subagent-runner.js",
    );
    const piArgv1 = path.join(path.dirname(mockPi.dir), "pi-coding-agent", "dist", "cli.mjs");
    const runCase = (label: string, timeoutOwner?: unknown, timeoutMs?: unknown) => {
      const id = `async-timeout-owner-${label}-${Date.now().toString(36)}`;
      const asyncDir = path.join(tempDir, id);
      const resultPath = path.join(tempDir, `${id}-result.json`);
      const configPath = path.join(tempDir, `${id}-config.json`);
      const config = {
        id,
        plan: {
          kind: "single",
          task: {
            agent: "worker",
            task: `Timeout owner ${label}`,
            ...(timeoutOwner !== undefined ? { timeoutOwner } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          },
        },
        resultPath,
        cwd: tempDir,
        asyncDir,
        artifactConfig: {
          mode: "compact",
          enabled: false,
          includeInput: false,
          includeOutput: false,
          includeJsonl: false,
          includeTranscript: false,
          includeMetadata: false,
          cleanupDays: 7,
        },
        piArgv1,
        sessionId: `session-${id}`,
      };
      fs.writeFileSync(configPath, JSON.stringify(config), "utf-8");
      const runner = spawnSync(process.execPath, [runnerPath, configPath], {
        cwd: process.cwd(),
        encoding: "utf-8",
        env: { ...process.env },
      });
      const payload = fs.existsSync(resultPath)
        ? (JSON.parse(fs.readFileSync(resultPath, "utf-8")) as AsyncResultPayload)
        : undefined;
      return { runner, payload };
    };

    const malformed = runCase("malformed", "caller", 1000);
    assert.equal(malformed.runner.status, 1, malformed.runner.stderr);
    assert.equal(mockPi.callCount(), 0, "malformed timeoutOwner must fail before child spawn");
    assert.equal(malformed.payload?.state, "failed");
    assert.equal(malformed.payload?.error, "Async runner config must include a valid direct plan.");

    for (const timeoutOwner of ["role", "run", undefined]) {
      const label = timeoutOwner ?? "missing";
      mockPi.onCall({ output: `accepted ${label}` });
      const accepted = runCase(label, timeoutOwner, timeoutOwner === undefined ? undefined : 1000);
      assert.equal(accepted.runner.status, 0, `${label}: ${accepted.runner.stderr}`);
      assert.equal(accepted.payload?.state, "complete", `${label}: result state`);
      assert.equal(accepted.payload?.success, true, `${label}: result success`);
    }
    assert.equal(mockPi.callCount(), 3, "valid and historical timeoutOwner values should spawn");
  });

  it("fails closed for malformed executable execution-policy fields", () => {
    const runnerPath = path.resolve(
      process.cwd(),
      "extensions/subagents/src/runs/background/subagent-runner.js",
    );
    const piArgv1 = path.join(path.dirname(mockPi.dir), "pi-coding-agent", "dist", "cli.mjs");
    const artifactConfig: SubagentRunConfig["artifactConfig"] = DISABLED_COMPACT_ARTIFACT_CONFIG;
    const validStep: RunnerSubagentStep = {
      agent: "worker",
      task: "Valid trusted execution-policy values should launch.",
      inheritProjectContext: false,
      inheritSkills: false,
      timeoutMs: 1_000,
      timeoutOwner: "role",
    };
    const validPlan: SubagentRunPlan = { kind: "single", task: validStep };
    const omittedFieldsStep: RunnerSubagentStep = {
      agent: "worker",
      task: "Legacy omission should remain executable.",
      inheritProjectContext: false,
      inheritSkills: false,
    };
    const omittedFieldsPlan: SubagentRunPlan = {
      kind: "single",
      task: omittedFieldsStep,
    };
    const runCase = (
      label: string,
      plan: unknown,
      fields: Record<string, unknown> = {},
      useStdin = false,
    ) => {
      const id = `async-policy-boundary-${label}-${Date.now().toString(36)}`;
      const asyncDir = path.join(tempDir, id);
      const resultPath = path.join(tempDir, `${id}-result.json`);
      const configPath = path.join(tempDir, `${id}-config.json`);
      const config: unknown = {
        id,
        plan,
        resultPath,
        cwd: tempDir,
        asyncDir,
        artifactConfig,
        piArgv1,
        sessionId: `session-${id}`,
        ...fields,
      };
      const configJson = JSON.stringify(config);
      if (!useStdin) fs.writeFileSync(configPath, configJson, "utf-8");
      const runner = spawnSync(
        process.execPath,
        useStdin ? [runnerPath] : [runnerPath, configPath],
        {
          cwd: process.cwd(),
          encoding: "utf-8",
          input: useStdin ? configJson : undefined,
          env: { ...process.env },
        },
      );
      const payload = fs.existsSync(resultPath)
        ? (JSON.parse(fs.readFileSync(resultPath, "utf-8")) as AsyncResultPayload)
        : undefined;
      const statusPath = path.join(asyncDir, "status.json");
      const status = fs.existsSync(statusPath)
        ? (JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatusPayload)
        : undefined;
      return { runner, payload, status, configPath };
    };

    const directPlanError = "Async runner config must include a valid direct plan.";
    const malformedPlans: ReadonlyArray<readonly [string, unknown]> = [
      ["timeout-zero", { ...validPlan, task: { ...validStep, timeoutMs: 0 } }],
      ["timeout-fraction", { ...validPlan, task: { ...validStep, timeoutMs: 1.5 } }],
      ["timeout-string", { ...validPlan, task: { ...validStep, timeoutMs: "100" } }],
      [
        "timeout-unsafe",
        { ...validPlan, task: { ...validStep, timeoutMs: Number.MAX_SAFE_INTEGER + 1 } },
      ],
      [
        "owner-without-timeout",
        {
          ...validPlan,
          task: { ...validStep, timeoutMs: undefined },
        },
      ],
      ["owner-invalid", { ...validPlan, task: { ...validStep, timeoutOwner: "caller" } }],
      [
        "parallel-task-timeout-string",
        { kind: "parallel", tasks: [{ ...validStep, timeoutMs: "100" }] },
      ],
    ];
    for (const [label, plan] of malformedPlans) {
      const rejected = runCase(label, plan);
      assert.equal(rejected.runner.status, 1, `${label}: ${rejected.runner.stderr}`);
      assert.match(rejected.runner.stderr, /valid direct plan/);
      assert.ok(rejected.payload, `${label}: runner should persist a result artifact`);
      assert.ok(rejected.status, `${label}: runner should persist a status artifact`);
      assert.equal(rejected.payload.error, directPlanError, label);
      assert.equal(rejected.payload.state, "failed", label);
      assert.equal(rejected.payload.success, false, label);
      assert.equal(rejected.payload.exitCode, 1, label);
      assert.equal(rejected.payload.results.length, 0, label);
      assert.equal(rejected.status.error, directPlanError, label);
      assert.equal(rejected.status.state, "failed", label);
      assert.equal(rejected.status.steps?.length, 0, label);
      if (label === "parallel-task-timeout-string") {
        assert.equal(rejected.status.mode, "parallel", label);
      }
    }
    assert.equal(mockPi.callCount(), 0, "malformed plans must not launch a child");

    const invalidConfigError = "Async runner config is malformed.";
    const malformedDeadlines: ReadonlyArray<readonly [string, unknown]> = [
      ["deadline-zero", 0],
      ["deadline-fraction", 1.5],
      ["deadline-string", "100"],
      ["deadline-unsafe", Number.MAX_SAFE_INTEGER + 1],
    ];
    for (const [index, [label, deadlineAt]] of malformedDeadlines.entries()) {
      const rejected = runCase(label, validPlan, { deadlineAt }, index % 2 === 1);
      assert.equal(rejected.runner.status, 1, `${label}: ${rejected.runner.stderr}`);
      assert.match(rejected.runner.stderr, /config is malformed/);
      assert.ok(rejected.payload, `${label}: runner should persist a result artifact`);
      assert.ok(rejected.status, `${label}: runner should persist a status artifact`);
      assert.equal(rejected.payload.error, invalidConfigError, label);
      assert.equal(rejected.payload.state, "failed", label);
      assert.equal(rejected.payload.success, false, label);
      assert.equal(rejected.payload.results.length, 0, label);
      assert.equal(rejected.payload.deadlineAt, undefined, label);
      assert.equal(rejected.status.error, invalidConfigError, label);
      assert.equal(rejected.status.state, "failed", label);
      assert.equal(rejected.status.deadlineAt, undefined, label);
      assert.equal(rejected.status.steps?.length, 0, label);
    }
    assert.equal(mockPi.callCount(), 0, "malformed config values must not launch a child");

    mockPi.onCall({ output: "legacy omission accepted" });
    const omitted = runCase("omitted-fields", omittedFieldsPlan);
    assert.equal(omitted.runner.status, 0, omitted.runner.stderr);
    assert.equal(omitted.payload?.state, "complete");
    assert.equal(omitted.payload?.success, true);

    mockPi.onCall({ output: "trusted policy accepted" });
    const valid = runCase("valid-trusted", validPlan, { deadlineAt: Date.now() + 60_000 });
    assert.equal(valid.runner.status, 0, valid.runner.stderr);
    assert.equal(valid.payload?.state, "complete");
    assert.equal(valid.payload?.success, true);
    mockPi.onCall({ output: "max-safe step accepted" });
    const maxSafeStep = runCase("max-safe-step-no-run-deadline", {
      kind: "single",
      task: {
        ...validStep,
        task: "Trusted max-safe step timeout without a run deadline should launch.",
        timeoutMs: Number.MAX_SAFE_INTEGER,
      },
    });
    assert.equal(maxSafeStep.runner.status, 0, maxSafeStep.runner.stderr);
    assert.equal(maxSafeStep.payload?.state, "complete");
    assert.equal(maxSafeStep.payload?.success, true);
    assert.equal(maxSafeStep.status?.deadlineAt, undefined);
    assert.equal(maxSafeStep.status?.steps?.[0]?.deadlineAt, Number.MAX_SAFE_INTEGER);
    assert.ok(Number.isSafeInteger(maxSafeStep.status?.steps?.[0]?.deadlineAt));

    assert.equal(mockPi.callCount(), 3, "only compatible plans should launch children");
  });

  it("bounds the role deadline by the per-instance remaining budget", async () => {
    // Generous budget: pre-spawn lease and ownership-record I/O consume it under
    // load. The assertions below are relative to the budget, not its magnitude.
    const roleTimeoutMs = scaleTestTimeout(30_000);
    const id = `async-role-spawn-deadline-${Date.now().toString(36)}`;
    mockPi.onCall({ delay: scaleTestTimeout(25), output: "fresh role deadline accepted" });
    const dispatchStartedAt = Date.now();
    const result = executeAsyncSingle(id, {
      agent: "worker",
      task: "Use the fresh role deadline from this child spawn.",
      agentConfig: makeAgent("worker", { maxExecutionTimeMs: roleTimeoutMs }),
      ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-1" },
      artifactConfig: DISABLED_ARTIFACT_CONFIG,
      sessionRoot: path.join(tempDir, "sessions"),
    });

    assert.equal(result.isError, undefined);
    assert.equal(result.details.timeoutMs, roleTimeoutMs);
    const payload = await readAsyncPayload(id);
    assert.equal(payload.success, true);
    const status = JSON.parse(
      fs.readFileSync(path.join(ASYNC_DIR, id, "status.json"), "utf-8"),
    ) as AsyncStatusPayload;
    const step = status.steps?.[0];
    assert.ok(step?.startedAt !== undefined);
    assert.ok(step.startedAt >= dispatchStartedAt);
    assert.equal(step?.timeoutMs, roleTimeoutMs);
    // The deadline is the remaining active-time budget (a fresh instance has all
    // of it), anchored no earlier than dispatch and no later than the child spawn.
    assert.ok((step?.deadlineAt ?? 0) >= dispatchStartedAt + roleTimeoutMs);
    assert.ok((step?.deadlineAt ?? 0) <= (step?.startedAt ?? 0) + roleTimeoutMs);
  });

  it("rejects retired timeout plans before launching a child", () => {
    const runnerPath = path.resolve(
      process.cwd(),
      "extensions/subagents/src/runs/background/subagent-runner.js",
    );
    const cases = [
      {
        label: "single-envelope-file",
        plan: {
          kind: "single",
          task: { agent: "worker", task: "This child must not launch." },
        },
        timeoutPlacement: "envelope",
        useStdin: false,
      },
      {
        label: "parallel-plan-stdin",
        plan: {
          kind: "parallel",
          tasks: [{ agent: "worker", task: "This child must not launch." }],
          timeoutMs: 123,
        },
        timeoutPlacement: "plan",
        useStdin: true,
      },
    ] as const;

    for (const testCase of cases) {
      const id = `async-retired-timeout-${testCase.label}-${Date.now().toString(36)}`;
      const asyncDir = path.join(tempDir, id);
      const resultPath = path.join(tempDir, `${id}-result.json`);
      const configPath = path.join(tempDir, `${id}-config.json`);
      const config = {
        id,
        ...(testCase.timeoutPlacement === "envelope" ? { timeoutMs: 123 } : {}),
        plan: testCase.plan,
        resultPath,
        cwd: tempDir,
        asyncDir,
        sessionId: `session-${id}`,
      };
      const configJson = JSON.stringify(config);
      if (!testCase.useStdin) fs.writeFileSync(configPath, configJson, "utf-8");

      const runner = spawnSync(
        process.execPath,
        testCase.useStdin ? [runnerPath] : [runnerPath, configPath],
        {
          cwd: process.cwd(),
          encoding: "utf-8",
          input: testCase.useStdin ? configJson : undefined,
          env: { ...process.env },
        },
      );

      assert.equal(runner.status, 1, `${testCase.label}: ${runner.stderr}`);
      assert.match(runner.stderr, /Remove timeoutMs.*per-role execution budgets/i);
      assert.equal(mockPi.callCount(), 0, `${testCase.label}: child runner must not launch Pi`);
      assert.ok(
        fs.existsSync(resultPath),
        `${testCase.label}: runner should persist a result artifact`,
      );
      const payload = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as AsyncResultPayload;
      const statusPath = path.join(asyncDir, "status.json");
      assert.ok(
        fs.existsSync(statusPath),
        `${testCase.label}: runner should persist a status artifact`,
      );
      const status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatusPayload;
      const expectedError =
        "Async runner config contains retired timeoutMs execution control. Remove timeoutMs and restart with a new direct single or parallel run; per-role execution budgets are applied automatically.";
      assert.equal(payload.state, "failed", testCase.label);
      assert.equal(payload.success, false, testCase.label);
      assert.equal(payload.generation, status.lifecycle?.generation, testCase.label);
      assert.equal(payload.error, expectedError, testCase.label);
      assert.equal(
        payload.timeoutMs,
        undefined,
        `${testCase.label}: result omits retired timeoutMs`,
      );
      assert.equal(status.state, "failed", testCase.label);
      assert.equal(status.error, expectedError, testCase.label);
      assert.equal(
        status.timeoutMs,
        undefined,
        `${testCase.label}: status omits retired timeoutMs`,
      );
      if (!testCase.useStdin) {
        assert.equal(
          fs.existsSync(configPath),
          false,
          `${testCase.label}: runner should consume its persisted config`,
        );
      }
    }
  });

  it("persists a failed runner result for invalid path-only lazy-skill policy", () => {
    const id = `async-invalid-tool-policy-${Date.now().toString(36)}`;
    const asyncDir = path.join(tempDir, id);
    const artifactsDir = path.join(tempDir, `${id}-artifacts`);
    const resultPath = path.join(tempDir, `${id}-result.json`);
    const configPath = path.join(tempDir, `${id}-config.json`);
    const config: SubagentRunConfig = {
      id,
      plan: {
        kind: "single",
        task: {
          agent: "worker",
          task: "Inspect the task",
          tools: ["./custom-tool.ts"],
          skills: ["tmux"],
          inheritProjectContext: false,
          inheritSkills: false,
          systemPrompt: "You are a test agent.",
        },
      },
      resultPath,
      cwd: tempDir,
      asyncDir,
      artifactsDir,
      artifactConfig: {
        mode: "debug",
        enabled: true,
        includeInput: true,
        includeOutput: true,
        includeJsonl: true,
        includeMetadata: true,
        includeTranscript: true,
        includeChildEventProjections: true,
        cleanupDays: 7,
      },
      sessionId: "session-invalid-tool-policy",
    };
    fs.writeFileSync(configPath, JSON.stringify(config), "utf-8");

    const runnerPath = path.resolve(
      process.cwd(),
      "extensions/subagents/src/runs/background/subagent-runner.js",
    );
    const runner = spawnSync(process.execPath, [runnerPath, configPath], {
      cwd: process.cwd(),
      encoding: "utf-8",
      env: { ...process.env },
    });

    assert.equal(runner.status, 0, runner.stderr);
    assert.equal(fs.existsSync(configPath), false, "runner should consume its persisted config");
    assert.ok(fs.existsSync(resultPath), "runner should persist a result artifact");
    assert.ok(fs.existsSync(path.join(asyncDir, "status.json")), "runner should persist status");

    const payload = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as AsyncResultPayload;
    const status = JSON.parse(
      fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"),
    ) as AsyncStatusPayload;
    assert.equal(payload.state, "failed");
    assert.equal(payload.success, false);
    assert.equal(payload.error, INVALID_LAZY_SKILL_TOOL_POLICY_ERROR);
    assert.equal(status.state, "failed");
    assert.equal(status.steps?.[0]?.status, "failed");
    assert.equal(status.steps?.[0]?.error, INVALID_LAZY_SKILL_TOOL_POLICY_ERROR);
    const artifactPaths = payload.results[0]?.artifactPaths;
    assert.ok(artifactPaths, "failed runner result should retain artifact paths");
    assert.ok(fs.existsSync(artifactPaths.inputPath));
    assert.ok(fs.existsSync(artifactPaths.outputPath));
    assert.ok(fs.existsSync(artifactPaths.metadataPath));
    const metadata = JSON.parse(fs.readFileSync(artifactPaths.metadataPath, "utf-8")) as {
      task?: unknown;
    };
    assert.equal(metadata.task, "Inspect the task");
    assert.ok(
      fs
        .readFileSync(artifactPaths.outputPath, "utf-8")
        .includes(INVALID_LAZY_SKILL_TOOL_POLICY_ERROR),
    );
  });

  it("persists per-instance active runtime for a fresh run", async () => {
    mockPi.onCall({ output: "fresh run without a runtime ledger" });
    const id = `async-no-runtime-ledger-${Date.now().toString(36)}`;
    executeAsyncSingle(id, {
      agent: "worker",
      task: "Complete without writing cumulative runtime fields.",
      agentConfig: makeAgent("worker"),
      ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-1" },
      artifactConfig: DISABLED_ARTIFACT_CONFIG,
    });

    const asyncDir = path.join(ASYNC_DIR, id);
    await readAsyncPayload(id);
    const payload = JSON.parse(
      fs.readFileSync(path.join(RESULTS_DIR, `${id}.json`), "utf-8"),
    ) as Record<string, unknown>;
    const status = JSON.parse(
      fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"),
    ) as Record<string, unknown>;
    assert.equal(payload.state, "complete");
    const steps = payload.results as Array<Record<string, unknown>> | undefined;
    const stepRuntime = steps?.[0]?.activeRuntimeMs;
    assert.ok(typeof stepRuntime === "number" && stepRuntime > 0, "step carries active runtime");
    const statusSteps = status.steps as Array<Record<string, unknown>> | undefined;
    const statusRuntime = statusSteps?.[0]?.activeRuntimeMs;
    assert.ok(
      typeof statusRuntime === "number" && statusRuntime > 0,
      "status carries active runtime",
    );
  });

  it("attributes an async single timeout to the binding role ceiling", async () => {
    // Product deadline the test waits to fire: unscaled. The terminal result is the
    // authoritative boundary (see below), so firing before spawn is a valid path.
    const roleTimeoutMs = 500;
    mockPi.onCall({ delay: 60_000, output: "too late" });
    const id = `async-role-timeout-${Date.now().toString(36)}`;
    executeAsyncSingle(id, {
      agent: "role-bound",
      task: "Wait for the role ceiling.",
      agentConfig: makeAgent("role-bound", { maxExecutionTimeMs: roleTimeoutMs }),
      ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-1" },
      artifactConfig: DISABLED_ARTIFACT_CONFIG,
    });

    // A role timeout may fire before the mock process publishes its call record
    // on a loaded runner. The result artifact is the authoritative timeout
    // boundary; requiring a call record here turns that valid path into a
    // misleading polling failure.
    const payload = await readAsyncPayload(id);
    assert.equal(payload.state, "failed");
    assert.equal(payload.results[0]?.timedOut, true);
    assert.equal(payload.results[0]?.terminalResult?.state, "failed");
    assert.equal(payload.results[0]?.timeoutOwner, "role");
    assert.equal(payload.results[0]?.error, `Subagent timed out after ${roleTimeoutMs}ms.`);
  });

  it("hard-kills async children that ignore role-timeout SIGTERM", async () => {
    mockPi.onCall({ delay: 60_000, ignoreSigterm: true, output: "too late" });
    const id = `async-timeout-hard-kill-${Date.now().toString(36)}`;
    // Scale with TLH_TEST_TIMEOUT_SCALE so the role deadline does not fire before
    // the child is spawned and recorded on a loaded CI runner (corrected rule:
    // index 0 is just as exposed as any other index).
    const timeoutMs = scaleTestTimeout(1_500);
    // Mirrors the production TIMEOUT_HARD_KILL_MS constant in subagent-runner.ts.
    // It is NOT scaled because it is a fixed platform constant, not a test input.
    const TIMEOUT_HARD_KILL_MS_MIRROR = 3_000;
    // Invariant: elapsedBound must stay well below the mock child's 60_000ms delay
    // at every supported scale, proving the child was hard-killed rather than
    // allowed to finish. At scale=6: (9_000 + 3_000 + 12_000) = 24_000 << 60_000.
    const elapsedBound = timeoutMs + TIMEOUT_HARD_KILL_MS_MIRROR + scaleTestTimeout(2_000);
    const startedAt = Date.now();
    executeAsyncSingle(id, {
      agent: "stubborn",
      task: "Ignore soft termination",
      agentConfig: makeAgent("stubborn", {
        model: "primary-model",
        fallbackModels: ["fallback-model"],
        maxExecutionTimeMs: timeoutMs,
      }),
      ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-1" },
      artifactConfig: DISABLED_ARTIFACT_CONFIG,
    });

    await waitForMockPiCall(mockPi, 0, scaleTestTimeout(10_000), {
      terminalResultPath: path.join(RESULTS_DIR, `${id}.json`),
    });
    const resultPath = await waitForAsyncResultFile(id);
    const elapsedMs = Date.now() - startedAt;
    const payload = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as AsyncResultPayload;
    const status = JSON.parse(
      fs.readFileSync(path.join(ASYNC_DIR, id, "status.json"), "utf-8"),
    ) as AsyncStatusPayload;
    assert.equal(payload.state, "failed");
    assert.equal(payload.timedOut, true);
    assert.equal(payload.results[0]?.timedOut, true);
    assert.equal(payload.results[0]?.terminalResult?.state, "failed");
    assert.equal(payload.results[0]?.timeoutOwner, "role");
    assert.equal(payload.results[0]?.error, `Subagent timed out after ${timeoutMs}ms.`);
    assert.equal(status.timedOut, true);
    assert.equal(status.steps?.[0]?.timedOut, true);
    assert.equal(status.steps?.[0]?.timeoutOwner, "role");
    assert.ok(
      elapsedMs < elapsedBound,
      `timeout result should settle after hard kill, elapsed ${elapsedMs}ms (bound: ${elapsedBound}ms)`,
    );
    assert.equal(mockPi.callCount(), 1);
  });

  function launchSingle(id: string, reservation?: ReturnType<typeof reserveFreshRun>) {
    return executeAsyncSingle(id, {
      reservation,
      agent: "worker",
      task: "Private task",
      agentConfig: makeAgent("worker"),
      ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-1" },
      artifactConfig: DISABLED_ARTIFACT_CONFIG,
    });
  }

  for (const mode of ["single", "parallel"] as const) {
    it(`removes the ${mode} config when opening runner stderr fails`, async () => {
      const id = `log-failure-${mode}-${Date.now()}`;
      // Inject the failure after allocation. A pre-existing run is rejected
      // before the runner even attempts to open its config or log files.
      const reservation = reserveFreshRun(() => id);
      const log = path.join(ASYNC_DIR, id, "runner.stderr.log");
      fs.mkdirSync(log, { recursive: true });

      const result = await (mode === "single"
        ? launchSingle(id, reservation)
        : executeAsyncParallel(id, {
            reservation,
            awaited: true,
            tasks: [{ agent: "worker", task: "Private task" }],
            agents: [makeAgent("worker")],
            ctx: { pi: { events: createEventBus() }, cwd: tempDir, currentSessionId: "session-1" },
            artifactConfig: DISABLED_ARTIFACT_CONFIG,
          }));

      assert.equal(result.isError, true);
      assert.match(result.content[0]?.text ?? "", /runner\.stderr\.log/);
      assert.equal(fs.existsSync(getAsyncConfigPath(id)), false);
      assert.equal(mockPi.callCount(), 0);
    });
  }

  it("preserves a config already waiting for another runner", () => {
    const id = `config-collision-${Date.now()}`;
    const config = getAsyncConfigPath(id);
    fs.mkdirSync(TEMP_ROOT_DIR, { recursive: true });
    const reservation = reserveFreshRun(() => id);
    fs.writeFileSync(config, "original", { flag: "wx" });
    try {
      const result = launchSingle(id, reservation);
      assert.equal(result.isError, true);
      assert.match(result.content[0]?.text ?? "", /EEXIST/);
      assert.equal(fs.readFileSync(config, "utf8"), "original");
    } finally {
      fs.rmSync(config, { force: true });
    }
  });

  for (const failure of ["throw", "no pid", "replacement"] as const) {
    it(`cleans up only the owned runner config on spawn failure (${failure})`, (t) => {
      const id = `config-spawn-${Date.now()}`;
      const config = getAsyncConfigPath(id);
      let mode: number | undefined;
      const mock = t.mock.method(childProcess, "spawn", () => {
        mode = fs.statSync(config).mode & 0o777;
        if (failure === "no pid") return new ChildProcess();
        if (failure === "replacement") {
          fs.renameSync(config, path.join(tempDir, "moved"));
          fs.writeFileSync(config, "replacement");
        }
        throw new Error("forced spawn failure");
      });
      syncBuiltinESMExports();
      try {
        const result = launchSingle(id);
        assert.equal(result.isError, true);
        assert.match(
          result.content[0]?.text ?? "",
          failure === "no pid" ? /did not produce a pid/ : /forced spawn failure/,
        );
        assert.equal(mock.mock.callCount(), 1);
        if (failure === "replacement") assert.equal(fs.readFileSync(config, "utf8"), "replacement");
        else assert.equal(fs.existsSync(config), false);
        if (process.platform !== "win32") assert.equal(mode, 0o600);
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
        fs.rmSync(config, { force: true });
      }
    });
  }

  it("leaves the config for a live runner when unref throws after spawn", async (t) => {
    const id = `config-handoff-${Date.now()}`;
    mockPi.onCall({ output: "consumed" });
    const mock = t.mock.method(ChildProcess.prototype, "unref", () => {
      throw new Error("forced unref failure");
    });
    const result = launchSingle(id);
    mock.mock.restore();
    assert.match(result.content[0]?.text ?? "", /forced unref failure/);
    const payload = await readAsyncPayload(id);
    assert.equal(payload.success, true);
    assert.equal(mockPi.callCount(), 1);
    assert.equal(fs.existsSync(getAsyncConfigPath(id)), false);
  });

  it("returns a tool error when the detached runner config cannot be written", () => {
    const id = `async-write-fail-${Date.now().toString(36)}`;
    assert.ok(TEMP_ROOT_DIR, "TEMP_ROOT_DIR should be available for async tests");
    const reservation = reserveFreshRun(() => id);
    fs.mkdirSync(path.join(TEMP_ROOT_DIR, `async-cfg-${id}.json`), { recursive: true });

    const result = executeAsyncSingle(id, {
      reservation,
      agent: "worker",
      task: "Do work",
      agentConfig: makeAgent("worker"),
      ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-1" },
      artifactConfig: DISABLED_ARTIFACT_CONFIG,
      sessionRoot: path.join(tempDir, "sessions"),
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /Failed to start async run/);
    assert.match(result.content[0]?.text ?? "", /async-cfg-/);
  });

  it("returns a tool error when an async run uses a missing cwd", () => {
    const id = `async-missing-cwd-${Date.now().toString(36)}`;
    const missingCwd = path.join(tempDir, "missing-cwd");

    const singleResult = executeAsyncSingle(id, {
      agent: "worker",
      task: "Do work",
      agentConfig: makeAgent("worker"),
      ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-1" },
      cwd: missingCwd,
      artifactConfig: DISABLED_ARTIFACT_CONFIG,
      sessionRoot: path.join(tempDir, "sessions"),
    });

    assert.equal(singleResult.isError, true);
    assert.match(singleResult.content[0]?.text ?? "", /Failed to start async run/);
    assert.match(singleResult.content[0]?.text ?? "", /cwd does not exist/);

    const parallelId = `async-missing-cwd-parallel-${Date.now().toString(36)}`;
    const parallelResult = executeAsyncParallel(parallelId, {
      tasks: [{ agent: "worker", task: "Do work" }],
      agents: [makeAgent("worker")],
      ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-1" },
      cwd: missingCwd,
      artifactConfig: DISABLED_ARTIFACT_CONFIG,
      sessionRoot: path.join(tempDir, "sessions"),
    });

    assert.equal(parallelResult.isError, true);
    assert.match(parallelResult.content[0]?.text ?? "", /Failed to start async parallel/);
    assert.match(parallelResult.content[0]?.text ?? "", /cwd does not exist/);
  });

  it("returns a tool error when the async runner process cannot spawn", () => {
    const originalExecPath = process.execPath;
    const pathKey = process.platform === "win32" ? "Path" : "PATH";
    const originalPath = process.env[pathKey];
    process.execPath = path.join(tempDir, process.platform === "win32" ? "pi.exe" : "pi");
    process.env[pathKey] = tempDir;
    try {
      const id = `async-spawn-fail-${Date.now().toString(36)}`;
      const result = executeAsyncSingle(id, {
        agent: "worker",
        task: "Do work",
        agentConfig: makeAgent("worker"),
        ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-1" },
        artifactConfig: DISABLED_ARTIFACT_CONFIG,
        sessionRoot: path.join(tempDir, "sessions"),
      });

      assert.equal(result.isError, true);
      assert.match(result.content[0]?.text ?? "", /Failed to start async run/);
      assert.match(result.content[0]?.text ?? "", /async runner did not produce a pid/);
    } finally {
      process.execPath = originalExecPath;
      if (originalPath === undefined) {
        delete process.env[pathKey];
      } else {
        process.env[pathKey] = originalPath;
      }
    }
  });
});
