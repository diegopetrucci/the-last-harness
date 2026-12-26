// Generated from extensions/subagents/src/shared/telemetry-contract.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export const SUBAGENT_RUN_TELEMETRY_SCHEMA_VERSION = 1;
const TELEMETRY_STATES_VALUES = [
    "queued",
    "running",
    "completed",
    "failed",
    "paused",
    "cancelled",
    "continued",
];
export const TELEMETRY_STATES = new Set(TELEMETRY_STATES_VALUES);
const ACCEPTANCE_STATUSES_VALUES = [
    "not-required",
    "claimed",
    "attested",
    "checked",
    "verified",
    "reviewed",
    "accepted",
    "rejected",
    "skipped",
];
export const ACCEPTANCE_STATUSES = new Set(ACCEPTANCE_STATUSES_VALUES);
