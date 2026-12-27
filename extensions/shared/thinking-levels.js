// Generated from extensions/shared/thinking-levels.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export function splitKnownThinkingSuffix(model) {
    const colonIdx = model.lastIndexOf(":");
    if (colonIdx === -1)
        return { baseModel: model, thinkingSuffix: "" };
    const suffix = THINKING_LEVELS.find((level) => level === model.substring(colonIdx + 1));
    if (!suffix)
        return { baseModel: model, thinkingSuffix: "" };
    return {
        baseModel: model.substring(0, colonIdx),
        thinkingSuffix: `:${suffix}`,
    };
}
