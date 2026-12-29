import type {
  ActivityState,
  AsyncStatus,
  AsyncStatusStep,
  CompactionReason,
} from "../../shared/types.ts";
import { parsePersistedChildLocationSnapshot } from "../../shared/child-location.ts";
import {
  parseContextPressureCrossedThresholds,
  parseContextPressureProjection,
  parseContextUsageDiagnostics,
  parseSubagentTerminationReason,
} from "../../shared/context-diagnostics.ts";
import { safeTerminalText } from "../../shared/display-text.ts";
import { normalizeProjectAgentIdentity } from "../../agents/project-agent-loader.ts";
import { normalizeChildProcessCleanup } from "../shared/process-group-cleanup.ts";
import { parseSubagentTerminalResult } from "../../shared/terminal-result.ts";
import { persistedTicketId } from "../shared/ticket-context.ts";
import { isSubagentPromptVariant } from "../../shared/types.ts";

export type AsyncStatusReadFailure = "invalid" | "unreadable" | "oversize" | "non_regular";

export interface AsyncStatusReadErrorInput {
  asyncDir: string;
  statusPath: string;
  failure: AsyncStatusReadFailure;
  message: string;
  cause?: unknown;
}

interface SafeStatusReadCause {
  code?: string;
  path?: string;
  syscall?: string;
}

function safeStatusReadCause(cause: unknown): SafeStatusReadCause | undefined {
  if (typeof cause !== "object" || cause === null || Array.isArray(cause)) return undefined;
  const value = cause as Record<string, unknown>;
  const safe: SafeStatusReadCause = {};
  if (typeof value.code === "string") safe.code = value.code;
  if (typeof value.path === "string") safe.path = value.path;
  if (typeof value.syscall === "string") safe.syscall = value.syscall;
  return Object.keys(safe).length > 0 ? safe : undefined;
}

/**
 * Raised when a persisted status cannot be safely consumed. The caller owns
 * the display boundary; this error deliberately retains only the status path,
 * a bounded category, and sanitized I/O metadata. Invalid JSON/shape errors
 * never retain parser causes because those may echo file contents.
 */
export class AsyncStatusReadError extends Error {
  readonly name = "AsyncStatusReadError";
  readonly asyncDir: string;
  readonly statusPath: string;
  readonly failure: AsyncStatusReadFailure;

  constructor(input: AsyncStatusReadErrorInput) {
    const cause = input.failure === "unreadable" ? safeStatusReadCause(input.cause) : undefined;
    super(input.message, cause === undefined ? undefined : { cause });
    this.asyncDir = input.asyncDir;
    this.statusPath = input.statusPath;
    this.failure = input.failure;
  }
}

export function isAsyncStatusReadError(error: unknown): error is AsyncStatusReadError {
  return error instanceof AsyncStatusReadError;
}

export const MAX_UNREADABLE_STATUS_REPORTS = 20;

/** Format an unreadable status path only after it crosses a display boundary. */
export function formatUnreadableStatus(statusPath: string): string {
  return `unreadable status at ${safeTerminalText(statusPath)}`;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const sharedStates = [
  "running",
  "pausing",
  "complete",
  "completed",
  "failed",
  "paused",
  "continued",
  "cancelled",
] as const;
export const ROOT_STATES = new Set<string>(["queued", ...sharedStates]);
const STEP_STATES = new Set<string>(["pending", ...sharedStates]);
function isCompletion(value: unknown): boolean {
  return value === "complete" || value === "completed" || value === "continued";
}

export type CanonicalLifecycleState = Exclude<AsyncStatus["state"], "completed" | "continued">;
export type CanonicalLifecycleStepState = Exclude<
  AsyncStatusStep["status"],
  "completed" | "continued"
>;

export function canonicalLifecycleState(value: unknown): CanonicalLifecycleState {
  if (isCompletion(value)) return "complete";
  return typeof value === "string" && ROOT_STATES.has(value)
    ? (value as CanonicalLifecycleState)
    : "failed";
}

/** A persisted lifecycle state outranks legacy success, exit and interrupt hints. */
export function resolveAsyncResultState(result: {
  state?: string;
  success?: boolean;
  exitCode?: number;
  summary?: string;
}): CanonicalLifecycleState {
  if (typeof result.state === "string" && ROOT_STATES.has(result.state))
    return canonicalLifecycleState(result.state);
  if (result.success === true)
    return typeof result.exitCode === "number" && result.exitCode !== 0 ? "failed" : "complete";
  // Older interrupted runs persisted an unsuccessful result with a clean exit.
  if (
    result.exitCode === 0 ||
    (typeof result.summary === "string" && result.summary.startsWith("Paused after interrupt."))
  )
    return "paused";
  return "failed";
}

export function canSuggestResultResume(state: CanonicalLifecycleState): boolean {
  return state === "complete" || state === "failed" || state === "paused";
}

export function canonicalLifecycleStepState(value: unknown): CanonicalLifecycleStepState {
  if (isCompletion(value)) return "complete";
  return typeof value === "string" && STEP_STATES.has(value)
    ? (value as CanonicalLifecycleStepState)
    : "failed";
}

function invalidStatus(
  asyncDir: string,
  statusPath: string,
  message: string,
): AsyncStatusReadError {
  return new AsyncStatusReadError({
    asyncDir,
    statusPath,
    failure: "invalid",
    message,
  });
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

const ACTIVITY_TIMES = ["lastActivityAt", "currentToolStartedAt"] as const;
const ACTIVITY_COUNTS = ["turnCount", "toolCount", "steerCount", "lastSteerAt"] as const;
const TIME_LIMITS = ["timeoutMs", "deadlineAt"] as const;
const ROOT_FINITE_FIELDS = [
  ...ACTIVITY_TIMES,
  ...ACTIVITY_COUNTS,
  "endedAt",
  "lastUpdate",
  ...TIME_LIMITS,
  "currentStep",
  "pendingAppends",
  "pid",
] as const;
const STEP_FINITE_FIELDS = [
  ...ACTIVITY_TIMES,
  "interruptRequestedAt",
  ...ACTIVITY_COUNTS,
  "startedAt",
  "endedAt",
  "durationMs",
  ...TIME_LIMITS,
] as const;

function validateOptionalFiniteFields(
  asyncDir: string,
  statusPath: string,
  value: Record<string, unknown>,
  fields: readonly string[],
  prefix: string,
): void {
  for (const field of fields) {
    if (value[field] !== undefined && !finiteNumber(value[field]))
      throw invalidStatus(asyncDir, statusPath, `${prefix}${field} must be a finite number.`);
  }
}

/** Relational checks apply to versioned records. Older snapshots can contain
 * partial rows from previous attempts, so continue accepting those as evidence. */
export function validateStatusProjection(
  status: AsyncStatus,
  asyncDir: string,
  statusPath: string,
): void {
  const invalid = (message: string) => invalidStatus(asyncDir, statusPath, message);
  if (
    status.currentStep !== undefined &&
    (!Number.isSafeInteger(status.currentStep) ||
      status.currentStep < 0 ||
      (status.steps?.length && status.currentStep >= status.steps.length))
  )
    throw invalid("currentStep is outside the step range.");
  const versioned = status.lifecycleArtifactVersion === 1;
  for (const row of [status, ...(status.steps ?? [])]) {
    if (row.timedOut !== undefined && typeof row.timedOut !== "boolean")
      throw invalid("timedOut must be a boolean.");
    if (
      versioned &&
      row.startedAt !== undefined &&
      row.endedAt !== undefined &&
      row.endedAt < row.startedAt
    )
      throw invalid("endedAt precedes startedAt.");
  }
  if (!versioned) return;
  if (
    ["complete", "completed", "cancelled", "failed", "paused"].includes(status.state) &&
    status.steps?.some((step) => step.status === "running" || step.status === "pausing")
  )
    throw invalid("A terminal run cannot have an active step.");
}

function validateCoreStatus(
  asyncDir: string,
  statusPath: string,
  value: unknown,
): asserts value is AsyncStatus & { cwd?: string } {
  if (!isRecordValue(value)) throw invalidStatus(asyncDir, statusPath, "status must be an object.");
  // runId is required in new statuses but may be absent in legacy on-disk files;
  // accept missing runId to allow old statuses written before this field was mandatory.
  if (value.runId !== undefined && typeof value.runId !== "string")
    throw invalidStatus(asyncDir, statusPath, "runId must be a string.");
  // mode may be absent in legacy files written before the field became mandatory.
  if (
    value.mode !== undefined &&
    (typeof value.mode !== "string" || !["single", "parallel", "chain"].includes(value.mode))
  ) {
    throw invalidStatus(asyncDir, statusPath, "mode is invalid.");
  }
  // Historical artifacts have carried retired/forward-compatible lifecycle
  // labels. Keep any string state readable, but fail closed to the canonical
  // in-memory state; never rewrite the historical record merely because its
  // state is unknown.
  if (typeof value.state !== "string")
    throw invalidStatus(asyncDir, statusPath, "state must be a string.");
  // startedAt is required for new-format files (those with a mode field) but may
  // be absent in legacy files that pre-date the field.
  if (value.mode !== undefined && !finiteNumber(value.startedAt))
    throw invalidStatus(asyncDir, statusPath, "startedAt must be a finite number.");
  else if (value.startedAt !== undefined && !finiteNumber(value.startedAt))
    throw invalidStatus(asyncDir, statusPath, "startedAt must be a finite number.");
  validateOptionalFiniteFields(asyncDir, statusPath, value, ROOT_FINITE_FIELDS, "");
  if (value.steps !== undefined && !Array.isArray(value.steps))
    throw invalidStatus(asyncDir, statusPath, "steps must be an array.");
  for (const [index, step] of (value.steps ?? []).entries()) {
    if (!isRecordValue(step))
      throw invalidStatus(asyncDir, statusPath, `steps[${index}] must be an object.`);
    if (typeof step.agent !== "string")
      throw invalidStatus(asyncDir, statusPath, `steps[${index}].agent must be a string.`);
    if (Object.hasOwn(step, "promptVariant") && !isSubagentPromptVariant(step.promptVariant))
      throw invalidStatus(
        asyncDir,
        statusPath,
        `steps[${index}].promptVariant must be "normal" or "ticket-free".`,
      );
    validateOptionalFiniteFields(
      asyncDir,
      statusPath,
      step,
      STEP_FINITE_FIELDS,
      `steps[${index}].`,
    );
    if (typeof step.status !== "string" || !STEP_STATES.has(step.status))
      throw invalidStatus(asyncDir, statusPath, `steps[${index}].status is invalid.`);
  }
  if (value.sessionId !== undefined && typeof value.sessionId !== "string")
    throw invalidStatus(asyncDir, statusPath, "sessionId must be a string.");
  if (value.awaited !== undefined && typeof value.awaited !== "boolean")
    throw invalidStatus(asyncDir, statusPath, "awaited must be a boolean.");
}

function normalizePersistedActivityState(value: unknown): ActivityState | undefined {
  return value === "needs_attention" ? value : undefined;
}

function normalizePersistedCompaction(value: unknown): { reason: CompactionReason } | undefined {
  if (!isRecordValue(value)) return undefined;
  const reason = value.reason;
  return reason === "manual" || reason === "threshold" || reason === "overflow"
    ? { reason }
    : undefined;
}

const normalizeLifecycleState = canonicalLifecycleState;
const normalizeStepState = canonicalLifecycleStepState;

export const CONTINUATION_PHASES: ReadonlySet<string> = new Set([
  "claimed",
  "reserved",
  "launched",
  "completed",
  "continued",
]);
const DEFAULT_MAX_TOKEN_BYTES = 120;
export const SAFE_LIFECYCLE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export function boundedToken(
  value: unknown,
  maxBytes = DEFAULT_MAX_TOKEN_BYTES,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const token = value.trim();
  return token && Buffer.byteLength(token, "utf8") <= maxBytes && SAFE_LIFECYCLE_TOKEN.test(token)
    ? token
    : undefined;
}

function hasContinuationMetadata(value: unknown): boolean {
  if (!isRecordValue(value)) return false;
  return (
    (typeof value.phase === "string" && CONTINUATION_PHASES.has(value.phase)) ||
    boundedToken(value.claimToken) !== undefined ||
    boundedToken(value.continuationRunId) !== undefined ||
    ["claimedAt", "ownerPid", "launchedAt", "completedAt", "continuedAt"].some((field) =>
      field === "ownerPid"
        ? typeof value[field] === "number" && Number.isSafeInteger(value[field]) && value[field] > 0
        : typeof value[field] === "number" && Number.isFinite(value[field]),
    )
  );
}

export function continuationKey(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value !== "string" || !/^\d+$/.test(value)) return undefined;
  const index = Number(value);
  return Number.isSafeInteger(index) ? String(index) : undefined;
}

function continuationMetadataForIndex(
  value: unknown,
  index: number,
): Record<string, unknown> | undefined {
  if (!isRecordValue(value)) return undefined;
  const expected = String(index);
  const candidate = Object.entries(value).find(([key]) => continuationKey(key) === expected)?.[1];
  return isRecordValue(candidate) ? candidate : undefined;
}

function projectLegacyContinuationMetadata(
  status: AsyncStatus & { cwd?: string },
  rootWasContinued: boolean,
  continuedIndexes: number[],
): void {
  const source = isRecordValue(status.lifecycle) ? status.lifecycle : {};
  let lifecycle = source;
  let byIndex = isRecordValue(source.continuationsByIndex)
    ? { ...source.continuationsByIndex }
    : undefined;
  if (
    rootWasContinued &&
    !hasContinuationMetadata(source.continuation) &&
    !hasContinuationMetadata(continuationMetadataForIndex(source.continuationsByIndex, 0))
  ) {
    lifecycle = { ...lifecycle, continuation: { phase: "completed" } };
  }
  for (const index of continuedIndexes) {
    const existing = continuationMetadataForIndex(byIndex, index);
    const rootEquivalent = index === 0 && hasContinuationMetadata(lifecycle.continuation);
    if (existing !== undefined && hasContinuationMetadata(existing)) continue;
    if (rootEquivalent) continue;
    byIndex ??= {};
    byIndex[String(index)] = { phase: "completed" };
  }
  if (byIndex) lifecycle = { ...lifecycle, continuationsByIndex: byIndex };
  if (lifecycle !== source) status.lifecycle = lifecycle;
}

/**
 * Validate and narrow one parsed JSON value before any status field is used.
 * Unknown keys are intentionally preserved for historical, open status
 * artifacts; only fields consumed by TLH are bounded and normalized.
 */
export function parsePersistedAsyncStatus(
  value: unknown,
  asyncDir: string,
  statusPath: string,
): AsyncStatus & { cwd?: string } {
  validateCoreStatus(asyncDir, statusPath, value);
  validateStatusProjection(value, asyncDir, statusPath);
  const status = value;
  const rootWasContinued = status.state === "continued";
  const continuedIndexes = (status.steps ?? [])
    .map((step, index) => (step.status === "continued" ? index : undefined))
    .filter((index): index is number => index !== undefined);
  status.state = normalizeLifecycleState(status.state);
  const terminalResult = parseSubagentTerminalResult(status.terminalResult);
  if (Object.hasOwn(status, "terminalResult") && !terminalResult)
    throw invalidStatus(asyncDir, statusPath, "terminalResult is invalid.");
  status.terminalResult = terminalResult;
  status.activityState = normalizePersistedActivityState(status.activityState);
  Reflect.deleteProperty(status, "durableAttentionReasons");
  if (status.lifecycle !== undefined) {
    if (!isRecordValue(status.lifecycle))
      throw invalidStatus(asyncDir, statusPath, "lifecycle must be an object.");
    const generation: unknown = status.lifecycle.generation;
    if (
      generation !== undefined &&
      (!Number.isSafeInteger(generation) || (typeof generation === "number" && generation < 0))
    )
      throw invalidStatus(
        asyncDir,
        statusPath,
        "lifecycle.generation must be a non-negative integer.",
      );
    if (
      status.lifecycle.resumeBlockedReason !== undefined &&
      status.lifecycle.resumeBlockedReason !== "supervisor_lifecycle_failure"
    )
      throw invalidStatus(asyncDir, statusPath, "lifecycle.resumeBlockedReason is invalid.");
  }
  projectLegacyContinuationMetadata(status, rootWasContinued, continuedIndexes);

  if (status.processCleanup !== undefined) {
    const processCleanup = normalizeChildProcessCleanup(status.processCleanup);
    if (!processCleanup) throw invalidStatus(asyncDir, statusPath, "processCleanup is invalid.");
    status.processCleanup = processCleanup;
  }
  if (status.projectAgents !== undefined) {
    if (!Array.isArray(status.projectAgents))
      throw invalidStatus(asyncDir, statusPath, "projectAgents must be an array.");
    for (const [index, capture] of status.projectAgents.entries()) {
      if (!normalizeProjectAgentIdentity(capture))
        throw invalidStatus(asyncDir, statusPath, `projectAgents[${index}] is invalid.`);
    }
  }
  for (const [index, step] of (status.steps ?? []).entries()) {
    if (step.ticketId !== undefined) {
      const normalizedTicket = persistedTicketId(step.ticketId);
      if (normalizedTicket) step.ticketId = normalizedTicket;
      else delete step.ticketId;
    }
    step.status = normalizeStepState(step.status);
    step.activityState = normalizePersistedActivityState(step.activityState);
    step.compaction = normalizePersistedCompaction(step.compaction);
    Reflect.deleteProperty(step, "durableAttentionReasons");
    const terminalResult = parseSubagentTerminalResult(step.terminalResult);
    if (Object.hasOwn(step, "terminalResult") && !terminalResult)
      throw invalidStatus(asyncDir, statusPath, `steps[${index}].terminalResult is invalid.`);
    step.terminalResult = terminalResult;
    if (step.projectAgent !== undefined && !normalizeProjectAgentIdentity(step.projectAgent))
      throw invalidStatus(asyncDir, statusPath, `steps[${index}].projectAgent is invalid.`);
    step.contextUsage = parseContextUsageDiagnostics(step.contextUsage);
    step.contextPressure = parseContextPressureProjection(step.contextPressure);
    step.contextPressureCrossedThresholds = parseContextPressureCrossedThresholds(
      step.contextPressureCrossedThresholds,
    );
    step.terminationReason = parseSubagentTerminationReason(step.terminationReason);
    step.childLocation = parsePersistedChildLocationSnapshot(step.childLocation);
  }
  return status;
}

export function latestTimestamp(...values: Array<number | undefined>): number | undefined {
  const finite = values.filter(
    (value): value is number => value !== undefined && Number.isFinite(value),
  );
  return finite.length ? Math.max(...finite) : undefined;
}
