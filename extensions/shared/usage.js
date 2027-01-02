// Generated from extensions/shared/usage.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export const SUBSCRIPTION_USAGE_PROVIDERS = ["openai-codex", "anthropic"];
function finiteNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function counter(value) {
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
};
const tokenFields = Object.values(tokenAliases).flat();
export function hasUsageFields(value) {
    return (tokenFields.some((key) => key in value) ||
        "total" in value ||
        "totalTokens" in value ||
        "cost" in value ||
        "costUsd" in value);
}
function readCounter(value, aliases) {
    for (const key of aliases) {
        const count = counter(value[key]);
        if (count !== undefined)
            return count;
    }
    return 0;
}
export function usageTokens(value) {
    return {
        input: readCounter(value, tokenAliases.input),
        output: readCounter(value, tokenAliases.output),
        cacheRead: readCounter(value, tokenAliases.cacheRead),
        cacheWrite: readCounter(value, tokenAliases.cacheWrite),
    };
}
export function usageCostUsd(usage) {
    const cost = usage.cost;
    if (cost && typeof cost === "object") {
        const fields = cost;
        const total = finiteNumber(fields.total);
        if (total !== undefined)
            return total;
        const components = [fields.input, fields.output, fields.cacheRead, fields.cacheWrite].map(finiteNumber);
        if (components.some((part) => part !== undefined)) {
            return components.reduce((sum, part) => sum + (part ?? 0), 0);
        }
    }
    return finiteNumber(cost) ?? finiteNumber(usage.costUsd) ?? 0;
}
export function hasStandaloneUsage(type) {
    return type === "usage" || type === "branch_summary" || type === "compaction";
}
