// Generated from extensions/subagents/src/shared/termination-reasons.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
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
];
export const TERMINATION_REASONS = new Set(reasons);
export function isSubagentTerminationReason(value) {
    return typeof value === "string" && TERMINATION_REASONS.has(value);
}
