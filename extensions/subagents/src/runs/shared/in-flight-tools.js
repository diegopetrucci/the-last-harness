// Generated from extensions/subagents/src/runs/shared/in-flight-tools.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export function createInFlightTools() {
    const calls = [];
    const indexOfEnded = (query) => {
        const toolCallId = query.toolCallId;
        if (toolCallId !== undefined) {
            const byId = calls.findIndex((call) => call.toolCallId === toolCallId);
            if (byId >= 0)
                return byId;
        }
        const candidate = (call) => toolCallId === undefined || call.toolCallId === undefined;
        if (query.toolName !== undefined) {
            const byName = calls.findIndex((call) => candidate(call) && call.tool === query.toolName);
            if (byName >= 0)
                return byName;
        }
        return calls.findIndex(candidate);
    };
    return {
        start(tool) {
            calls.push({ ...tool });
        },
        end(query) {
            const index = indexOfEnded(query);
            if (index < 0)
                return undefined;
            return calls.splice(index, 1)[0];
        },
        latest() {
            return calls.length > 0 ? calls[calls.length - 1] : undefined;
        },
        get size() {
            return calls.length;
        },
        clear() {
            calls.length = 0;
        },
    };
}
