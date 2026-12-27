export const SUBSCRIPTION_USAGE_PROVIDERS = ["openai-codex", "anthropic"] as const;

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function counter(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

type UsageFields = {
  input?: unknown;
  inputTokens?: unknown;
  output?: unknown;
  outputTokens?: unknown;
  cacheRead?: unknown;
  cacheReadTokens?: unknown;
  cache_read_input_tokens?: unknown;
  cacheReadInputTokens?: unknown;
  cacheWrite?: unknown;
  cacheWriteTokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cacheWriteInputTokens?: unknown;
  cost?: unknown;
  costUsd?: unknown;
};

/** Prefer current Pi counters, including zero, before trying persisted aliases. */
export function usageTokens(value: UsageFields) {
  return {
    input: counter(value.input) ?? counter(value.inputTokens) ?? 0,
    output: counter(value.output) ?? counter(value.outputTokens) ?? 0,
    cacheRead:
      counter(value.cacheRead) ??
      counter(value.cacheReadTokens) ??
      counter(value.cache_read_input_tokens) ??
      counter(value.cacheReadInputTokens) ??
      0,
    cacheWrite:
      counter(value.cacheWrite) ??
      counter(value.cacheWriteTokens) ??
      counter(value.cache_creation_input_tokens) ??
      counter(value.cacheWriteInputTokens) ??
      0,
  };
}

/** A recorded total already includes the components. Never add them twice. */
export function usageCostUsd(usage: UsageFields): number {
  const cost = usage.cost;
  if (cost && typeof cost === "object") {
    const fields = cost as Record<string, unknown>;
    const total = finiteNumber(fields.total);
    if (total !== undefined) return total;
    const components = [fields.input, fields.output, fields.cacheRead, fields.cacheWrite].map(
      finiteNumber,
    );
    if (components.some((part) => part !== undefined)) {
      return components.reduce<number>((sum, part) => sum + (part ?? 0), 0);
    }
  }
  return finiteNumber(cost) ?? finiteNumber(usage.costUsd) ?? 0;
}

/** Entries with spend outside an assistant or tool-result message. */
export function hasStandaloneUsage(type: unknown): boolean {
  return type === "usage" || type === "branch_summary" || type === "compaction";
}
