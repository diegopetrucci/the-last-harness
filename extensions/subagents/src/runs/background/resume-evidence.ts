/** Shared checks for artifact IDs and recovery hints. Resume admission also checks ownership and persisted budgets. */
import type { SubagentResultStatus } from "../../shared/types.ts";
import * as fs from "node:fs";
import * as path from "node:path";

// User-supplied artifact keys have a tighter bound than display-only telemetry IDs.
const MAX_ASYNC_RUN_ID_LENGTH = 128;

export function asyncRunIdError(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return "id must not be empty.";
  if (value.length > MAX_ASYNC_RUN_ID_LENGTH) {
    return `id must be at most ${MAX_ASYNC_RUN_ID_LENGTH} characters.`;
  }
  if (!isPathFreeRunId(value)) return "id must be an async run id or prefix, not a path.";
  return undefined;
}

export function isPathFreeRunId(value: string): boolean {
  return (
    value !== "." &&
    !hasUnsafeIdentifierCharacters(value) &&
    !path.isAbsolute(value) &&
    !/[\\/]/.test(value) &&
    !value.includes("..")
  );
}

function hasUnsafeIdentifierCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029;
  });
}

const MAX_SESSION_PATH_CHARS = 4_096;

export const BUDGET_EXHAUSTION_GUIDANCE =
  "Budget exhausted: this child instance is permanently expired. Inspect partial output, artifacts, and files before deciding on a fresh dispatch; do not resume or mechanically redispatch the unchanged task.";

export function isRoleBudgetExhausted(value: {
  timedOut?: unknown;
  timeoutOwner?: unknown;
  terminationReason?: unknown;
}): boolean {
  return (
    value.timeoutOwner === "role" &&
    (value.timedOut === true || value.terminationReason === "timed_out")
  );
}

export function normalizeSessionPath(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_SESSION_PATH_CHARS
    ? value
    : undefined;
}

export function hasExistingSessionFile(value: unknown): value is string {
  const sessionPath = normalizeSessionPath(value);
  return sessionPath !== undefined && fs.existsSync(sessionPath);
}

export function isValidChildIndex(value: unknown, childCount: number): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < childCount
  );
}

/** Prefer failed work, then paused work, then completed work. Keep the watcher’s requester-first order for supervisor pauses. */
export function selectResumeChild(
  children: readonly {
    index?: number;
    status: SubagentResultStatus;
    sessionPath?: unknown;
    timedOut?: unknown;
    timeoutOwner?: unknown;
    terminationReason?: unknown;
  }[],
  childCount: number,
  tieBreak: "index" | "watcher" = "index",
): { index: number; sessionPath: string; childCount: number } | undefined {
  for (const status of ["failed", "paused", "completed"] as const) {
    let selected: { index: number; sessionPath: string; childCount: number } | undefined;
    for (const child of children) {
      if (child.status !== status || isRoleBudgetExhausted(child)) continue;
      const { index, sessionPath } = child;
      if (!isValidChildIndex(index, childCount) || (selected && selected.index <= index)) continue;
      if (!hasExistingSessionFile(sessionPath)) continue;
      selected = { index, sessionPath, childCount };
      if (tieBreak === "watcher") return selected;
    }
    if (selected) return selected;
  }
  return undefined;
}
