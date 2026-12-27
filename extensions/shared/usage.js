// Generated from extensions/shared/usage.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export const SUBSCRIPTION_USAGE_PROVIDERS = ["openai-codex", "anthropic"];
function finiteNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function counter(value) {
    const number = finiteNumber(value);
    return number !== undefined && number >= 0 ? number : undefined;
}
export function usageTokens(value) {
    return {
        input: counter(value.input) ?? counter(value.inputTokens) ?? 0,
        output: counter(value.output) ?? counter(value.outputTokens) ?? 0,
        cacheRead: counter(value.cacheRead) ??
            counter(value.cacheReadTokens) ??
            counter(value.cache_read_input_tokens) ??
            counter(value.cacheReadInputTokens) ??
            0,
        cacheWrite: counter(value.cacheWrite) ??
            counter(value.cacheWriteTokens) ??
            counter(value.cache_creation_input_tokens) ??
            counter(value.cacheWriteInputTokens) ??
            0,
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
