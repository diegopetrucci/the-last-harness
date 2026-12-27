// Generated from extensions/subagents/src/shared/recent-progress.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { truncateWithMarker } from "./string-utils.js";
export const RECENT_PROGRESS_ITEM_LIMIT = 50;
export const SHOWN_RECENT_TOOLS = 3;
const SHOWN_OUTPUT_LINES = 5;
const OUTPUT_LINE_LENGTH = 400;
export function appendRecentProgressItem(items, item) {
    items.push(item);
    if (items.length > RECENT_PROGRESS_ITEM_LIMIT) {
        items.splice(0, items.length - RECENT_PROGRESS_ITEM_LIMIT);
    }
}
export function appendRecentStepOutput(step, lines) {
    for (const line of lines) {
        if (line.trim())
            appendRecentProgressItem((step.recentOutput ??= []), line);
    }
}
export function appendRecentTool(tools, tool, output) {
    const lines = output.split("\n").filter((line) => line.trim());
    appendRecentProgressItem(tools, {
        ...tool,
        output: lines
            .slice(-SHOWN_OUTPUT_LINES)
            .map((line) => truncateWithMarker(line, OUTPUT_LINE_LENGTH, "…")),
    });
    let room = SHOWN_OUTPUT_LINES;
    for (const [age, recent] of [...tools].reverse().entries()) {
        const kept = age < SHOWN_RECENT_TOOLS && room > 0 ? recent.output?.slice(-room) : undefined;
        if (kept?.length)
            recent.output = kept;
        else
            delete recent.output;
        room -= kept?.length ?? 0;
    }
}
