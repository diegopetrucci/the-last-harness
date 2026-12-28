/**
 * Stateless helpers shared by the native-result-lifecycle integration suites.
 *
 * This module intentionally does not register tests or create mutable test
 * fixtures. Each suite owns its mock process, temporary directory, and hooks.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ASYNC_DIR,
  RESULTS_DIR,
  type Details,
  type SingleResult,
  type AsyncStatus,
} from "../../src/shared/types.ts";
import { parsePersistedAsyncStatus } from "../../src/runs/background/async-status-boundary.ts";
import type { MockPi, TestExecutor, TestExecutorModule, TestExecutorResult } from "./helpers.ts";
import { makeAgent, makeSubagentState, tryImport } from "./helpers.ts";
import { type ScaledMs, scaleTestTimeout } from "./scale-timeout.ts";
import {
  startedMockPiPids,
  waitForAsyncState as waitForAsyncDirState,
  waitForAsyncStatusPredicate as waitForAsyncDirStatusPredicate,
  waitForMarker,
  waitForMockPiArgs,
  waitForMockPiCall as waitForRecordedMockPiCall,
} from "./async-execution-helpers.ts";

export { startedMockPiPids };

type NativeResult = Partial<
  Pick<
    SingleResult,
    | "agent"
    | "finalOutput"
    | "outputMode"
    | "savedOutputPath"
    | "outputSaveError"
    | "attemptedModels"
    | "modelFallbackNotice"
    | "sessionFile"
    | "artifactPaths"
  >
> & {
  truncation?: Partial<Pick<NonNullable<SingleResult["truncation"]>, "truncated">>;
};

export type ExecutorResult = TestExecutorResult<
  Partial<Pick<Details, "mode" | "runId" | "asyncId">> & { results?: NativeResult[] }
>;
export type NativeExecutor = TestExecutor<ExecutorResult>;
type ExecutorModule = TestExecutorModule<ExecutorResult>;

export interface NativeExecutorOptions {
  agents?: ReturnType<typeof makeAgent>[];
  config?: Record<string, unknown>;
  /** Native-result suites exercise the awaited runner lifecycle. */
  kill?: (pid: number, signal?: NodeJS.Signals | 0) => boolean;
}

type NativeExecutorState = ReturnType<typeof makeSubagentState>;

const executorMod = await tryImport<ExecutorModule>("./src/extension/subagent-executor.ts");
const createSubagentExecutor = executorMod.createSubagentExecutor;

export function normalizePathForComparison(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function createRecordingEventBus() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const emitted: Array<{ channel: string; payload: unknown }> = [];
  const bus = {
    emitted,
    on(channel: string, handler: (payload: unknown) => void) {
      const channelListeners = listeners.get(channel) ?? new Set();
      channelListeners.add(handler);
      listeners.set(channel, channelListeners);
      return () => {
        channelListeners.delete(handler);
        if (channelListeners.size === 0) listeners.delete(channel);
      };
    },
    emit(channel: string, payload: unknown) {
      emitted.push({ channel, payload });
      for (const handler of listeners.get(channel) ?? []) {
        handler(payload);
      }
    },
  };
  return bus;
}

export function readMockCallArgs(mockPi: MockPi, index: number): Promise<string[]> {
  return waitForMockPiArgs(mockPi, index, scaleTestTimeout(10_000));
}

export function waitForFile(
  filePath: string,
  timeoutMs: ScaledMs = scaleTestTimeout(10_000),
): Promise<void> {
  return waitForMarker(filePath, timeoutMs);
}

export function waitForAsyncState(
  runId: string,
  expected: string,
  timeoutMs: ScaledMs = scaleTestTimeout(10_000),
): Promise<void> {
  return waitForAsyncDirState(path.join(ASYNC_DIR, runId), expected, timeoutMs);
}

type AsyncStatusProbe = Partial<
  Pick<AsyncStatus, "state" | "currentStep" | "sessionFile" | "steps">
>;

export async function waitForAsyncStatusPredicate(
  runId: string,
  predicate: (status: AsyncStatusProbe) => boolean,
  label: string,
  timeoutMs: ScaledMs = scaleTestTimeout(10_000),
): Promise<void> {
  await waitForAsyncDirStatusPredicate(
    path.join(ASYNC_DIR, runId),
    (status) => predicate(status),
    label,
    timeoutMs,
  );
}

export function readAsyncStatusJson<K extends keyof AsyncStatus>(
  runId: string,
): Pick<AsyncStatus, K> {
  const asyncDir = path.join(ASYNC_DIR, runId);
  const statusPath = path.join(asyncDir, "status.json");
  const status: unknown = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
  assert.ok(typeof status === "object" && status !== null && !Array.isArray(status));
  // Validate a copy so raw field-presence assertions remain observable.
  parsePersistedAsyncStatus(structuredClone(status), asyncDir, statusPath);
  return status as Pick<AsyncStatus, K>;
}

export async function waitForMockPiCall(
  mockPi: MockPi,
  index: number,
  timeoutMs: ScaledMs = scaleTestTimeout(10_000),
): Promise<void> {
  await waitForRecordedMockPiCall(mockPi, index, timeoutMs);
}

export async function waitForRevivedAsyncResult(
  result: ExecutorResult,
  timeoutMs = scaleTestTimeout(10_000),
): Promise<string> {
  const revivedId = result.details?.asyncId;
  assert.ok(revivedId, "expected revived async id");
  const resultPath = path.join(RESULTS_DIR, `${revivedId}.json`);
  await waitForFile(resultPath, timeoutMs);
  return revivedId;
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ESRCH"
    );
  }
}

export function makeNativeResultLifecycleExecutor(
  tempDir: string,
  options: NativeExecutorOptions = {},
): {
  executor: NativeExecutor;
  events: ReturnType<typeof createRecordingEventBus>;
  state: NativeExecutorState;
} {
  const events = createRecordingEventBus();
  const state = makeSubagentState({ baseCwd: tempDir });
  const executor = createSubagentExecutor({
    pi: {
      events,
      getSessionName: () => "orchestrator",
      setSessionName: () => {},
    },
    state,
    config: options.config ?? {},
    tempArtifactsDir: tempDir,
    getSubagentSessionRoot: () => tempDir,
    expandTilde: (value: string) => value,
    discoverAgents: () => ({
      agents: options.agents ?? [makeAgent("worker")],
      // These suites assert the native envelope and lifecycle
      // controls; opt into the documented bridge explicitly.
    }),
    kill: options.kill,
  });
  return { executor, events, state };
}
