/** Stable machine-readable reasons why a child execution segment terminated. */
const reasons = [
  "completed",
  "output_limit",
  "model_error",
  "interrupted",
  "timed_out",
  "tool_budget_blocked",
  "paused",
  "cancelled",
  "process_exit",
  "context_exhausted",
  "unknown",
] as const;

export type SubagentTerminationReason = (typeof reasons)[number];
export const TERMINATION_REASONS: ReadonlySet<string> = new Set(reasons);

export function isSubagentTerminationReason(value: unknown): value is SubagentTerminationReason {
  return typeof value === "string" && TERMINATION_REASONS.has(value);
}
