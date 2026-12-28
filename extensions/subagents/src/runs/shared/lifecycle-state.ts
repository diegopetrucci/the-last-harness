import { isSupervisorPauseReason } from "../../shared/types.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { waitSync, writeAtomicJson } from "../../shared/atomic-json.ts";
import { invalidateStatusCache, readRawAttributionStatus, readStatus } from "../../shared/utils.ts";
import type {
  AsyncCancellationMetadata,
  AsyncLifecycleContinuationMetadata,
  AsyncLifecycleContinuationPhase,
  AsyncPauseMetadata,
  AsyncStatus,
  AsyncStatusStep,
  KillFn,
  PidLiveness,
} from "../../shared/types.ts";
import {
  boundSubagentAttemptFacts,
  parseSubagentTerminalResult,
  terminalResultForStatusStep,
} from "../../shared/terminal-result.ts";
import {
  boundedToken,
  continuationKey,
  CONTINUATION_PHASES,
  canonicalLifecycleState,
  canonicalLifecycleStepState,
  validateStatusProjection,
} from "../background/async-status-boundary.ts";
import {
  carryMalformedAccounting,
  normalizeActiveRuntimeCheckpointAt,
  normalizeActiveRuntimeMs,
} from "./active-runtime.ts";
import { normalizeIdleEpisodeId } from "./subagent-control.ts";
import {
  appendSubagentTelemetryContinuation,
  mergeSubagentRunTelemetry,
  normalizeSubagentRunTelemetry,
  transitionSubagentRunTelemetryLifecycle,
} from "../../shared/telemetry.ts";

const DEFAULT_MAX_SUMMARY_BYTES = 280;

const DEFAULT_LOCK_RETRY_DELAYS_MS = [10, 25, 50, 100, 200] as const;

const TERMINAL_RUN_STATES = new Set(["complete", "failed", "cancelled", "paused"]);

const ACTIVE_RUN_STATES = new Set(["queued", "running", "pausing"]);

type StatusStep = AsyncStatusStep;

type AnyRecord = Record<string, unknown>;

export const isActiveLifecycleState = (value: unknown): boolean =>
  ACTIVE_RUN_STATES.has(canonicalLifecycleState(value));

export const isTerminalLifecycleState = (value: unknown): boolean =>
  TERMINAL_RUN_STATES.has(canonicalLifecycleState(value));

export const isCompletedLifecycleState = (value: unknown): boolean =>
  canonicalLifecycleState(value) === "complete";

export const isCompletedLifecycleStepState = (value: unknown): boolean =>
  canonicalLifecycleStepState(value) === "complete";

export const statusStepIsTerminal = (status: string): boolean =>
  isCompletedLifecycleStepState(status) || status === "failed" || status === "cancelled";

export type { PidLiveness };

type ContinuationClaimLiveness =
  | PidLiveness
  | "missing-owner"
  | "completed"
  | "blocked"
  | "unclaimed";

export class LifecycleLockExhaustedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LifecycleLockExhaustedError";
  }
}

export class LifecycleGenerationConflictError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LifecycleGenerationConflictError";
  }
}

export const isLifecycleTransitionContentionError = (error: unknown): boolean =>
  error instanceof LifecycleGenerationConflictError || error instanceof LifecycleLockExhaustedError;

export type LifecycleLockOptions = {
  kill?: KillFn;
  now?: () => number;
  retryDelaysMs?: readonly number[];
};

type LifecycleTransitionOptions = {
  asyncDir: string;
  expectedGeneration: number;
  mutate: (status: AsyncStatus) => AsyncStatus;
  lockOptions?: LifecycleLockOptions;
  /**
   * Keep present-but-malformed raw accounting fields verbatim when persisting.
   * Normalization drops them, which would erase the evidence that makes a later
   * resume fail closed.
   */
  carryMalformedAccounting?: boolean;
};

type LifecycleTransitionResult = {
  previousGeneration: number;
  nextGeneration: number;
  status: AsyncStatus;
};

export type TransitionLockOwner = { token?: string; pid?: number; acquiredAt?: number };

const isRecord = (value: unknown): value is AnyRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const codeOf = (error: unknown): string | undefined =>
  isRecord(error) && typeof error.code === "string" ? error.code : undefined;

const finiteTimestamp = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const positivePid = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

function replaceControlCharacters(value: string): string {
  return [...value]
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x08 ||
        code === 0x0b ||
        code === 0x0c ||
        (code >= 0x0e && code <= 0x1f) ||
        code === 0x7f
        ? " "
        : character;
    })
    .join("");
}

export function boundSupervisorSummary(
  summary: unknown,
  maxBytes = DEFAULT_MAX_SUMMARY_BYTES,
): string | undefined {
  if (typeof summary !== "string") return undefined;
  const normalized = replaceControlCharacters(summary).replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  let bounded = normalized;
  while (Buffer.byteLength(bounded, "utf8") > maxBytes && bounded.length > 1)
    bounded = `${bounded.slice(0, -2).trimEnd()}…`;
  return bounded;
}

function definedObject<T extends object = AnyRecord>(
  entries: readonly (readonly [string, unknown])[],
): T {
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined)) as T;
}

function normalizePause(value: unknown): AsyncPauseMetadata | undefined {
  if (!isRecord(value)) return undefined;
  const kind =
    value.kind === "awaiting_supervisor" || value.kind === "cohort_pause" ? value.kind : undefined;

  if (!kind) return undefined;
  const request =
    isRecord(value.request) && value.request.tool === "contact_supervisor"
      ? definedObject([
          ["tool", "contact_supervisor"],
          [
            "reason",
            isSupervisorPauseReason(value.request.reason) ? value.request.reason : undefined,
          ],
          ["requestId", boundedToken(value.request.requestId)],
          ["summary", boundSupervisorSummary(value.request.summary)],
        ])
      : undefined;
  return definedObject<AsyncPauseMetadata>([
    ["kind", kind],
    ["summary", boundSupervisorSummary(value.summary)],
    ["requestedAt", finiteTimestamp(value.requestedAt)],
    ["pausedAt", finiteTimestamp(value.pausedAt)],
    ["ownerPid", positivePid(value.ownerPid)],
    ["request", request],
  ]);
}

function normalizeContinuation(value: unknown): AsyncLifecycleContinuationMetadata | undefined {
  if (!isRecord(value)) return undefined;
  const phase = CONTINUATION_PHASES.has(String(value.phase))
    ? (value.phase as AsyncLifecycleContinuationPhase)
    : undefined;
  const result = definedObject<AsyncLifecycleContinuationMetadata>([
    ["phase", phase],
    ["claimToken", boundedToken(value.claimToken)],
    ["claimedAt", finiteTimestamp(value.claimedAt)],
    ["ownerPid", positivePid(value.ownerPid)],
    ["launchedAt", finiteTimestamp(value.launchedAt)],
    ["completedAt", finiteTimestamp(value.completedAt)],
    ["continuedAt", finiteTimestamp(value.continuedAt)],
    ["continuationRunId", boundedToken(value.continuationRunId)],
  ]);
  return Object.keys(result).length ? result : undefined;
}

function normalizeContinuationMap(
  value: unknown,
): Record<string, AsyncLifecycleContinuationMetadata> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, AsyncLifecycleContinuationMetadata> = {};
  for (const [key, item] of Object.entries(value)) {
    const normalizedKey = continuationKey(key);
    const continuation = normalizeContinuation(item);
    if (normalizedKey && continuation) result[normalizedKey] = continuation;
  }
  return Object.keys(result).length ? result : undefined;
}

export function lifecycleContinuationForIndex(
  status: Pick<AsyncStatus, "lifecycle"> | null | undefined,
  index: number,
): AsyncLifecycleContinuationMetadata | undefined {
  const key = continuationKey(index);
  return key
    ? (status?.lifecycle?.continuationsByIndex?.[key] ??
        (index === 0 ? status?.lifecycle?.continuation : undefined))
    : undefined;
}

export function withLifecycleContinuation(
  status: AsyncStatus,
  index: number,
  continuation: AsyncLifecycleContinuationMetadata | undefined,
): AsyncStatus["lifecycle"] {
  const key = continuationKey(index);
  const current = status.lifecycle ?? { generation: lifecycleGeneration(status) };
  if (!key) return current;
  const byIndex = { ...current.continuationsByIndex };
  if (continuation) byIndex[key] = continuation;
  else delete byIndex[key];
  const next = { ...current };
  if (index === 0) {
    if (continuation) next.continuation = continuation;
    else delete next.continuation;
  }
  if (Object.keys(byIndex).length) next.continuationsByIndex = byIndex;
  else delete next.continuationsByIndex;
  return next;
}

const RETIRED_FIELDS = ["durableAttentionReasons"] as const;

function normalizeRecord(raw: AnyRecord, fields: readonly string[]): AnyRecord {
  const result = { ...raw };
  for (const field of [...RETIRED_FIELDS, ...fields]) delete result[field];
  // Per-instance role budgets persist consumed active runtime; corrupt values
  // are dropped so they can never widen a continuation budget.
  const activeRuntimeMs = normalizeActiveRuntimeMs(raw.activeRuntimeMs);
  const activeRuntimeCheckpointAt = normalizeActiveRuntimeCheckpointAt(
    raw.activeRuntimeCheckpointAt,
  );
  if (activeRuntimeMs !== undefined) result.activeRuntimeMs = activeRuntimeMs;
  else delete result.activeRuntimeMs;
  if (activeRuntimeCheckpointAt !== undefined)
    result.activeRuntimeCheckpointAt = activeRuntimeCheckpointAt;
  else delete result.activeRuntimeCheckpointAt;
  if (raw.activityState === "needs_attention") result.activityState = raw.activityState;
  const terminalResult = parseSubagentTerminalResult(raw.terminalResult);
  if (terminalResult) result.terminalResult = terminalResult;
  else delete result.terminalResult;
  return result;
}

function normalizeStep(value: StatusStep): StatusStep {
  const raw = value as StatusStep & AnyRecord;
  const result = normalizeRecord(raw, ["activityState", "compaction"]);
  const idleEpisodeId = normalizeIdleEpisodeId(raw.idleEpisodeId);
  const compaction =
    isRecord(raw.compaction) &&
    (raw.compaction.reason === "manual" ||
      raw.compaction.reason === "threshold" ||
      raw.compaction.reason === "overflow")
      ? { reason: raw.compaction.reason }
      : undefined;
  if (idleEpisodeId) result.idleEpisodeId = idleEpisodeId;
  if (compaction) result.compaction = compaction;
  result.status = canonicalLifecycleStepState(raw.status);
  return result as StatusStep;
}

export function normalizeAsyncLifecycleStatus(status: AsyncStatus): AsyncStatus {
  const raw = status as AsyncStatus & AnyRecord;
  const lifecycle = isRecord(raw.lifecycle) ? raw.lifecycle : undefined;
  const result = normalizeRecord(raw, ["activityState", "lifecycle", "pause", "cancel", "steps"]);
  const pause = normalizePause(raw.pause);
  const cancel = isRecord(raw.cancel)
    ? definedObject<AsyncCancellationMetadata>([
        ["summary", boundSupervisorSummary(raw.cancel.summary)],
        ["cancelledAt", finiteTimestamp(raw.cancel.cancelledAt)],
      ])
    : undefined;
  const normalizedContinuation = normalizeContinuation(lifecycle?.continuation);
  const normalizedByIndex = normalizeContinuationMap(lifecycle?.continuationsByIndex);
  const resumeBlockedReason =
    lifecycle?.resumeBlockedReason === "supervisor_lifecycle_failure"
      ? lifecycle.resumeBlockedReason
      : undefined;
  const telemetry = normalizeSubagentRunTelemetry(raw.telemetry);
  result.state = canonicalLifecycleState(raw.state);
  if (pause) result.pause = pause;
  if (cancel) result.cancel = cancel;
  if (telemetry) result.telemetry = telemetry;
  else delete result.telemetry;
  if (Array.isArray(raw.steps)) result.steps = raw.steps.map(normalizeStep);
  result.lifecycle = {
    generation: lifecycleGeneration(status),
    ...(resumeBlockedReason ? { resumeBlockedReason } : {}),
    ...(normalizedContinuation ? { continuation: normalizedContinuation } : {}),
    ...(normalizedByIndex ? { continuationsByIndex: normalizedByIndex } : {}),
  };
  return result as AsyncStatus & AnyRecord;
}

function readRawStatusJson(asyncDir: string): AnyRecord | undefined {
  return readRawAttributionStatus(path.join(asyncDir, "status.json")) ?? undefined;
}

export function writeNormalizedLifecycleStatus(
  asyncDir: string,
  status: AsyncStatus,
  rawEvidence?: AnyRecord,
): AsyncStatus {
  const normalized = normalizeAsyncLifecycleStatus(status);
  const statusFile = path.join(asyncDir, "status.json");
  if (normalized.lifecycleArtifactVersion === 1) {
    for (const row of [normalized, ...(normalized.steps ?? [])]) {
      if (row.startedAt !== undefined && row.endedAt !== undefined)
        row.endedAt = Math.max(row.startedAt, row.endedAt);
    }
    validateStatusProjection(normalized, asyncDir, statusFile);
  }
  writeAtomicJson(
    statusFile,
    rawEvidence === undefined ? normalized : carryMalformedAccounting(normalized, rawEvidence),
  );
  invalidateStatusCache(statusFile);
  return normalized;
}

const runLabel = (asyncDir: string): string =>
  path.basename(path.resolve(asyncDir)) || "unknown-run";

const lifecycleLockPath = (asyncDir: string): string =>
  path.join(asyncDir, ".lifecycle-transition.lock");

const breakerDir = (lockPath: string, token: string): string =>
  `${lockPath}.break-${createHash("sha256").update(token).digest("hex").slice(0, 32)}`;

const ownerPath = (lockPath: string): string => path.join(lockPath, "owner.json");

function readLockOwner(lockPath: string): TransitionLockOwner {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(ownerPath(lockPath), "utf8"));
    return isRecord(parsed)
      ? {
          token: boundedToken(parsed.token),
          pid: positivePid(parsed.pid),
          acquiredAt: finiteTimestamp(parsed.acquiredAt),
        }
      : {};
  } catch {
    return {};
  }
}

function lockSnapshot(lockPath: string): TransitionLockOwner | undefined {
  try {
    fs.statSync(lockPath);
    return readLockOwner(lockPath);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined;
    throw error;
  }
}

function completeOwner(owner: TransitionLockOwner): owner is Required<TransitionLockOwner> {
  return owner.token !== undefined && owner.pid !== undefined && owner.acquiredAt !== undefined;
}

export function checkPidLiveness(pid: number, kill: KillFn = process.kill): PidLiveness {
  try {
    kill(pid, 0);
    return "alive";
  } catch (error) {
    return codeOf(error) === "ESRCH" ? "dead" : "unknown";
  }
}

function recoverLock(lockPath: string, options: LifecycleLockOptions): boolean {
  const snapshot = lockSnapshot(lockPath);
  if (!snapshot) return false;

  const owner = snapshot;
  // Only a complete owner record whose pid is proven dead can be recovered.
  // Missing, malformed, or partially written owner metadata stays protected.
  if (!completeOwner(owner) || checkPidLiveness(owner.pid, options.kill) !== "dead") return false;

  // A breaker can itself die. Give each token its own recoverable lock, so
  // a replacement owner can never be removed by a delayed contender.
  const breaker = breakerDir(lockPath, owner.token);
  let release: () => void;
  try {
    release = acquireDirectoryLock(
      breaker,
      { ...options, retryDelaysMs: [] },
      () => "Lock recovery in progress",
    );
  } catch (error) {
    if (error instanceof LifecycleLockExhaustedError) return false;
    throw error;
  }
  try {
    const latest = lockSnapshot(lockPath);
    if (
      !latest ||
      !completeOwner(latest) ||
      latest.token !== owner.token ||
      latest.pid !== owner.pid ||
      latest.acquiredAt !== owner.acquiredAt
    )
      return false;
    try {
      retireLock(lockPath);
      return true;
    } catch (error) {
      if (codeOf(error) === "ENOENT") return false;
      throw error;
    }
  } finally {
    release();
  }
}

// Removing owner.json in place would expose an empty lock if interrupted.
function retireLock(directory: string) {
  const retired = directory + ".retired-" + randomUUID();
  fs.renameSync(directory, retired);
  fs.rmSync(retired, { recursive: true, force: true });
}

/**
 * Exclusive directory lock with token-scoped stale recovery. `describeHeld`
 * builds the error for callers that exhaust their retries; the lock path's
 * parent directory is created on demand.
 */
export function acquireDirectoryLock(
  directory: string,
  options: LifecycleLockOptions,
  describeHeld: (held: TransitionLockOwner) => string,
): () => void {
  fs.mkdirSync(path.dirname(directory), { recursive: true });
  const owner = {
    token: randomUUID(),
    pid: process.pid,
    acquiredAt: options.now?.() ?? Date.now(),
  };
  const delays = options.retryDelaysMs ?? DEFAULT_LOCK_RETRY_DELAYS_MS;
  const pending = directory + ".pending-" + owner.token;
  fs.mkdirSync(pending);
  try {
    fs.writeFileSync(ownerPath(pending), JSON.stringify(owner), { encoding: "utf8", mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      // Never replace a legacy empty directory. Cooperating writers publish
      // complete, nonempty directories so a concurrent rename loses atomically.
      if (!fs.lstatSync(directory, { throwIfNoEntry: false })) {
        try {
          fs.renameSync(pending, directory);
          break;
        } catch (error) {
          if (
            !fs.lstatSync(directory, { throwIfNoEntry: false }) &&
            codeOf(error) !== "EEXIST" &&
            codeOf(error) !== "ENOTEMPTY"
          )
            throw error;
        }
      }
      if (recoverLock(directory, options)) continue;
      const delay = delays[attempt];
      if (delay === undefined)
        throw new LifecycleLockExhaustedError(describeHeld(readLockOwner(directory)));
      waitSync(delay);
    }
  } catch (error) {
    fs.rmSync(pending, { recursive: true, force: true });
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      if (readLockOwner(directory).token === owner.token) retireLock(directory);
    } catch {
      /* Never remove an unverified replacement lock. */
    }
  };
}

function acquireLock(asyncDir: string, options: LifecycleLockOptions): () => void {
  return acquireDirectoryLock(lifecycleLockPath(asyncDir), options, (held) => {
    const acquired =
      held.acquiredAt === undefined ? "unknown time" : new Date(held.acquiredAt).toISOString();
    return `Lifecycle transition rejected for run '${runLabel(asyncDir)}': status lock (pid ${held.pid ?? "unknown"}, acquired ${acquired}) is held by another transition.`;
  });
}

export function withLifecycleStatusLock<T>(
  asyncDir: string,
  operation: (status: AsyncStatus | null) => T,
  options: LifecycleLockOptions = {},
): T {
  const release = acquireLock(asyncDir, options);

  try {
    return operation(readStatus(asyncDir, { cache: false }));
  } finally {
    release();
  }
}

export const immutableTerminal = (value: unknown): boolean =>
  isTerminalLifecycleState(value) && value !== "paused";

export const lifecycleGeneration = (status: AsyncStatus | null | undefined): number => {
  const generation = status?.lifecycle?.generation;
  return typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0
    ? generation
    : 0;
};

export function transitionLifecycleStatus(
  options: LifecycleTransitionOptions,
): LifecycleTransitionResult {
  return withLifecycleStatusLock(
    options.asyncDir,
    (current) => {
      const rawEvidence = options.carryMalformedAccounting
        ? readRawStatusJson(options.asyncDir)
        : undefined;
      if (!current)
        throw new Error(
          `Cannot transition lifecycle state for run '${runLabel(options.asyncDir)}': persisted status was not found.`,
        );

      const generation = lifecycleGeneration(current);
      if (generation !== options.expectedGeneration)
        throw new LifecycleGenerationConflictError(
          `Lifecycle transition rejected for run '${runLabel(options.asyncDir)}': expected generation ${options.expectedGeneration}, found ${generation}.`,
        );

      const mutated = normalizeAsyncLifecycleStatus(options.mutate(current));
      const next =
        immutableTerminal(current.state) && mutated.state !== current.state
          ? {
              ...current,
              lifecycle: mutated.lifecycle,
              lastUpdate: mutated.lastUpdate ?? current.lastUpdate,
            }
          : mutated;

      const status = writeNormalizedLifecycleStatus(
        options.asyncDir,
        {
          ...next,
          lifecycle: { ...next.lifecycle, generation: generation + 1 },
        },
        rawEvidence,
      );
      return { previousGeneration: generation, nextGeneration: generation + 1, status };
    },
    options.lockOptions,
  );
}

const SAFE_ROOT_FACTS = [
  "sessionFile",
  "processCleanup",
  "endedAt",
  "terminalResult",
  "totalTokens",
  "totalCost",
] as const;

const TERMINAL_ONLY_ROOT_FACTS = new Set(["endedAt", "terminalResult"]);

const SAFE_NONTERMINAL_ROOT_FACTS = SAFE_ROOT_FACTS.filter(
  (field) => !TERMINAL_ONLY_ROOT_FACTS.has(field),
);

const SAFE_STEP_FACTS = [
  "sessionFile",
  "processCleanup",
  "exitCode",
  "exitSignal",
  "endedAt",
  "durationMs",
  "terminationReason",
  "transcriptPath",
  "transcriptError",
  "childLocation",
  "terminalResult",
  "tokens",
  "totalCost",
  "model",
  "thinking",
  "modelIdentity",
  "modelResolution",
  "attemptedModels",
  "modelAttempts",
  "modelFallbackNotice",
  "contextUsage",
  "contextPressure",
  "contextPressureCrossedThresholds",
  "skills",
  "skillsWarning",
  "ticketId",
] as const;

const TERMINAL_ONLY_STEP_FACTS = new Set([
  "exitCode",
  "exitSignal",
  "endedAt",
  "durationMs",
  "terminationReason",
  "terminalResult",
]);

const SAFE_NONTERMINAL_STEP_FACTS = SAFE_STEP_FACTS.filter(
  (field) => !TERMINAL_ONLY_STEP_FACTS.has(field),
);

const IMMUTABLE_STEP_STATES = new Set(["complete", "failed", "cancelled"]);

function recordOf(value: AnyRecord | AsyncStatus | StatusStep): AnyRecord {
  return { ...value };
}

function appendMissing(target: AnyRecord, source: AnyRecord, fields: readonly string[]): void {
  for (const field of fields)
    if (target[field] === undefined && source[field] !== undefined) target[field] = source[field];
}

function maxNumber(left: unknown, right: unknown): number | undefined {
  const values = [left, right].filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value),
  );
  return values.length ? Math.max(...values) : undefined;
}

function projectTerminalResult(
  result: ReturnType<typeof parseSubagentTerminalResult> | undefined,
  status: unknown,
): ReturnType<typeof parseSubagentTerminalResult> | undefined {
  if (!result) return undefined;
  return terminalResultForStatusStep(
    { terminalResult: result },
    canonicalLifecycleStepState(status),
  );
}

function mergeTerminalResult(
  persisted: unknown,
  memory: unknown,
  status: unknown,
): ReturnType<typeof parseSubagentTerminalResult> | undefined {
  const left = parseSubagentTerminalResult(persisted);
  const right = parseSubagentTerminalResult(memory);
  if (!left) return projectTerminalResult(right, status);
  if (!right) return projectTerminalResult(left, status);
  const attempts = new Map(left.facts.attempts.map((attempt) => [attempt.attempt, attempt]));
  for (const attempt of right.facts.attempts)
    if (!attempts.has(attempt.attempt)) attempts.set(attempt.attempt, attempt);
  return projectTerminalResult(
    {
      state: left.state,
      facts: {
        attempts: boundSubagentAttemptFacts(
          [...attempts.values()].sort((a, b) => a.attempt - b.attempt),
        ),
      },
    },
    status,
  );
}

function mergeStep(
  persisted: StatusStep | undefined,
  memory: StatusStep | undefined,
  changed: boolean,
): StatusStep | undefined {
  if (!persisted) return changed ? undefined : memory;
  if (!memory) return persisted;
  const immutable = IMMUTABLE_STEP_STATES.has(canonicalLifecycleStepState(persisted.status));

  if (changed || immutable) {
    const merged = { ...persisted } as StatusStep & AnyRecord;
    appendMissing(
      merged,
      recordOf(memory),
      immutable ? SAFE_STEP_FACTS : SAFE_NONTERMINAL_STEP_FACTS,
    );

    if (!changed && Object.hasOwn(memory, "compaction")) {
      if (memory.compaction) merged.compaction = memory.compaction;
      else delete merged.compaction;
    }
    if (immutable) {
      const terminalResult = mergeTerminalResult(
        persisted.terminalResult,
        memory.terminalResult,
        persisted.status,
      );
      if (terminalResult) merged.terminalResult = terminalResult;
    }

    return merged;
  }
  return { ...persisted, ...memory };
}

function mergeStatus(current: AsyncStatus, memory: AsyncStatus, changed: boolean): AsyncStatus {
  if (changed) {
    const merged = { ...current } as AsyncStatus & AnyRecord;
    appendMissing(
      merged,
      recordOf(memory),
      immutableTerminal(current.state) ? SAFE_ROOT_FACTS : SAFE_NONTERMINAL_ROOT_FACTS,
    );
    // Preserve the monotonically advancing lastUpdate even when the disk wins;
    // the in-memory paused timestamp floor must not be discarded by a terminal
    // adoption with an earlier lastUpdate (e.g. a resumed/cancelled transition
    // that happened before the paused checkpoint write completed).
    const mergedLastUpdate = maxNumber(current.lastUpdate, memory.lastUpdate);
    if (mergedLastUpdate !== undefined) merged.lastUpdate = mergedLastUpdate;
    if (current.steps)
      merged.steps = current.steps
        .map((step, index) => mergeStep(step, memory.steps?.[index], true))
        .filter((step): step is StatusStep => step !== undefined);

    return merged;
  }

  const currentState = canonicalLifecycleState(current.state);
  const memoryState = canonicalLifecycleState(memory.state);
  const immutable = immutableTerminal(currentState);
  const continuationsByIndex = {
    ...current.lifecycle?.continuationsByIndex,
    ...memory.lifecycle?.continuationsByIndex,
  };
  const root =
    immutable && currentState !== memoryState
      ? { ...current }
      : immutable
        ? { ...current }
        : {
            ...current,
            ...memory,
            // Preserve the monotonically advancing lastUpdate when the disk
            // has a newer value (e.g. from a concurrent writer under a lock).
            ...(maxNumber(current.lastUpdate, memory.lastUpdate) !== memory.lastUpdate
              ? { lastUpdate: maxNumber(current.lastUpdate, memory.lastUpdate) }
              : {}),
          };
  const rootRecord = root as AsyncStatus & AnyRecord;
  if (immutable) appendMissing(rootRecord, recordOf(memory), SAFE_ROOT_FACTS);

  const steps = memory.steps?.map((step, index) => mergeStep(current.steps?.[index], step, false));
  // Authoritative telemetry (committed through lock/CAS lifecycle transitions)
  // always wins over the source-runner in-memory envelope.
  const mergedTelemetry = mergeSubagentRunTelemetry(memory.telemetry, current.telemetry, {
    persistedOutcomeWins: immutable,
    persistedTerminalStepOutcomesWin: true,
  });
  const mergedLastUpdate = immutable ? maxNumber(root.lastUpdate, memory.lastUpdate) : undefined;
  return {
    ...root,
    ...(mergedLastUpdate !== undefined && mergedLastUpdate !== root.lastUpdate
      ? { lastUpdate: mergedLastUpdate }
      : {}),
    ...(mergedTelemetry ? { telemetry: mergedTelemetry } : {}),
    lifecycle: immutable
      ? current.lifecycle
      : {
          ...current.lifecycle,
          ...memory.lifecycle,
          ...(Object.keys(continuationsByIndex).length ? { continuationsByIndex } : {}),
        },
    ...(steps ? { steps: steps.filter((step): step is StatusStep => step !== undefined) } : {}),
  };
}

/**
 * Consumed active runtime only ever advances: whichever side of a merge holds
 * the larger persisted value wins, so a stale writer can never shrink it.
 */
type RuntimeEvidenceOwner = AsyncStatus | StatusStep;

function maxRuntimeEvidence(
  merged: RuntimeEvidenceOwner,
  a: RuntimeEvidenceOwner | undefined,
  b: RuntimeEvidenceOwner | undefined,
): void {
  const runtime = [a?.activeRuntimeMs, b?.activeRuntimeMs]
    .map(normalizeActiveRuntimeMs)
    .filter((value): value is number => value !== undefined);
  if (runtime.length) merged.activeRuntimeMs = Math.max(...runtime);
  const checkpoints = [a?.activeRuntimeCheckpointAt, b?.activeRuntimeCheckpointAt]
    .map(normalizeActiveRuntimeCheckpointAt)
    .filter((value): value is number => value !== undefined);
  if (checkpoints.length) merged.activeRuntimeCheckpointAt = Math.max(...checkpoints);
}

function mergeStatusMonotonicRuntime(
  current: AsyncStatus,
  memory: AsyncStatus,
  changed: boolean,
): AsyncStatus {
  const merged = mergeStatus(current, memory, changed);
  maxRuntimeEvidence(merged, current, memory);
  merged.steps?.forEach((step, index) =>
    maxRuntimeEvidence(step, current.steps?.[index], memory.steps?.[index]),
  );
  return merged;
}

export function mergeAndWriteSourceRunnerStatus(
  asyncDir: string,
  inMemory: AsyncStatus,
  lockOptions?: LifecycleLockOptions,
): AsyncStatus {
  const memoryGeneration = lifecycleGeneration(inMemory);
  try {
    return withLifecycleStatusLock(
      asyncDir,
      (persisted) => {
        if (!persisted) return writeNormalizedLifecycleStatus(asyncDir, inMemory);
        const current = normalizeAsyncLifecycleStatus(persisted);
        return writeNormalizedLifecycleStatus(
          asyncDir,
          mergeStatusMonotonicRuntime(
            current,
            inMemory,
            lifecycleGeneration(current) !== memoryGeneration,
          ),
        );
      },
      lockOptions,
    );
  } catch (error) {
    if (!(error instanceof LifecycleLockExhaustedError)) throw error;

    // Unknown lock state is fail-closed in memory. A lock-absent snapshot is
    // not ownership, so the failure projection is only written while actually
    // holding the lifecycle lock (one non-waiting acquisition attempt); every
    // check is repeated against the status read under that lock.
    if (inMemory.state !== "failed") return readFallback(asyncDir, error);
    try {
      return withLifecycleStatusLock(
        asyncDir,
        (persisted) => {
          if (!persisted) throw error;
          if (
            !isActiveLifecycleState(persisted.state) ||
            lifecycleGeneration(persisted) !== memoryGeneration
          )
            return persisted;
          const merged = mergeStatusMonotonicRuntime(
            normalizeAsyncLifecycleStatus(persisted),
            inMemory,
            false,
          );
          return writeNormalizedLifecycleStatus(asyncDir, {
            ...persisted,
            state: "failed",
            pid: undefined,
            pause: undefined,
            activityState: undefined,
            currentTool: undefined,
            currentToolStartedAt: undefined,
            currentPath: undefined,
            error: inMemory.error,
            endedAt: inMemory.endedAt ?? persisted.endedAt,
            lastUpdate: maxNumber(persisted.lastUpdate, inMemory.lastUpdate),
            lifecycle: {
              ...persisted.lifecycle,
              ...(inMemory.lifecycle?.resumeBlockedReason
                ? { resumeBlockedReason: inMemory.lifecycle.resumeBlockedReason }
                : {}),
              generation: memoryGeneration + 1,
            },
            steps: merged.steps ?? persisted.steps,
          });
        },
        { ...lockOptions, retryDelaysMs: [] },
      );
    } catch (retryError) {
      if (!(retryError instanceof LifecycleLockExhaustedError)) throw retryError;
      return readFallback(asyncDir, retryError);
    }
  }
}

function readFallback(asyncDir: string, error: LifecycleLockExhaustedError): AsyncStatus {
  // Callers use the returned state to authorize terminal publication.
  const persisted = readStatus(asyncDir, { cache: false });
  if (!persisted) throw error;
  return persisted;
}

function continuationTargetBlocks(
  sourceAsyncDir: string,
  continuation: AsyncLifecycleContinuationMetadata,
  options: ContinuationRecoveryOptions,
): boolean {
  const id = continuation.continuationRunId;
  if (!id) return continuation.phase === "launched";
  if (path.basename(id) !== id || id === "." || id === "..") return true;
  const dir = path.join(options.asyncDirRoot ?? path.dirname(path.resolve(sourceAsyncDir)), id);
  try {
    if (options.resultsDir) {
      const result = path.join(options.resultsDir, id + ".json");
      if (
        fs.lstatSync(result, { throwIfNoEntry: false }) ||
        fs.lstatSync(result + ".claim", { throwIfNoEntry: false })
      )
        return true;
    }
    const target = fs.lstatSync(dir, { throwIfNoEntry: false });
    // Before the gate commits, the runner cannot start child work. Only a
    // locked replacement claim can fence out a late gate on this same source.
    if (continuation.phase === "launched") {
      if (!options.sessionAdmitted || !options.resultsDir || continuation.launchedAt === undefined)
        return true;
      if (!target) return false;
      if (!target.isDirectory()) return true;
      const file = fs.lstatSync(path.join(dir, "status.json"), { throwIfNoEntry: false });
      if (!file) return false;
      if (!file.isFile()) return true;
      // The runner publishes its initial pending step just before taking the gate.
      const status = readStatus(dir, { cache: false });
      return (
        status?.runId !== id ||
        status.pid !== continuation.ownerPid ||
        status.state !== "running" ||
        status.steps?.length !== 1 ||
        status.steps[0]?.status !== "pending"
      );
    }
    if (!target) return false;
    return !(
      options.sessionAdmitted &&
      options.resultsDir &&
      continuation.phase === "reserved" &&
      target.isDirectory() &&
      fs.readdirSync(dir).length === 0
    );
  } catch {
    return true;
  }
}

const continuationDone = (continuation?: AsyncLifecycleContinuationMetadata): boolean =>
  continuation?.phase === "completed" ||
  continuation?.phase === "continued" ||
  continuation?.completedAt !== undefined ||
  continuation?.continuedAt !== undefined;

/** Only a still-paused requester can keep the supervisor request active. */
export function remainingLifecyclePause(
  steps: AsyncStatus["steps"],
): AsyncPauseMetadata | undefined {
  const paused = steps?.filter((step) => step.status === "paused" || step.status === "pausing");
  return (
    paused?.find((step) => step.pause?.kind === "awaiting_supervisor")?.pause ??
    paused?.find((step) => step.pause?.kind === "cohort_pause")?.pause
  );
}

function continuationResult(
  status: AsyncStatus,
  index: number,
  continuation: AsyncLifecycleContinuationMetadata,
  at: number,
  runId: string,
): AsyncStatus {
  const steps = status.steps?.map((step, stepIndex) =>
    stepIndex === index
      ? { ...step, status: "complete" as const, endedAt: at, exitCode: 0, pause: undefined }
      : step,
  );
  const actionable =
    steps?.some(
      (step) => step.status === "paused" || step.status === "pausing" || step.status === "pending",
    ) ?? false;
  // Transition the telemetry to reflect that this step continued into a new run. The run-level
  // outcome is "paused" when other steps remain actionable, "continued" otherwise.
  const continuedTelemetry = transitionSubagentRunTelemetryLifecycle({
    telemetry: status.telemetry,
    runState: actionable ? "paused" : "continued",
    stepIndex: index,
    stepState: "continued",
    endedAt: at,
  });
  return {
    ...status,
    state: actionable ? "paused" : "complete",
    pid: undefined,
    endedAt: at,
    lastUpdate: at,
    pause: remainingLifecyclePause(steps),
    lifecycle: withLifecycleContinuation(status, index, {
      ...continuation,
      phase: "completed",
      ownerPid: undefined,
      completedAt: at,
      continuationRunId: runId,
    }),
    ...(steps ? { steps } : {}),
    ...(continuedTelemetry ? { telemetry: continuedTelemetry } : {}),
  };
}

type ContinuationGate =
  | { kind: "done"; same: boolean }
  | { kind: "lost" }
  | { kind: "launched" | "ready"; continuation: AsyncLifecycleContinuationMetadata };

function continuationGate(
  status: AsyncStatus,
  index: number,
  claimToken: string,
  runId: string,
): ContinuationGate {
  const continuation = lifecycleContinuationForIndex(status, index);
  if (continuationDone(continuation))
    return {
      kind: "done",
      same: continuation?.claimToken === claimToken && continuation.continuationRunId === runId,
    };
  if (continuation?.claimToken !== claimToken || continuation.continuationRunId !== runId)
    return { kind: "lost" };
  return { kind: continuation.phase === "launched" ? "launched" : "ready", continuation };
}

const MAX_CONTINUATION_LOCK_RETRIES = 3;

type ContinuationAdvance = {
  status: AsyncStatus | null;
  changed: boolean;
  done: boolean;
  lost: boolean;
};

export function advanceLifecycleContinuation(
  asyncDir: string,
  index: number,
  claimToken: string,
  runId: string,
  finalize: boolean,
  now?: () => number,
  runnerPid?: number,
): ContinuationAdvance {
  // A generation conflict means another writer committed, so retrying makes system
  // progress; loop (not recurse) so sustained contention cannot grow the stack.
  // Lock exhaustion means a live owner held the lock past the wait budget; retry
  // it a few times (counted separately) and then surface the error.
  let lockExhaustions = 0;
  for (;;) {
    const current = readStatus(asyncDir, { cache: false });
    if (!current) return { status: null, changed: false, done: false, lost: true };
    const gate = continuationGate(current, index, claimToken, runId);
    if (gate.kind === "done")
      return { status: current, changed: false, done: gate.same, lost: !gate.same };
    if (gate.kind === "lost") return { status: current, changed: false, done: false, lost: true };
    if (!finalize && gate.kind === "launched")
      return { status: current, changed: false, done: false, lost: false };

    const at = now?.() ?? Date.now();
    try {
      const result = transitionLifecycleStatus({
        asyncDir,
        expectedGeneration: lifecycleGeneration(current),
        mutate: (status) =>
          finalize
            ? continuationResult(status, index, gate.continuation, at, runId)
            : (() => {
                const continuationTelemetry = appendSubagentTelemetryContinuation(
                  status.telemetry,
                  {
                    sourceStepIndex: index,
                    continuationRunId: runId,
                  },
                );
                return {
                  ...status,
                  lastUpdate: at,
                  ...(continuationTelemetry ? { telemetry: continuationTelemetry } : {}),
                  lifecycle: withLifecycleContinuation(status, index, {
                    ...gate.continuation,
                    phase: "launched",
                    ownerPid: runnerPid,
                    launchedAt: at,
                    continuationRunId: runId,
                  }),
                };
              })(),
      });

      return { status: result.status, changed: true, done: false, lost: false };
    } catch (error) {
      if (error instanceof LifecycleLockExhaustedError) {
        if (++lockExhaustions > MAX_CONTINUATION_LOCK_RETRIES) throw error;
      } else if (!(error instanceof LifecycleGenerationConflictError)) throw error;
    }
  }
}

interface ContinuationRecoveryOptions {
  /** Only the locked resume path, after checking the session writer lease. */
  sessionAdmitted?: boolean;
  kill?: KillFn;
  now?: () => number;
  asyncDirRoot?: string;
  resultsDir?: string;
}

export function recoverStaleLifecycleContinuationStatus(
  current: AsyncStatus,
  asyncDir: string,
  index: number,
  options: ContinuationRecoveryOptions = {},
): { status: AsyncStatus; recovered: boolean; liveness: ContinuationClaimLiveness } {
  const continuation = lifecycleContinuationForIndex(current, index);

  if (!continuation?.claimToken)
    return { status: current, recovered: false, liveness: "unclaimed" };
  if (continuationDone(continuation))
    return { status: current, recovered: false, liveness: "completed" };
  if (continuation.ownerPid === undefined)
    return {
      status: current,
      recovered: false,
      liveness: continuation.continuationRunId ? "blocked" : "missing-owner",
    };

  const liveness = checkPidLiveness(continuation.ownerPid, options.kill);
  if (liveness !== "dead") return { status: current, recovered: false, liveness };
  if (continuationTargetBlocks(asyncDir, continuation, options))
    return { status: current, recovered: false, liveness: "blocked" };
  return {
    status: {
      ...current,
      lastUpdate: options.now?.() ?? Date.now(),
      lifecycle: withLifecycleContinuation(current, index, undefined),
    },
    recovered: true,
    liveness,
  };
}

export function recoverStaleLifecycleContinuationClaim(
  asyncDir: string,
  index: number,
  options: ContinuationRecoveryOptions = {},
): { status: AsyncStatus | null; recovered: boolean; liveness: ContinuationClaimLiveness } {
  const current = readStatus(asyncDir, { cache: false });
  if (!current) return { status: null, recovered: false, liveness: "unclaimed" };
  const inspected = recoverStaleLifecycleContinuationStatus(current, asyncDir, index, options);
  if (!inspected.recovered) return inspected;
  const generation = lifecycleGeneration(current);
  const token = lifecycleContinuationForIndex(current, index)?.claimToken;
  return withLifecycleStatusLock(
    asyncDir,
    (locked) => {
      if (!locked) return { status: null, recovered: false, liveness: inspected.liveness };
      const lockedContinuation = lifecycleContinuationForIndex(locked, index);
      const generationChanged = lifecycleGeneration(locked) !== generation;
      const claimChanged = lockedContinuation?.claimToken !== token;
      if (
        (generationChanged || claimChanged || isTerminalLifecycleState(locked.state)) &&
        lockedContinuation?.ownerPid !== undefined
      )
        checkPidLiveness(lockedContinuation.ownerPid, options.kill);
      if (generationChanged || claimChanged)
        return { status: locked, recovered: false, liveness: inspected.liveness };
      const terminalLocked = isTerminalLifecycleState(locked.state);
      const again = terminalLocked
        ? { status: locked, recovered: true, liveness: "dead" as const }
        : recoverStaleLifecycleContinuationStatus(locked, asyncDir, index, options);
      if (!again.recovered) return again;
      const at = options.now?.() ?? Date.now();
      return {
        status: writeNormalizedLifecycleStatus(asyncDir, {
          ...locked,
          lastUpdate: Math.max(locked.lastUpdate ?? 0, again.status.lastUpdate ?? at),
          lifecycle: {
            ...withLifecycleContinuation(locked, index, undefined),
            generation: generation + 1,
          },
        }),
        recovered: true,
        liveness: again.liveness,
      };
    },
    { kill: options.kill, now: options.now },
  );
}

export function recoverStoppedLifecycleOwnership(
  status: AsyncStatus,
  options: {
    kill?: KillFn;
    now?: () => number;
    /**
     * Whether a session file is a resume checkpoint (see `isResumableSessionCheckpoint`).
     * Injected so this module does not depend on the session modules; absent means no
     * session is advertised as resumable.
     */
    isResumableSession?: (sessionFile: string) => boolean;
  } = {},
): { status: AsyncStatus; repaired: boolean; pidLiveness?: PidLiveness } {
  const normalized = normalizeAsyncLifecycleStatus(status);
  if (
    (normalized.state !== "paused" &&
      normalized.state !== "cancelled" &&
      normalized.state !== "continued" &&
      normalized.state !== "pausing") ||
    typeof normalized.pid !== "number"
  ) {
    return { status: normalized, repaired: false };
  }
  const now = options.now?.() ?? normalized.lastUpdate;
  const pidLiveness = checkPidLiveness(normalized.pid, options.kill);
  const pause = normalized.pause
    ? {
        ...normalized.pause,
        ownerPid: undefined,
      }
    : undefined;
  if (normalized.state === "pausing") {
    if (pidLiveness !== "dead") return { status: normalized, repaired: false, pidLiveness };
    const hasResumeCheckpoint = Boolean(
      pause?.kind &&
      (pause.requestedAt !== undefined || pause.pausedAt !== undefined) &&
      [normalized.sessionFile, ...(normalized.steps?.map((step) => step.sessionFile) ?? [])].some(
        (file) => typeof file === "string" && options.isResumableSession?.(file) === true,
      ),
    );
    if (!hasResumeCheckpoint) return { status: normalized, repaired: false, pidLiveness };
    const pausedAt = pause?.pausedAt ?? now ?? Date.now();
    return {
      status: {
        ...normalized,
        state: "paused",
        pid: undefined,
        endedAt: normalized.endedAt ?? pausedAt,
        lastUpdate: now ?? pausedAt,
        ...(pause ? { pause: { ...pause, pausedAt } } : {}),
        steps: normalized.steps?.map((step) =>
          step.status === "pausing"
            ? { ...step, status: "paused", endedAt: step.endedAt ?? pausedAt, exitCode: 0 }
            : step,
        ),
      },
      repaired: true,
      pidLiveness,
    };
  }
  // A normal interrupt is published as paused before the source runner has
  // finished draining its children. Keep its owner PID visible until that
  // process is proven stopped; otherwise reconciliation would erase the only
  // durable cleanup gate before a continuation claim can inspect it.
  if (normalized.state === "paused" && pidLiveness !== "dead") {
    return { status: normalized, repaired: false, pidLiveness };
  }
  const repaired: AsyncStatus = {
    ...normalized,
    pid: undefined,
    ...(pause ? { pause } : {}),
    lastUpdate: now,
  };
  return { status: repaired, repaired: true, pidLiveness };
}
