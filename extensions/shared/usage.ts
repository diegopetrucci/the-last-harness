export const SUBSCRIPTION_USAGE_PROVIDERS = ["openai-codex", "anthropic"] as const;

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function counter(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

const tokenAliases = {
  input: ["input", "inputTokens"],
  output: ["output", "outputTokens"],
  cacheRead: ["cacheRead", "cacheReadTokens", "cache_read_input_tokens", "cacheReadInputTokens"],
  cacheWrite: [
    "cacheWrite",
    "cacheWriteTokens",
    "cache_creation_input_tokens",
    "cacheWriteInputTokens",
  ],
} as const;

const tokenFields = Object.values(tokenAliases).flat();
type TokenField = (typeof tokenFields)[number];
type UsageFields = Partial<Record<TokenField | "cost" | "costUsd", unknown>>;

export function hasUsageFields(value: Record<string, unknown>): boolean {
  return (
    tokenFields.some((key) => key in value) ||
    "total" in value ||
    "totalTokens" in value ||
    "cost" in value ||
    "costUsd" in value
  );
}

/** Prefer current Pi counters, including zero, before trying persisted aliases. */
function readCounter(value: UsageFields, aliases: readonly TokenField[]): number {
  for (const key of aliases) {
    const count = counter(value[key]);
    if (count !== undefined) return count;
  }
  return 0;
}

export function usageTokens(value: UsageFields) {
  return {
    input: readCounter(value, tokenAliases.input),
    output: readCounter(value, tokenAliases.output),
    cacheRead: readCounter(value, tokenAliases.cacheRead),
    cacheWrite: readCounter(value, tokenAliases.cacheWrite),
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
