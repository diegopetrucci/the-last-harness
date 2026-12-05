/**
 * Shared infrastructure for the async-execution integration test suite.
 *
 * Extracted from async-execution.test.ts to allow the suite to be split into
 * multiple thematic files without duplicating setup code.  This module is NOT
 * a test file (no *.test.ts suffix) so suite-discovery in
 * scripts/run-subagents-tests.mjs does not pick it up.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { removeTempDir, tryImport } from "./helpers.ts";
import type { MockPi } from "./helpers.ts";
import { type ScaledMs, scaleTestTimeout } from "./scale-timeout.ts";
import { SUBAGENT_ASYNC_STARTED_EVENT } from "../../src/shared/types.ts";
import type { AsyncResultArtifact, AsyncStatus } from "../../src/shared/types.ts";

export type { MockPi };

// ---------------------------------------------------------------------------
// Shared interfaces
// ---------------------------------------------------------------------------

export interface AsyncExecutionResult {
  content: Array<{ text?: string }>;
  isError?: boolean;
  details: { asyncId?: string; timeoutMs?: number; deadlineAt?: number };
}

/** Alias for live writer output; fields stay in sync with AsyncResultArtifact. */
export type AsyncResultPayload = AsyncResultArtifact;

/**
 * Typed directly from the production AsyncStatus so test fixtures stay in sync.
 * status.json is written by the async runner as AsyncStatus (src/shared/types.ts).
 */
export type AsyncStatusPayload = AsyncStatus;

export interface MockPiCallRecord {
  args?: string[];
  systemPrompts?: Array<{ mode?: string; path?: string; text?: string; error?: string }>;
}

export interface WaitForMockPiCallOptions {
  /** Stop polling with a diagnostic if this async result reaches a terminal state first. */
  terminalResultPath?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Private module-level interfaces for tryImport
// ---------------------------------------------------------------------------

interface AsyncExecutionModule {
  isAsyncAvailable(): boolean;
  executeAsyncSingle(id: string, params: Record<string, unknown>): AsyncExecutionResult;
  executeAsyncParallel(id: string, params: Record<string, unknown>): AsyncExecutionResult;
}

interface UtilsModule {
  readStatus(dir: string): AsyncStatus | null;
}

interface TypesModule {
  ASYNC_DIR: string;
  RESULTS_DIR: string;
  TEMP_ROOT_DIR: string;
}

interface ExecutorModule {
  createSubagentExecutor: (...args: unknown[]) => {
    execute: (...args: unknown[]) => Promise<{
      content: Array<{ text?: string }>;
      isError?: boolean;
      details?: { asyncId?: string };
    }>;
  };
}

interface ControlChannelModule {
  requestAsyncInterrupt(
    asyncDir: string,
    payload?: { ts?: number; source?: string; reason?: string },
  ): string;
}

// ---------------------------------------------------------------------------
// Module-level imports (shared across all test files)
// ---------------------------------------------------------------------------

const asyncMod = await tryImport<AsyncExecutionModule>("./src/runs/background/async-execution.ts");
const utils = await tryImport<UtilsModule>("./src/shared/utils.ts");
const typesMod = await tryImport<TypesModule>("./src/shared/types.ts");
const executorMod = await tryImport<ExecutorModule>("./src/extension/subagent-executor.ts");
const controlChannelMod = await tryImport<ControlChannelModule>(
  "./src/runs/background/control-channel.ts",
);

export const isAsyncAvailable = asyncMod.isAsyncAvailable;
export const readStatus = utils.readStatus;
export const ASYNC_DIR = typesMod.ASYNC_DIR;
export const RESULTS_DIR = typesMod.RESULTS_DIR;
export const TEMP_ROOT_DIR = typesMod.TEMP_ROOT_DIR;
export const requestAsyncInterrupt = controlChannelMod.requestAsyncInterrupt;

// ---------------------------------------------------------------------------
// Launch seams wrapped by the temp-dir teardown tracker
// ---------------------------------------------------------------------------

// A detached runner emits SUBAGENT_ASYNC_STARTED_EVENT with its pid
// synchronously after spawn and unlinks its config before its first status
// write, so the launch event is the only gap-free way for the test process to
// learn which pids it started. teardownAsyncTestTempDir reaps from that record.

export function executeAsyncSingle(
  id: string,
  params: Record<string, unknown>,
): AsyncExecutionResult {
  return asyncMod.executeAsyncSingle(id, trackAsyncLaunchParams(params));
}

export function executeAsyncParallel(
  id: string,
  params: Record<string, unknown>,
): AsyncExecutionResult {
  return asyncMod.executeAsyncParallel(id, trackAsyncLaunchParams(params));
}

export function createSubagentExecutor(
  deps: unknown,
  ...rest: unknown[]
): ReturnType<ExecutorModule["createSubagentExecutor"]> {
  return executorMod.createSubagentExecutor(
    isRecord(deps) ? trackAsyncExecutorDeps(deps) : deps,
    ...rest,
  );
}

assert.equal(isAsyncAvailable(), true, "required async runner module is unavailable");

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// Wait / polling helpers
// ---------------------------------------------------------------------------

export async function waitForAsyncResultFile(
  id: string,
  timeoutMs: ScaledMs = scaleTestTimeout(15_000),
): Promise<string> {
  const resultPath = path.join(RESULTS_DIR, `${id}.json`);
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(resultPath)) {
    if (Date.now() > deadline)
      assert.fail(`Timed out waiting for async result file: ${resultPath}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return resultPath;
}

export async function waitForAsyncState(
  asyncDir: string,
  state: string,
  timeoutMs: ScaledMs = scaleTestTimeout(15_000),
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (readStatus(asyncDir)?.state !== state) {
    if (Date.now() > deadline)
      assert.fail(`Timed out waiting for async state '${state}' in ${asyncDir}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function waitForMarker(
  markerPath: string,
  timeoutMs: ScaledMs = scaleTestTimeout(10_000),
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(markerPath)) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for marker: ${markerPath}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export async function waitForAsyncStatusPredicate(
  asyncDir: string,
  predicate: (status: AsyncStatusPayload) => boolean,
  label: string,
  timeoutMs: ScaledMs = scaleTestTimeout(15_000),
): Promise<AsyncStatusPayload> {
  const statusPath = path.join(asyncDir, "status.json");
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (fs.existsSync(statusPath)) {
      const status = readStatus(asyncDir);
      if (status && predicate(status)) return status;
    }
    if (Date.now() > deadline)
      assert.fail(`Timed out waiting for async status predicate '${label}' in ${asyncDir}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function waitForAsyncControlCondition(
  asyncDir: string,
  predicate: (status: AsyncStatusPayload, eventText: string) => boolean,
  timeoutMs: ScaledMs = scaleTestTimeout(10_000),
): Promise<{ status: AsyncStatusPayload; eventText: string }> {
  const eventsPath = path.join(asyncDir, "events.jsonl");
  const statusPath = path.join(asyncDir, "status.json");
  const resultPath = path.join(RESULTS_DIR, `${path.basename(asyncDir)}.json`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const eventText = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, "utf-8") : "";
    if (fs.existsSync(statusPath)) {
      const status = readStatus(asyncDir);
      if (status && predicate(status, eventText)) return { status, eventText };
    }
    if (fs.existsSync(resultPath)) {
      assert.fail(`run completed before control condition was observed in ${asyncDir}`);
    }
    if (Date.now() > deadline)
      assert.fail(`Timed out waiting for control condition in ${asyncDir}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function readTerminalMockPiWaitResult(
  resultPath: string,
): { state: string; summary?: string; error?: string; timedOut?: boolean } | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
  } catch {
    // A result writer may still be publishing the file. Keep polling until the
    // next pass rather than turning a transient partial read into a diagnostic.
    return undefined;
  }
  if (!isRecord(payload) || typeof payload.state !== "string") return undefined;
  if (["queued", "running", "pausing"].includes(payload.state)) return undefined;
  return {
    state: payload.state,
    ...(typeof payload.summary === "string" ? { summary: payload.summary } : {}),
    ...(typeof payload.error === "string" ? { error: payload.error } : {}),
    ...(payload.timedOut === true ? { timedOut: true } : {}),
  };
}

export async function waitForMockPiCall(
  mockPi: MockPi,
  index: number,
  timeoutMs: ScaledMs = scaleTestTimeout(30_000),
  options: WaitForMockPiCallOptions = {},
): Promise<{ args: string[]; systemPrompts: NonNullable<MockPiCallRecord["systemPrompts"]> }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const callFile = fs
      .readdirSync(mockPi.dir)
      .filter((name) => name.startsWith("call-") && name.endsWith(".json"))
      .sort()
      .at(index);
    if (callFile) {
      const payload = JSON.parse(
        fs.readFileSync(path.join(mockPi.dir, callFile), "utf-8"),
      ) as MockPiCallRecord;
      assert.ok(Array.isArray(payload.args), "expected recorded args");
      return { args: payload.args, systemPrompts: payload.systemPrompts ?? [] };
    }
    if (options.terminalResultPath && fs.existsSync(options.terminalResultPath)) {
      const terminal = readTerminalMockPiWaitResult(options.terminalResultPath);
      if (terminal) {
        const detail = [
          `state=${terminal.state}`,
          terminal.timedOut ? "timedOut=true" : undefined,
          terminal.error ? `error=${terminal.error}` : undefined,
          terminal.summary ? `summary=${terminal.summary}` : undefined,
        ]
          .filter((value): value is string => value !== undefined)
          .join(", ");
        assert.fail(
          `Async result ${options.terminalResultPath} reached terminal state before recorded mock pi call ${index}: ${detail}`,
        );
      }
    }
    if (Date.now() > deadline) assert.fail(`Timed out waiting for recorded mock pi call ${index}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function waitForMockPiArgs(
  mockPi: MockPi,
  index: number,
  timeoutMs: ScaledMs = scaleTestTimeout(30_000),
): Promise<string[]> {
  return (await waitForMockPiCall(mockPi, index, timeoutMs)).args;
}

export function readLastMockPiArgs(mockPi: MockPi): string[] {
  const callFile = fs
    .readdirSync(mockPi.dir)
    .filter((name) => name.startsWith("call-") && name.endsWith(".json"))
    .sort()
    .at(-1);
  assert.ok(callFile, "expected a recorded mock pi call");
  const payload = JSON.parse(
    fs.readFileSync(path.join(mockPi.dir, callFile), "utf-8"),
  ) as MockPiCallRecord;
  assert.ok(Array.isArray(payload.args), "expected recorded args");
  return payload.args;
}

export function readMockPiArgs(mockPi: MockPi, index: number): string[] {
  const callFile = fs
    .readdirSync(mockPi.dir)
    .filter((name) => name.startsWith("call-") && name.endsWith(".json"))
    .sort()
    .at(index);
  assert.ok(callFile, `expected recorded call ${index}`);
  const payload = JSON.parse(
    fs.readFileSync(path.join(mockPi.dir, callFile), "utf-8"),
  ) as MockPiCallRecord;
  assert.ok(Array.isArray(payload.args), "expected recorded args");
  return payload.args;
}

export function startedMockPiPids(mockPi: MockPi): number[] {
  return fs
    .readdirSync(mockPi.dir)
    .filter((name) => name.startsWith("call-") && name.endsWith(".json"))
    .map((name) => Number(name.split("-")[2]))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

export async function waitForMockPiSignal(
  mockPi: MockPi,
  pid: number,
  signal: "SIGINT" | "SIGTERM",
  timeoutMs: ScaledMs = scaleTestTimeout(10_000),
): Promise<void> {
  const signalLogPath = path.join(mockPi.dir, `signals-${pid}.jsonl`);
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (fs.existsSync(signalLogPath)) {
      const entries = fs
        .readFileSync(signalLogPath, "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { signal?: string });
      if (entries.some((entry) => entry.signal === signal)) return;
    }
    if (Date.now() > deadline)
      assert.fail(`Timed out waiting for mock pid ${pid} to record ${signal}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export function assertPidExited(pid: number | undefined, label: string): void {
  assert.ok(typeof pid === "number" && pid > 0, `expected pid for ${label}`);
  try {
    process.kill(pid, 0);
    assert.fail(`Expected ${label} pid ${pid} to be gone`);
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
  }
}

export async function waitForPidsToExit(
  pids: Array<number | undefined>,
  label: string,
  timeoutMs: ScaledMs = scaleTestTimeout(10_000),
): Promise<void> {
  const live = pids.filter((pid): pid is number => typeof pid === "number" && pid > 0);
  const deadline = Date.now() + timeoutMs;
  while (
    live.some((pid) => {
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
    })
  ) {
    if (Date.now() > deadline) {
      assert.fail(`Timed out waiting for ${label} to exit: ${live.join(", ")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// ---------------------------------------------------------------------------
// Temp-dir teardown reaping
// ---------------------------------------------------------------------------

/**
 * A detached async run observed at a launch seam in this test process.
 *
 * The pid comes from SUBAGENT_ASYNC_STARTED_EVENT, which the launch path emits
 * synchronously after spawn, so a runner is tracked from the moment it exists.
 */
interface TrackedAsyncLaunch {
  pid: number;
  /** Diagnostic label: the run's async directory when the event carried one. */
  label: string;
  /** Paths the launch reported, used to attribute it to a test temp dir. */
  ownedPaths: string[];
  /**
   * Set once the leader pid is observed gone. From then on the pid is retired:
   * no later pass probes or signals it, because the OS may already have handed
   * the number to an unrelated process. On POSIX a still-live process group
   * stays tracked, so descendants are still reaped through the group signal.
   */
  leaderExited?: boolean;
}

/** Launches seen by this process, drained by {@link teardownAsyncTestTempDir}. */
const trackedLaunches: TrackedAsyncLaunch[] = [];

/**
 * Bounded waits used by {@link teardownAsyncTestTempDir}. Every value is passed
 * through `scaleTestTimeout` at call time.
 */
const TEARDOWN_RUNNER_SETTLE_MS = 1_000;
const TEARDOWN_RUNNER_TERM_MS = 1_000;
const TEARDOWN_RUNNER_KILL_MS = 2_000;
/** Quiet window with no new or live mock-Pi ownership record before removal. */
const TEARDOWN_MOCK_PI_SETTLE_MS = 200;
/** Overall bound on the mock-Pi settle loop. */
const TEARDOWN_MOCK_PI_LIMIT_MS = 10_000;
const TEARDOWN_POLL_MS = 25;

const IS_WINDOWS = process.platform === "win32";

/**
 * mock-Pi fixture records that name a process the fixture owns, mirroring the
 * ownership scan in test/support/mock-pi.ts.
 */
const MOCK_PI_OWNERSHIP_PATTERNS = [
  /^(?:call|stale-call)-\d+-(\d+)-.+\.json$/,
  /^owner-(\d+)\.json$/,
  /^descendants-(\d+)\.json$/,
];

function positivePid(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function recordPath(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function pushPath(target: string[], value: unknown): void {
  if (typeof value === "string" && value.length > 0) target.push(value);
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function recordRunnerLaunch(payload: unknown, scopePaths: readonly string[]): void {
  if (!isRecord(payload)) return;
  const pid = positivePid(payload.pid);
  if (pid === undefined || pid === process.pid) return;
  if (trackedLaunches.some((launch) => launch.pid === pid)) return;
  const ownedPaths = [recordPath(payload, "cwd"), ...scopePaths].filter(
    (value): value is string => value !== undefined,
  );
  trackedLaunches.push({
    pid,
    label: recordPath(payload, "asyncDir") ?? `pid ${pid}`,
    ownedPaths,
  });
}

const LAUNCH_SCOPE_KEYS = [
  "cwd",
  "sessionRoot",
  "sessionFile",
  "artifactsDir",
  "tempArtifactsDir",
  "sessionFilesByFlatIndex",
] as const;

/** Paths a launch call reports, used to attribute its runner to a temp dir. */
function launchScopePaths(params: Record<string, unknown>): string[] {
  const paths: string[] = [];
  if (isRecord(params.ctx)) pushPath(paths, params.ctx.cwd);
  for (const key of LAUNCH_SCOPE_KEYS) {
    const value = params[key];
    if (Array.isArray(value)) {
      for (const entry of value) pushPath(paths, entry);
      continue;
    }
    pushPath(paths, value);
  }
  if (Array.isArray(params.tasks)) {
    for (const task of params.tasks) {
      if (isRecord(task)) pushPath(paths, task.cwd);
    }
  }
  return paths;
}

/** Event bus a tracked launch is recorded through. */
export interface TrackedLaunchEvents {
  emit(channel: string, payload: Record<string, unknown>): void;
}

/** True for the event-bus records the launch seams expose on `ctx.pi`/`deps.pi`. */
function isTrackableEvents(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.emit === "function";
}

/**
 * Wrap an event bus so a launch emitted through it is recorded for teardown.
 *
 * Exported for the helper regression tests. The launch seams pass plain event
 * bus records, so a shallow copy keeps every member while replacing `emit`.
 */
export function trackAsyncLaunchEvents(
  events: Record<string, unknown>,
  scopePaths: readonly string[],
): TrackedLaunchEvents {
  const forward: (channel: string, payload: Record<string, unknown>) => void =
    typeof events.emit === "function" ? events.emit.bind(events) : () => {};
  return {
    ...events,
    emit(channel, payload) {
      if (channel === SUBAGENT_ASYNC_STARTED_EVENT) recordRunnerLaunch(payload, scopePaths);
      forward(channel, payload);
    },
  };
}

function trackAsyncLaunchParams(params: Record<string, unknown>): Record<string, unknown> {
  const ctx = isRecord(params.ctx) ? params.ctx : undefined;
  const pi = ctx && isRecord(ctx.pi) ? ctx.pi : undefined;
  if (!ctx || !pi || !isTrackableEvents(pi.events)) return params;
  return {
    ...params,
    ctx: {
      ...ctx,
      pi: { ...pi, events: trackAsyncLaunchEvents(pi.events, launchScopePaths(params)) },
    },
  };
}

function trackAsyncExecutorDeps(deps: Record<string, unknown>): Record<string, unknown> {
  const pi = isRecord(deps.pi) ? deps.pi : undefined;
  if (!pi || !isTrackableEvents(pi.events)) return deps;
  const scopePaths: string[] = [];
  pushPath(scopePaths, deps.baseCwd);
  pushPath(scopePaths, deps.tempArtifactsDir);
  if (isRecord(deps.state)) pushPath(scopePaths, deps.state.baseCwd);
  return {
    ...deps,
    pi: { ...pi, events: trackAsyncLaunchEvents(pi.events, scopePaths) },
  };
}

/**
 * Take the launches attributable to `tempDir` out of the registry.
 *
 * Launches for other directories stay available for their own teardown; ones
 * whose runner already exited are dropped so a later teardown cannot signal a
 * pid that an unrelated process may have reused.
 */
function takeLaunchesFor(tempDir: string): TrackedAsyncLaunch[] {
  const launches: TrackedAsyncLaunch[] = [];
  for (let index = trackedLaunches.length - 1; index >= 0; index -= 1) {
    const launch = trackedLaunches[index]!;
    if (!launch.ownedPaths.some((ownedPath) => isPathInside(tempDir, ownedPath))) continue;
    launches.push(launch);
    trackedLaunches.splice(index, 1);
  }
  for (let index = trackedLaunches.length - 1; index >= 0; index -= 1) {
    if (!launchIsLive(trackedLaunches[index]!)) trackedLaunches.splice(index, 1);
  }
  return launches;
}

function pidExists(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    // EPERM (and anything else unexpected) means the process exists but is not
    // ours to probe; only ESRCH proves it is gone.
    return !(error instanceof Error && (error as NodeJS.ErrnoException).code === "ESRCH");
  }
}

/**
 * Liveness probe for a detached runner: true while the launch has something
 * left to reap.
 *
 * The leader pid is probed only until it is first observed gone, and that probe
 * retires it permanently, so no later pass can probe or signal a number the OS
 * may already have handed to an unrelated process. On POSIX the runner leads
 * its own process group, so a still-live group of a retired leader stays
 * tracked and is reaped through the group signal; the plain pid probe keeps a
 * non-detached runner visible.
 */
function launchIsLive(launch: TrackedAsyncLaunch): boolean {
  if (launch.pid === process.pid) return false;
  if (!launch.leaderExited) {
    if (!pidExists(launch.pid)) launch.leaderExited = true;
    else return true;
  }
  return !IS_WINDOWS && pidExists(-launch.pid);
}

/** Signal a live launch: its whole group on POSIX, plus its still-live pid. */
function signalLaunch(launch: TrackedAsyncLaunch, signal: NodeJS.Signals): void {
  const targets = IS_WINDOWS ? [] : [-launch.pid];
  // A leader pid observed exited is retired: only its group can be signalled.
  if (!launch.leaderExited) targets.push(launch.pid);
  for (const target of targets) {
    try {
      process.kill(target, signal);
    } catch {
      // Best effort: the runner can exit between the liveness probe and the signal.
    }
  }
}

/** Launches with something left to reap, re-probed (and retired) on every call. */
function liveLaunches(launches: readonly TrackedAsyncLaunch[]): TrackedAsyncLaunch[] {
  return launches.filter((launch) => launchIsLive(launch));
}

async function waitForLaunchesGone(
  launches: readonly TrackedAsyncLaunch[],
  timeoutMs: ScaledMs,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (liveLaunches(launches).length === 0) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, TEARDOWN_POLL_MS));
  }
}

const RUNNER_REAP_STEPS: ReadonlyArray<{ signal?: NodeJS.Signals; timeoutMs: number }> = [
  { timeoutMs: TEARDOWN_RUNNER_SETTLE_MS },
  { signal: "SIGTERM", timeoutMs: TEARDOWN_RUNNER_TERM_MS },
  { signal: "SIGKILL", timeoutMs: TEARDOWN_RUNNER_KILL_MS },
];

async function reapRunnerPids(launches: readonly TrackedAsyncLaunch[]): Promise<void> {
  if (liveLaunches(launches).length === 0) return;
  for (const step of RUNNER_REAP_STEPS) {
    if (step.signal) {
      // Re-probe before escalating: a leader observed exiting is retired here,
      // so only launches that are still live receive the signal.
      for (const launch of liveLaunches(launches)) signalLaunch(launch, step.signal);
    }
    if (await waitForLaunchesGone(launches, scaleTestTimeout(step.timeoutMs))) return;
  }
  const survivors = launches
    .filter((launch) => launchIsLive(launch))
    .map((launch) => `${launch.label} (pid ${launch.pid})`);
  assert.fail(`Async runners survived SIGKILL during temp-dir teardown: ${survivors.join(", ")}`);
}

interface MockPiOwnershipSnapshot {
  /** Stable signature of the ownership records present, for new-record detection. */
  signature: string;
  livePids: number[];
}

function scanMockPiOwnership(queueDir: string): MockPiOwnershipSnapshot {
  let entries: string[];
  try {
    entries = fs.readdirSync(queueDir).sort();
  } catch {
    // A queue dir that is already gone has nothing left to settle.
    return { signature: "", livePids: [] };
  }
  const pids = new Set<number>();
  for (const entry of entries) {
    for (const pattern of MOCK_PI_OWNERSHIP_PATTERNS) {
      const match = entry.match(pattern);
      const pid = match ? positivePid(Number(match[1])) : undefined;
      if (pid !== undefined) pids.add(pid);
    }
  }
  return {
    signature: entries.join("\n"),
    livePids: [...pids].filter((pid) => pid !== process.pid && pidExists(pid)),
  };
}

/**
 * Settle mock-Pi children before the temp dir goes away.
 *
 * `mockPi.cleanup()` returns after a single ownership scan when no record
 * exists yet (test/support/mock-pi.ts), so a child a runner spawned just before
 * teardown reaped that runner can register afterwards and outlive the parent.
 * Re-run cleanup while a new or live ownership record appears, and stop once a
 * quiet window passes with neither.
 */
async function settleMockPiChildren(mockPi: MockPi, tempDir: string): Promise<void> {
  const settleMs = scaleTestTimeout(TEARDOWN_MOCK_PI_SETTLE_MS);
  const deadline = Date.now() + scaleTestTimeout(TEARDOWN_MOCK_PI_LIMIT_MS);
  let previousSignature: string | undefined;
  let quietSince: number | undefined;
  for (;;) {
    await mockPi.cleanup();
    const snapshot = scanMockPiOwnership(mockPi.dir);
    const quiet = snapshot.livePids.length === 0 && snapshot.signature === previousSignature;
    const now = Date.now();
    quietSince = quiet ? (quietSince ?? now) : undefined;
    if (quietSince !== undefined && now - quietSince >= settleMs) return;
    assert.ok(
      now < deadline,
      `Mock Pi children did not settle before temp-dir teardown of ${tempDir}`,
    );
    previousSignature = snapshot.signature;
    await new Promise((resolve) => setTimeout(resolve, TEARDOWN_POLL_MS));
  }
}

/**
 * Tear down one async-execution test temp directory.
 *
 * The runner is spawned detached and writes session, result and output files
 * inside the test tempDir with recursive mkdir, and the mock-Pi children it
 * starts do the same. Removing tempDir while either is still alive races with
 * those writers and recreates the removed directory (issue #926).
 *
 * This helper therefore, in order:
 *
 * 1. takes the runners launched for `tempDir` out of the launch-time registry
 *    (see {@link trackAsyncLaunchEvents}) — status.json and the run config are
 *    no longer consulted, because the runner unlinks its config before its
 *    first status write and a starting runner would be invisible;
 * 2. waits for those runners to exit, then escalates SIGTERM and finally
 *    SIGKILL (POSIX signals the detached group as well as the pid), re-probing
 *    liveness before each escalation and retiring a leader pid for good once it
 *    is observed exiting, so it is never probed or signalled again;
 * 3. re-runs `mockPi.cleanup()` until a short scaled quiet window passes with
 *    no new or live mock-Pi ownership record, so a child that registers after
 *    its runner is gone is still reaped;
 * 4. removes `tempDir`.
 *
 * Only launches this process made for `tempDir` are signalled: ASYNC_DIR is
 * shared by concurrently running test files in the same lane.
 */
export async function teardownAsyncTestTempDir(tempDir: string, mockPi: MockPi): Promise<void> {
  await reapRunnerPids(takeLaunchesFor(tempDir));
  await settleMockPiChildren(mockPi, tempDir);
  removeTempDir(tempDir);
}

// ---------------------------------------------------------------------------
// Lifecycle lock helpers
// ---------------------------------------------------------------------------

function lifecycleLockDir(asyncDir: string): string {
  return path.join(asyncDir, ".lifecycle-transition.lock");
}

export async function writeLifecycleLock(asyncDir: string): Promise<void> {
  const lockDir = lifecycleLockDir(asyncDir);
  const timeoutMs = scaleTestTimeout(10_000);
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? (error as NodeJS.ErrnoException).code
          : undefined;
      if (code !== "EEXIST") throw error;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`Timed out acquiring lifecycle lock '${lockDir}' after ${timeoutMs}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, remainingMs)));
    }
  }

  fs.writeFileSync(
    path.join(lockDir, "owner.json"),
    JSON.stringify({ pid: 999999, acquiredAt: Date.now() }, null, 2),
    "utf-8",
  );
}

export function removeLifecycleLock(asyncDir: string): void {
  fs.rmSync(lifecycleLockDir(asyncDir), { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// readAsyncPayload – thin wrapper used across all suites
// ---------------------------------------------------------------------------

function isAsyncResultPayload(payload: unknown): payload is AsyncResultPayload {
  if (!isRecord(payload)) return false;
  for (const field of ["id", "agent", "summary", "asyncDir"] as const) {
    if (typeof payload[field] !== "string") return false;
  }
  if (payload.mode !== "single" && payload.mode !== "parallel") return false;
  if (
    payload.state !== "complete" &&
    payload.state !== "failed" &&
    payload.state !== "paused" &&
    payload.state !== "cancelled"
  ) {
    return false;
  }
  if (typeof payload.success !== "boolean") return false;
  for (const field of ["exitCode", "timestamp", "durationMs"] as const) {
    if (typeof payload[field] !== "number" || !Number.isFinite(payload[field])) return false;
  }
  if (!Array.isArray(payload.results)) return false;
  for (const item of payload.results) {
    if (!isRecord(item)) return false;
    if (typeof item.agent !== "string") return false;
    if (typeof item.success !== "boolean") return false;
    if (typeof item.output !== "string") return false;
  }
  return true;
}

export async function readAsyncPayload(id: string): Promise<AsyncResultPayload> {
  const resultPath = await waitForAsyncResultFile(id);
  const payload: unknown = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
  assert.ok(isAsyncResultPayload(payload), "expected a complete async result artifact");
  return payload;
}

function git(dir: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf-8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
}

export function createRepo(prefix: string): string {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(repoDir, ["init"]);
  git(repoDir, ["config", "user.email", "tests@example.com"]);
  git(repoDir, ["config", "user.name", "Async Tests"]);
  fs.writeFileSync(path.join(repoDir, "input.md"), "input\n", "utf-8");
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "initial commit"]);
  return repoDir;
}

export function writePackageSkill(packageRoot: string, skillName: string): void {
  const skillDir = path.join(packageRoot, "skills", skillName);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify(
      { name: `${skillName}-pkg`, version: "1.0.0", pi: { skills: [`./skills/${skillName}`] } },
      null,
      2,
    ),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: test skill\n---\nbody\n`,
    "utf-8",
  );
}
