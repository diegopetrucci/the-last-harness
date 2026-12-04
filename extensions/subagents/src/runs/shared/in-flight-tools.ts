/**
 * Track the tool calls a child turn still has in flight.
 *
 * Pi runs a turn's tool calls in parallel: every `tool_execution_start` for the
 * batch is emitted first, then each `tool_execution_end` arrives as that tool
 * finishes, in any order. A single "current tool" slot cannot answer either
 * question the runners ask it — "is a tool still running?" (idle watchdog) and
 * "which tool started most recently and is still running?" (progress display) —
 * because the first end for a short sibling clears the slot while a long sibling
 * is still running.
 *
 * The tracker is pure bookkeeping: no clocks beyond the caller-provided
 * `startedAt` and no I/O, so both runners can share it.
 */

export interface InFlightTool {
  /** Upstream `toolCallId`, present only when the child protocol supplied one. */
  toolCallId?: string;
  tool: string;
  /** Caller-rendered argument preview, exactly as published in progress. */
  args?: string;
  path?: string;
  startedAt: number;
}

export interface InFlightToolEndQuery {
  toolCallId?: string;
  toolName?: string;
}

export interface InFlightTools {
  /** Record a started tool call; calls stay in start order. */
  start(tool: InFlightTool): void;
  /**
   * Remove and return the ended tool call: the entry with the same
   * `toolCallId` when both sides carry one, else the oldest entry with the same
   * tool name, else the oldest entry. An end whose id matches nothing only falls
   * back to entries that have no `toolCallId`. Returns undefined when nothing is in flight.
   */
  end(query: InFlightToolEndQuery): InFlightTool | undefined;
  /** Most recently started tool call that is still in flight. */
  latest(): InFlightTool | undefined;
  /** Number of tool calls still in flight. */
  readonly size: number;
  clear(): void;
}

export function createInFlightTools(): InFlightTools {
  const calls: InFlightTool[] = [];

  const indexOfEnded = (query: InFlightToolEndQuery): number => {
    const toolCallId = query.toolCallId;
    if (toolCallId !== undefined) {
      const byId = calls.findIndex((call) => call.toolCallId === toolCallId);
      if (byId >= 0) return byId;
    }
    // An end carrying an id that matches nothing may only fall back to calls that
    // never had an id; removing a sibling with a different explicit id would lose a live call.
    const candidate = (call: InFlightTool): boolean =>
      toolCallId === undefined || call.toolCallId === undefined;
    if (query.toolName !== undefined) {
      const byName = calls.findIndex((call) => candidate(call) && call.tool === query.toolName);
      if (byName >= 0) return byName;
    }
    return calls.findIndex(candidate);
  };

  return {
    start(tool: InFlightTool): void {
      calls.push({ ...tool });
    },
    end(query: InFlightToolEndQuery): InFlightTool | undefined {
      const index = indexOfEnded(query);
      if (index < 0) return undefined;
      return calls.splice(index, 1)[0];
    },
    latest(): InFlightTool | undefined {
      return calls.length > 0 ? calls[calls.length - 1] : undefined;
    },
    get size(): number {
      return calls.length;
    },
    clear(): void {
      calls.length = 0;
    },
  };
}
