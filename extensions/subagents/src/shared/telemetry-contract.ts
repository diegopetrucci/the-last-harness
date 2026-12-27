/** The version of the local, privacy-safe telemetry envelope. */
export const SUBAGENT_RUN_TELEMETRY_SCHEMA_VERSION = 1 as const;

const TELEMETRY_STATES_VALUES = [
  "queued",
  "running",
  "completed",
  "failed",
  "paused",
  "cancelled",
  "continued",
] as const;
export type SubagentTelemetryState = (typeof TELEMETRY_STATES_VALUES)[number];
export const TELEMETRY_STATES: ReadonlySet<string> = new Set(TELEMETRY_STATES_VALUES);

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
] as const;
export type AcceptanceLedgerStatus = (typeof ACCEPTANCE_STATUSES_VALUES)[number];
export const ACCEPTANCE_STATUSES: ReadonlySet<string> = new Set(ACCEPTANCE_STATUSES_VALUES);
