import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { GCProfiler, getHeapStatistics } from "node:v8";
import {
  BINARY_CONTENT_PLACEHOLDER,
  safeTerminalDocument,
  safeTerminalDocumentLeaf,
  safeTerminalText,
} from "../../src/shared/display-text.ts";
import {
  formatAsyncRunList,
  type AsyncRunSummary,
} from "../../src/runs/background/async-status.ts";
import { ownerState, OWNER_SESSION } from "../support/run-status-fixtures.ts";
import { inspectSubagentStatus } from "../../src/runs/background/run-status.ts";
import { formatAwaitedNativeSubagentResult } from "../../src/shared/result-formatting.ts";

const unsafe = "visible \x1b[31mred\x1b[0m\x07tail";

function assertTerminalSafe(text: string): void {
  assert.equal(text.includes("\x1b"), false, `unexpected ESC in ${JSON.stringify(text)}`);
  assert.equal(text.includes("\x07"), false, `unexpected BEL in ${JSON.stringify(text)}`);
  assert.match(text, /visible red tail/);
}

function textContent(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

/** Heap bytes allocated by `run`, summed across collections so the count does not depend on load. */
function allocatedBytes(run: () => void): number {
  const profiler = new GCProfiler();
  let allocated = 0;
  let used = getHeapStatistics().used_heap_size;
  profiler.start();
  run();
  const finalUsed = getHeapStatistics().used_heap_size;
  for (const { beforeGC, afterGC } of profiler.stop().statistics) {
    allocated += beforeGC.heapStatistics.usedHeapSize - used;
    used = afterGC.heapStatistics.usedHeapSize;
  }
  return allocated + finalUsed - used;
}

describe("safeTerminalText", () => {
  it("strips terminal sequences and unsafe controls while preserving readable Unicode", () => {
    assert.equal(safeTerminalText(unsafe), "visible red tail");
    assert.equal(safeTerminalText("echo\x01rm"), "echo rm");
    assert.equal(safeTerminalText("你好 ✅ café\tline\nnext"), "你好 ✅ café\tline next");
    assert.equal(safeTerminalText("line\r\nnext\rfinal"), "line next final");
    assert.equal(safeTerminalDocumentLeaf("line\r\nnext\rfinal"), "line\nnext\nfinal");
    assert.equal(safeTerminalDocument("line\r\nnext\rfinal"), "line\nnext\nfinal");
  });

  it("consumes OSC sequences terminated by BEL and ST without adding spaces", () => {
    assert.equal(safeTerminalText("before\x1b]title\x07after"), "beforeafter");
    assert.equal(safeTerminalText("before\x1b]title\x1b\\after"), "beforeafter");
  });

  it("consumes C1 CSI and OSC introducers", () => {
    assert.equal(safeTerminalText("before\x9b31mafter"), "beforeafter");
    assert.equal(safeTerminalText("before\x9dtitle\x07after"), "beforeafter");
    assert.equal(safeTerminalText("before\x9dtitle\x9cafter"), "beforeafter");
  });

  it("separates bare controls and removes DEL without noisy ANSI spacing", () => {
    assert.equal(safeTerminalText("before\x01middle\x7fafter"), "before middle after");
    assert.equal(safeTerminalText("before\x1b[31mmiddle\x1b[0mafter"), "beforemiddleafter");
  });

  it("decides each separator from the last visible character", () => {
    const cases: Array<[input: string, expected: string]> = [
      ["", ""],
      ["\x01\x02", ""],
      ["\x01a\x02", "a"],
      ["a\x01\x02\x03b", "a b"],
      ["a\x01b\x02c", "a b c"],
      ["a \x01b\x02c", "a b c"],
      ["a\x01 b", "a b"],
      ["a\t\x01b\r\n\x02c", "a\tb\nc"],
      ["\x1b[31m\x01b", "b"],
      ["a\x01\x1b[31mb", "a b"],
      ["a\x1b]title\x07\x01b", "a b"],
      ["a\x01\x9b1m\x9dtitle\x9cb", "a b"],
      ["👍\x01👍", "👍 👍"],
      ["\ud83d\x01\udc4d", "\ud83d \udc4d"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(safeTerminalDocument(input), expected, JSON.stringify(input));
    }
  });

  it("copies a bounded number of bytes per character however long the input is", () => {
    // Reading back the text under construction makes V8 copy all of it, which here
    // costs over 13,000 bytes per character. Appending alone costs about 100 at most.
    for (const unit of ["plain text ", "a\x01"]) {
      const input = unit.repeat(50_000 / unit.length);
      const bytes = allocatedBytes(() => safeTerminalDocument(input)) / input.length;
      assert.ok(bytes < 1_000, `${JSON.stringify(unit)}: ${bytes} bytes per character`);
    }
  });

  it("uses a binary placeholder for NUL and control-dense leaf content", () => {
    assert.equal(safeTerminalText("prefix\x00suffix"), BINARY_CONTENT_PLACEHOLDER);
    assert.equal(safeTerminalText("\x01\x02\x03\x04\x05\x06abcd"), BINARY_CONTENT_PLACEHOLDER);
    assert.equal(safeTerminalDocumentLeaf("prefix\x00suffix"), BINARY_CONTENT_PLACEHOLDER);
    assert.equal(
      safeTerminalDocumentLeaf("\x01\x02\x03\x04\x05\x06abcd"),
      BINARY_CONTENT_PLACEHOLDER,
    );
    assert.equal(safeTerminalDocument("prefix\x00suffix"), "prefix suffix");
    assert.equal(safeTerminalDocument("\x01\x02\x03\x04\x05\x06abcd"), "abcd");
  });
});

describe("background display boundaries", () => {
  it("sanitizes async-status list fields without mutating the summary", () => {
    const run: AsyncRunSummary = {
      id: "run-display",
      asyncDir: "/tmp/display-run",
      state: "running",
      mode: "single",
      startedAt: 100,
      error: unsafe,
      steps: [
        {
          index: 0,
          agent: unsafe,
          status: "failed",
          error: unsafe,
          currentTool: unsafe,
          currentPath: `/tmp/${unsafe}`,
        },
      ],
    };
    const snapshot = structuredClone(run);

    const rendered = formatAsyncRunList([run]);

    assertTerminalSafe(rendered);
    assert.deepEqual(run, snapshot);
  });

  it("sanitizes run-status output for top-level and step diagnostics", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tlh-display-status-"));
    try {
      const asyncRoot = path.join(root, "runs");
      const asyncDir = path.join(asyncRoot, "run-status");
      fs.mkdirSync(asyncDir, { recursive: true });
      fs.writeFileSync(
        path.join(asyncDir, "status.json"),
        JSON.stringify({
          runId: "run-status",
          sessionId: OWNER_SESSION,
          state: "failed",
          mode: "single",
          startedAt: 100,
          lastUpdate: 200,
          error: unsafe,
          steps: [{ agent: "worker", status: "failed", error: unsafe }],
        }),
        "utf8",
      );

      const result = inspectSubagentStatus(
        { id: "run-status" },
        { state: ownerState, asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") },
      );

      const rendered = textContent(result);
      assertTerminalSafe(rendered);
      assert.match(rendered, /Error: visible red tail/);
      assert.match(rendered, /error: visible red tail/);
      assert.notEqual(rendered, BINARY_CONTENT_PLACEHOLDER);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("immediate awaited diagnostics", () => {
  it("preserves binary placeholders in multiline native summaries", () => {
    const binary = "\x01\x02A".repeat(30) + "\x00";
    const result = formatAwaitedNativeSubagentResult({
      runId: "awaited-binary-display",
      mode: "single",
      children: [
        {
          agent: "worker",
          status: "completed",
          summary: binary,
          index: 0,
        },
      ],
    });

    assert.ok(result.text.includes(BINARY_CONTENT_PLACEHOLDER));
    assert.doesNotMatch(result.text, /A A A/);
  });

  it("sanitizes the returned diagnostic text while retaining child payload objects", () => {
    const child = {
      agent: unsafe,
      status: "failed" as const,
      summary: unsafe,
      index: 0,
      artifactPath: `/tmp/${unsafe}.log`,
    };
    const result = formatAwaitedNativeSubagentResult({
      runId: "awaited-display",
      mode: "single",
      children: [child],
    });

    assertTerminalSafe(result.text);
    assert.equal(child.summary, unsafe);
    assert.equal(child.agent, unsafe);
  });
});
