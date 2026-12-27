import { truncateWithMarker } from "./string-utils.ts";

/**
 * Retain the same bounded window for completed tool records as live output.
 * Arguments stay exact; only entries older than the newest 50 are discarded.
 */
export const RECENT_PROGRESS_ITEM_LIMIT = 50;

export const SHOWN_RECENT_TOOLS = 3;
const SHOWN_OUTPUT_LINES = 5;
const OUTPUT_LINE_LENGTH = 400;

export interface RecentTool {
  tool: string;
  args: string;
  endMs: number;
  output?: string[];
}

export function appendRecentProgressItem<T>(items: T[], item: T): void {
  items.push(item);
  if (items.length > RECENT_PROGRESS_ITEM_LIMIT) {
    items.splice(0, items.length - RECENT_PROGRESS_ITEM_LIMIT);
  }
}

export function appendRecentStepOutput(
  step: { recentOutput?: string[] },
  lines: readonly string[],
): void {
  for (const line of lines) {
    if (line.trim()) appendRecentProgressItem((step.recentOutput ??= []), line);
  }
}

/**
 * status.json is rewritten throughout a run, so keep only the output live detail shows:
 * the last lines, shortened, shared by the newest tools with the newest served first.
 */
export function appendRecentTool(tools: RecentTool[], tool: RecentTool, output: string): void {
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
    if (kept?.length) recent.output = kept;
    else delete recent.output;
    room -= kept?.length ?? 0;
  }
}
