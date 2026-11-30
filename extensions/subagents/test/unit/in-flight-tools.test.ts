import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createInFlightTools, type InFlightTool } from "../../src/runs/shared/in-flight-tools.ts";

function tool(
  overrides: Partial<InFlightTool> & { tool: string; startedAt: number },
): InFlightTool {
  return { ...overrides };
}

describe("createInFlightTools", () => {
  it("starts empty and tracks size in start order", () => {
    const inFlight = createInFlightTools();
    assert.equal(inFlight.size, 0);
    assert.equal(inFlight.latest(), undefined);

    inFlight.start(tool({ tool: "bash", startedAt: 1 }));
    inFlight.start(tool({ tool: "read", startedAt: 2 }));
    assert.equal(inFlight.size, 2);
    // latest() is the most recently started call, not the first one.
    assert.equal(inFlight.latest()?.tool, "read");
  });

  it("ends calls by toolCallId so out-of-order ends remove the right call", () => {
    const inFlight = createInFlightTools();
    inFlight.start(tool({ toolCallId: "call-long", tool: "bash", args: "validate", startedAt: 1 }));
    inFlight.start(
      tool({ toolCallId: "call-short", tool: "bash", args: "git diff", startedAt: 2 }),
    );
    inFlight.start(tool({ toolCallId: "call-read", tool: "read", startedAt: 3 }));

    const short = inFlight.end({ toolCallId: "call-short", toolName: "bash" });
    assert.equal(short?.args, "git diff");
    assert.equal(inFlight.size, 2);
    // The long bash call is still tracked even though its sibling ended first.
    assert.deepEqual(
      [inFlight.latest()?.toolCallId],
      ["call-read"],
      "latest() reports the most recently started remaining call",
    );

    const read = inFlight.end({ toolCallId: "call-read" });
    assert.equal(read?.tool, "read");
    assert.equal(inFlight.latest()?.toolCallId, "call-long");

    const long = inFlight.end({ toolCallId: "call-long" });
    assert.equal(long?.args, "validate");
    assert.equal(inFlight.size, 0);
    assert.equal(inFlight.latest(), undefined);
    assert.equal(inFlight.end({ toolCallId: "call-long" }), undefined);
  });

  it("prefers toolCallId over tool name when both are present", () => {
    const inFlight = createInFlightTools();
    inFlight.start(tool({ toolCallId: "call-a", tool: "bash", args: "first", startedAt: 1 }));
    inFlight.start(tool({ toolCallId: "call-b", tool: "bash", args: "second", startedAt: 2 }));

    const ended = inFlight.end({ toolCallId: "call-b", toolName: "bash" });
    assert.equal(ended?.args, "second");
    assert.equal(inFlight.size, 1);
    assert.equal(inFlight.latest()?.args, "first");
  });

  it("falls back to the oldest call with the same tool name when ids are missing", () => {
    const inFlight = createInFlightTools();
    inFlight.start(tool({ tool: "bash", args: "first", startedAt: 1 }));
    inFlight.start(tool({ tool: "read", startedAt: 2 }));
    inFlight.start(tool({ tool: "bash", args: "second", startedAt: 3 }));

    const ended = inFlight.end({ toolName: "bash" });
    assert.equal(ended?.args, "first");
    assert.equal(inFlight.size, 2);
    assert.equal(inFlight.latest()?.args, "second");
  });

  it("falls back to the oldest remaining call when nothing matches", () => {
    const inFlight = createInFlightTools();
    inFlight.start(tool({ tool: "bash", args: "first", startedAt: 1 }));
    inFlight.start(tool({ tool: "read", startedAt: 2 }));

    // Ids on the end side but not the start side: no id or name match remains.
    const ended = inFlight.end({ toolCallId: "call-unknown", toolName: "grep" });
    assert.equal(ended?.tool, "bash");
    assert.equal(inFlight.size, 1);

    // No identifying fields at all still drains the oldest call.
    assert.equal(inFlight.end({})?.tool, "read");
    assert.equal(inFlight.size, 0);
  });

  it("keeps its own copy of each started call", () => {
    const inFlight = createInFlightTools();
    const started = tool({ tool: "bash", args: "first", startedAt: 1 });
    inFlight.start(started);
    started.args = "mutated";

    assert.equal(inFlight.latest()?.args, "first");
  });

  it("clear() drops every in-flight call", () => {
    const inFlight = createInFlightTools();
    inFlight.start(tool({ tool: "bash", startedAt: 1 }));
    inFlight.start(tool({ tool: "read", startedAt: 2 }));

    inFlight.clear();
    assert.equal(inFlight.size, 0);
    assert.equal(inFlight.latest(), undefined);
    assert.equal(inFlight.end({ toolName: "bash" }), undefined);

    // The tracker stays usable after a clear.
    inFlight.start(tool({ tool: "edit", path: "src/a.ts", startedAt: 3 }));
    assert.equal(inFlight.latest()?.path, "src/a.ts");
    assert.equal(inFlight.size, 1);
  });

  it("does not let an unmatched end id remove a live sibling with a different id", () => {
    const inFlight = createInFlightTools();
    inFlight.start(tool({ toolCallId: "a", tool: "bash", startedAt: 1 }));
    inFlight.start(tool({ tool: "bash", startedAt: 2 }));

    assert.equal(inFlight.end({ toolCallId: "ghost", toolName: "bash" })?.toolCallId, undefined);
    assert.equal(inFlight.size, 1);
    assert.equal(inFlight.latest()?.toolCallId, "a");
    // Only id-bearing siblings remain, so a further unmatched id removes nothing.
    assert.equal(inFlight.end({ toolCallId: "ghost", toolName: "bash" }), undefined);
    assert.equal(inFlight.size, 1);
  });

  it("treats an empty string toolCallId as an explicit id", () => {
    const inFlight = createInFlightTools();
    inFlight.start(tool({ toolCallId: "", tool: "bash", startedAt: 1 }));
    inFlight.start(tool({ toolCallId: "a", tool: "bash", startedAt: 2 }));

    assert.equal(inFlight.end({ toolCallId: "ghost", toolName: "bash" }), undefined);
    assert.equal(inFlight.size, 2);
    assert.equal(inFlight.end({ toolCallId: "", toolName: "bash" })?.startedAt, 1);
    assert.equal(inFlight.latest()?.toolCallId, "a");
  });
});
