import { PACKAGED_PRIMARY_AGENT_ROLES } from "./shared/project-agent-provenance.js";

export const DEFAULT_PRIMARY_AGENT = "architect";
export const PRIMARY_AGENT_SESSION_STATE_ENTRY = "tlh-primary-agent-state";
/** @type {readonly string[]} */
export const SELECTABLE_PRIMARY_AGENTS = Object.freeze([...PACKAGED_PRIMARY_AGENT_ROLES]);
/** @type {readonly string[]} */
export const PRIMARY_AGENT_CYCLE = SELECTABLE_PRIMARY_AGENTS;

const PRIMARY_AGENT_SELECTIONS = new Set(PRIMARY_AGENT_CYCLE);

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(value, key) {
  return Object.hasOwn(value, key);
}

function normalizeSelection(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : undefined;
}

function invalidSelectionLabel(value) {
  if (typeof value === "string") {
    return value.trim() || String(value);
  }
  return String(value);
}

// The retired "disabled" mode is no longer a valid selection. Inputs that used
// to resolve to it fall back to the default primary through the generic
// invalid-selection path (reported via `invalidSelected`).
const RETIRED_DISABLED_SELECTION = "disabled";

export function resolvePrimaryAgentConfig(config) {
  if (!isRecord(config)) {
    return { selection: DEFAULT_PRIMARY_AGENT };
  }

  if (config.enabled === false) {
    return { selection: DEFAULT_PRIMARY_AGENT, invalidSelected: RETIRED_DISABLED_SELECTION };
  }

  if (hasOwn(config, "selected")) {
    const selected = normalizeSelection(config.selected);
    if (selected && PRIMARY_AGENT_SELECTIONS.has(selected)) {
      return { selection: selected };
    }
    return {
      selection: DEFAULT_PRIMARY_AGENT,
      invalidSelected: invalidSelectionLabel(config.selected),
    };
  }

  return { selection: DEFAULT_PRIMARY_AGENT };
}

export function resolvePrimaryAgentSessionState(data) {
  if (typeof data === "boolean") {
    return data
      ? { selection: DEFAULT_PRIMARY_AGENT }
      : { selection: DEFAULT_PRIMARY_AGENT, invalidSelected: RETIRED_DISABLED_SELECTION };
  }
  if (!isRecord(data)) {
    return {};
  }

  if (data.enabled === false) {
    return { selection: DEFAULT_PRIMARY_AGENT, invalidSelected: RETIRED_DISABLED_SELECTION };
  }

  if (hasOwn(data, "selected")) {
    const selected = normalizeSelection(data.selected);
    if (selected && PRIMARY_AGENT_SELECTIONS.has(selected)) {
      return { selection: selected };
    }
    return {
      selection: DEFAULT_PRIMARY_AGENT,
      invalidSelected: invalidSelectionLabel(data.selected),
    };
  }

  if (data.enabled === true) {
    return { selection: DEFAULT_PRIMARY_AGENT };
  }

  return {};
}

export function primaryAgentSelectionFromBranch(entries) {
  if (!Array.isArray(entries)) {
    return {};
  }

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      !isRecord(entry) ||
      entry.type !== "custom" ||
      entry.customType !== PRIMARY_AGENT_SESSION_STATE_ENTRY
    ) {
      continue;
    }
    return resolvePrimaryAgentSessionState(entry.data);
  }
  return {};
}

export function nextPrimaryAgentSelection(currentSelection) {
  const index = PRIMARY_AGENT_CYCLE.indexOf(currentSelection);
  return PRIMARY_AGENT_CYCLE[(index + 1) % PRIMARY_AGENT_CYCLE.length];
}

export function primaryAgentDefaultLabel(config) {
  if (!isRecord(config) || (!hasOwn(config, "enabled") && !hasOwn(config, "selected"))) {
    return `unset (TLH default: ${DEFAULT_PRIMARY_AGENT})`;
  }

  const resolution = resolvePrimaryAgentConfig(config);
  if (resolution.invalidSelected) {
    return `invalid "${resolution.invalidSelected}" (TLH fallback: ${DEFAULT_PRIMARY_AGENT})`;
  }
  return resolution.selection;
}
