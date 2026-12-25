import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Buffer } from "node:buffer";
import { setImmediate as nextTask } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  appendBoundedChildMessage,
  boundChildError,
  boundChildStderrError,
  claimChildTerminalReason,
  createBoundedBytePrefix,
  createBoundedByteTail,
  createBoundedLineReader,
  formatBoundedRawStdout,
  formatBoundedStderr,
  formatProtocolOutputLimit,
  formatStderrLineOverflow,
  formatStderrTailOverflow,
  isChildLivenessEnvelope,
  isChildProtocolEvent,
  MAX_CHILD_ERROR_BYTES,
  MAX_CHILD_PENDING_LINE_BYTES,
  parseChildProtocolInput,
} from "../../src/runs/shared/child-protocol.ts";
import type { Message } from "@earendil-works/pi-ai";
import type { CompactionReason, ProtocolOutputLimit } from "../../src/shared/types.ts";

function parseKnownEvent(line: string) {
  const parsed = parseChildProtocolInput(line);
  return parsed.kind === "event" ? parsed.event : undefined;
}

describe("child protocol validation", () => {
  it("accepts consumed event shapes and preserves unknown fields", () => {
    const parsed = parseChildProtocolInput(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          api: "pi-messages",
          provider: "mock",
          model: "mock/test-model",
          stopReason: "stop",
          usage: {
            input: 1,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 3,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
          },
          timestamp: 1,
        },
        futureField: { retained: true },
      }),
    );
    assert.equal(parsed.kind, "event");
    assert.ok(parsed.kind === "event");
    const event = parsed.event;

    assert.ok(event);
    assert.equal(event.type, "message_end");
    assert.ok(Array.isArray(event.message.content));
    assert.equal(event.message.content[0]?.type, "text");
    assert.deepEqual(event.futureField, { retained: true });
    assert.equal(
      isChildProtocolEvent({ type: "tool_execution_start", toolName: "read", args: {} }),
      true,
    );
  });

  it("keeps system-role message_end envelopes diagnostic and unknown", () => {
    const systemMessageEnd = {
      type: "message_end",
      message: {
        role: "system",
        content: [{ type: "text", text: "system diagnostic" }],
        timestamp: 1,
      },
    };

    assert.equal(isChildProtocolEvent(systemMessageEnd), false);
    const parsed = parseChildProtocolInput(JSON.stringify(systemMessageEnd));
    assert.equal(parsed.kind, "unknown");
    assert.ok(parsed.kind === "unknown");
    assert.deepEqual(parsed.value, systemMessageEnd);
  });

  it("accepts pinned compaction lifecycle events and retains unconsumed fields", () => {
    const reasons = [
      "manual",
      "threshold",
      "overflow",
    ] as const satisfies readonly CompactionReason[];

    for (const reason of reasons) {
      const start = parseKnownEvent(
        JSON.stringify({ type: "compaction_start", reason, futureField: { retained: true } }),
      );
      assert.ok(start);
      assert.equal(start.type, "compaction_start");
      assert.equal(start.reason, reason);
      assert.deepEqual(start.futureField, { retained: true });

      const end = parseKnownEvent(
        JSON.stringify({
          type: "compaction_end",
          reason,
          aborted: reason === "overflow",
          willRetry: reason === "threshold",
          errorMessage: reason === "overflow" ? "compaction failed" : undefined,
          result: { retained: true },
        }),
      );
      assert.ok(end);
      assert.equal(end.type, "compaction_end");
      assert.equal(end.reason, reason);
      assert.deepEqual(end.result, { retained: true });
    }
  });

  it("rejects malformed compaction lifecycle envelopes without inventing aliases", () => {
    const malformed = [
      { type: "compaction_start", reason: "auto_compaction" },
      { type: "compaction_start", extra: "missing reason" },
      { type: "compaction_end", reason: "manual" as const, aborted: "false", willRetry: false },
      { type: "compaction_end", reason: "manual" as const, aborted: false, willRetry: 0 },
      {
        type: "compaction_end",
        reason: "manual" as const,
        aborted: false,
        willRetry: false,
        errorMessage: 42,
      },
    ];

    for (const value of malformed) assert.equal(parseKnownEvent(JSON.stringify(value)), undefined);
  });

  it("rejects malformed and unknown protocol objects without throwing", () => {
    const malformed = [
      "not json",
      "null",
      "[]",
      JSON.stringify({ type: "unknown_event" }),
      JSON.stringify({ type: "tool_execution_start", toolName: 42 }),
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: "not-array" } }),
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: 42 }] },
      }),
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [], usage: { input: "not-a-number" } },
      }),
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "missing timestamp" }],
          api: "pi-messages",
          provider: "mock",
          model: "mock/test-model",
          stopReason: "stop",
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      }),
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "missing assistant usage" }],
          api: "pi-messages",
          provider: "mock",
          model: "mock/test-model",
          stopReason: "stop",
          timestamp: 1,
        },
      }),
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", name: "edit", arguments: {} }],
          api: "pi-messages",
          provider: "mock",
          model: "mock/test-model",
          stopReason: "toolUse",
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          timestamp: 1,
        },
      }),
      JSON.stringify({
        type: "tool_result_end",
        message: {
          role: "toolResult",
          toolName: "edit",
          content: [{ type: "text", text: "missing required fields" }],
          timestamp: 1,
        },
      }),
    ];

    for (const line of malformed)
      assert.notEqual(parseChildProtocolInput(line).kind, "event", line);
  });
});

describe("child liveness envelopes", () => {
  it("classifies streaming envelopes as liveness only, not protocol events", () => {
    const streaming = { type: "message_update", message: { role: "assistant" }, delta: "x" };
    assert.equal(isChildLivenessEnvelope(streaming), true);
    assert.equal(parseChildProtocolInput(JSON.stringify(streaming)).kind, "unknown");
    assert.equal(parseKnownEvent(JSON.stringify(streaming)), undefined);
  });

  it("does not classify other envelopes, non-objects, or raw stdout as liveness", () => {
    const rejected = [
      null,
      undefined,
      42,
      "message_update",
      [],
      ["message_update"],
      {},
      { type: 42 },
      { type: "message_end" },
      { type: "tool_execution_start", toolName: "read" },
      { type: "turn_end" },
    ];
    for (const value of rejected)
      assert.equal(isChildLivenessEnvelope(value), false, JSON.stringify(value) ?? "undefined");
  });
});

describe("createBoundedLineReader", () => {
  it("splits complete and unterminated UTF-8 lines", () => {
    const lines: string[] = [];
    const reader = createBoundedLineReader({
      onLine: (line) => lines.push(line),
      onLimit: () => {},
    });
    const utf8 = Buffer.from("first\nsecond 😀", "utf8");
    reader.push(utf8.subarray(0, utf8.length - 2));
    reader.push(utf8.subarray(utf8.length - 2));
    reader.end();
    assert.deepEqual(lines, ["first", "second 😀"]);
  });

  it("reports one bounded protocol overflow and stops consuming lines", () => {
    const limits: ProtocolOutputLimit[] = [];
    const lines: string[] = [];
    const reader = createBoundedLineReader({
      maxPendingLineBytes: 5,
      onLine: (line) => lines.push(line),
      onLimit: (limit) => limits.push(limit),
    });
    reader.push(Buffer.from("ok\n123456\nafter\n", "utf8"));
    reader.end();

    assert.deepEqual(lines, ["ok"]);
    assert.equal(limits.length, 1);
    assert.equal(limits[0]?.code, "protocol_output_limit");
    assert.equal(limits[0]?.stream, "stdout");
    assert.equal(reader.exceeded(), true);
    const diagnostic = formatProtocolOutputLimit(limits[0]!);
    assert.match(diagnostic, /protocol_output_limit/);
    assert.match(diagnostic, /not retained in full/);
    assert.match(diagnostic, /bounded prefix and tail.*protocol_output_limit record/);
    assert.match(diagnostic, /subsequent input on that stream is dropped/);
    assert.doesNotMatch(diagnostic, /offending line was discarded/);
    assert.match(diagnostic, /artifacts\.mode.*debug/);
  });

  it("keeps protocol diagnostics bounded", () => {
    const limits: ProtocolOutputLimit[] = [];
    const reader = createBoundedLineReader({
      maxPendingLineBytes: 10,
      onLine: () => {},
      onLimit: (limit) => limits.push(limit),
    });
    reader.push(Buffer.from("a".repeat(100_000), "utf8"));
    const limit = limits[0]!;
    assert.ok(limit.diagnosticPrefix.length <= 4096);
    assert.ok(limit.diagnosticTail.length <= 4096);
  });
});

describe("createBoundedLineReader on oversized turn_end and agent_end lines", () => {
  const limitBytes = 64;
  const repeatedTypes = ["turn_end", "agent_end"];

  function eventLine(type: string, bytes: number): string {
    const start = `{"type":"${type}","messages":["`;
    const end = `"]}`;
    return `${start}${"x".repeat(bytes - start.length - end.length)}${end}`;
  }

  function read(chunks: Array<Buffer | string>, stream: "stdout" | "stderr" = "stdout") {
    const lines: string[] = [];
    const limits: ProtocolOutputLimit[] = [];
    const reader = createBoundedLineReader({
      stream,
      maxPendingLineBytes: limitBytes,
      onLine: (line) => lines.push(line),
      onLimit: (limit) => limits.push(limit),
    });
    for (const chunk of chunks) reader.push(chunk);
    reader.end();
    return { lines, limits };
  }

  function assertFails(line: string, stream: "stdout" | "stderr" = "stdout"): void {
    const { lines, limits } = read([`before\n${line}\nafter\n`], stream);
    assert.deepEqual(lines, ["before"], line);
    assert.equal(limits.length, 1, line);
    assert.equal(limits[0]?.stream, stream);
    assert.equal(limits[0]?.observedBytes, Buffer.byteLength(line));
    assert.equal(limits[0]?.diagnosticPrefix, line);
  }

  it("drops the line and keeps its neighbours when all three share a chunk", () => {
    for (const type of repeatedTypes) {
      const output = `before\n${eventLine(type, limitBytes + 1)}\nafter\n`;
      assert.deepEqual(read([output]), { lines: ["before", "after"], limits: [] }, type);
    }
  });

  it("drops the line when its type prefix is split across chunks", () => {
    for (const type of repeatedTypes) {
      const line = eventLine(type, limitBytes + 1);
      for (let split = 1; split <= `{"type":"${type}"`.length; split++) {
        const chunks = [line.slice(0, split), line.slice(split), "\nafter\n"];
        assert.deepEqual(read(chunks), { lines: ["after"], limits: [] }, `${type} at ${split}`);
      }
      const bytes = [...Buffer.from(`${line}\nafter\n`)].map((byte) => Buffer.from([byte]));
      assert.deepEqual(read(bytes), { lines: ["after"], limits: [] }, `${type} byte by byte`);
    }
  });

  it("drops the line when its newline arrives in the chunk that crosses the limit", () => {
    const line = eventLine("turn_end", limitBytes + 1);
    const chunks = [line.slice(0, limitBytes), `${line.slice(limitBytes)}\nafter\n`];
    assert.deepEqual(read(chunks), { lines: ["after"], limits: [] });
  });

  it("delivers a line exactly at the limit and drops one that is a byte over", () => {
    for (const type of repeatedTypes) {
      const atLimit = eventLine(type, limitBytes);
      const over = eventLine(type, limitBytes + 1);
      assert.deepEqual(read([`${atLimit}\n`]), { lines: [atLimit], limits: [] }, type);
      assert.deepEqual(read([`${over}\n`]), { lines: [], limits: [] }, type);
    }
  });

  it("drops two oversized lines in a row", () => {
    const turnEnd = eventLine("turn_end", limitBytes * 3);
    const agentEnd = eventLine("agent_end", limitBytes * 5);
    for (const chunks of [
      [`${turnEnd}\n${agentEnd}\nafter\n`],
      [turnEnd, "\n", agentEnd, "\n", "after\n"],
    ]) {
      assert.deepEqual(read(chunks), { lines: ["after"], limits: [] });
    }
  });

  it("resumes at a chunk boundary, skipping empty lines and flushing a partial UTF-8 tail", () => {
    const dropped = eventLine("turn_end", limitBytes + 1);
    const tail = Buffer.from("\n\na\n\nb\nlast 😀");
    assert.deepEqual(read([dropped, tail.subarray(0, -2)]), {
      lines: ["a", "b", "last �"],
      limits: [],
    });
  });

  it("decodes a character split across chunks after a dropped line", () => {
    const output = Buffer.from(`${eventLine("turn_end", limitBytes + 1)}\nsnow 😀\n`);
    for (let split = output.length - 5; split < output.length; split++) {
      const chunks = [output.subarray(0, split), output.subarray(split)];
      assert.deepEqual(read(chunks), { lines: ["snow 😀"], limits: [] }, `split at ${split}`);
    }
  });

  it("drops an unfinished line without reporting a limit when the stream ends", () => {
    const unfinished = eventLine("agent_end", limitBytes * 3).slice(0, -3);
    assert.deepEqual(read(["before\n", unfinished]), { lines: ["before"], limits: [] });
  });

  it("still fails every other oversized line", () => {
    for (const type of ["message_end", "tool_execution_end", "tlh_unknown", "turn_end_extra"]) {
      assertFails(eventLine(type, limitBytes + 1));
    }
    const padding = "x".repeat(limitBytes);
    assertFails(`{"messages":["${padding}"],"type":"turn_end"}`);
    assertFails(`{"type":"message_end","message":{"type":"turn_end","text":"${padding}"}}`);
    assertFails(`{"type":"turn_end${padding}"}`);
    assertFails(padding + padding);
  });

  it("still fails an oversized message that follows a dropped line", () => {
    const dropped = eventLine("turn_end", limitBytes + 1);
    const message = eventLine("message_end", limitBytes + 1);
    const { lines, limits } = read([`${dropped}\n${message}\nafter\n`]);
    assert.deepEqual(lines, []);
    assert.equal(limits.length, 1);
    assert.equal(limits[0]?.diagnosticPrefix, message);
  });

  it("still fails an oversized stderr line", () => {
    for (const type of repeatedTypes) assertFails(eventLine(type, limitBytes + 1), "stderr");
  });

  it("holds no part of a 100 MB line once it is over the limit", async () => {
    setFlagsFromString("--expose-gc");
    const collectGarbage = runInNewContext("gc") as () => void;
    const mebibyte = 1024 * 1024;
    const lines: string[] = [];
    const limits: ProtocolOutputLimit[] = [];
    const reader = createBoundedLineReader({
      onLine: (line) => lines.push(line),
      onLimit: (limit) => limits.push(limit),
    });
    const sent: WeakRef<ArrayBufferLike>[] = [];
    const heldBytes = async (): Promise<number> => {
      // A WeakRef keeps its target alive until the task that created or read it ends.
      await nextTask();
      collectGarbage();
      return sent.reduce((total, chunk) => total + (chunk.deref()?.byteLength ?? 0), 0);
    };

    reader.push('{"type":"agent_end","messages":["');
    for (let count = 1; count <= 100; count++) {
      const chunk = Buffer.alloc(mebibyte, "x");
      sent.push(new WeakRef(chunk.buffer));
      reader.push(chunk);
      if (count % 10 !== 0 || count * mebibyte < MAX_CHILD_PENDING_LINE_BYTES) continue;
      const held = await heldBytes();
      assert.ok(held <= mebibyte, `${held} bytes held after ${count} MiB`);
    }
    reader.push("\nafter\n");
    reader.end();

    assert.deepEqual(lines, ["after"]);
    assert.deepEqual(limits, []);
  });
});

describe("bounded child diagnostics", () => {
  it("does not mark an exact-size byte-tail chunk as truncated", () => {
    const tail = createBoundedByteTail(8);
    tail.push(Buffer.from("12345678", "utf8"));
    assert.equal(tail.text(), "12345678");
    assert.equal(tail.totalByteLength(), 8);
    assert.equal(tail.wasTruncated(), false);
    tail.push(Buffer.from("9", "utf8"));
    assert.equal(tail.wasTruncated(), true);
  });

  it("retains the final stderr bytes and reports truncation", () => {
    const tail = createBoundedByteTail(8);
    tail.push(Buffer.from("begin ", "utf8"));
    tail.push(Buffer.from("😀 end", "utf8"));
    assert.equal(tail.wasTruncated(), true);
    assert.equal(tail.byteLength() <= 8, true);
    assert.match(formatBoundedStderr(tail), /stderr truncated/);
    const diagnostic = formatStderrTailOverflow(tail);
    assert.match(diagnostic, /async output-N\.log.*raw stderr/);
    assert.match(
      diagnostic,
      /artifacts\.mode.*debug.*diagnostic child transcript.*surrounding child protocol/,
    );
    assert.doesNotMatch(diagnostic, /Exact raw stderr requires/);

    const lineLimits: ProtocolOutputLimit[] = [];
    const lineReader = createBoundedLineReader({
      stream: "stderr",
      maxPendingLineBytes: 4,
      onLine: () => {},
      onLimit: (limit) => lineLimits.push(limit),
    });
    lineReader.push(Buffer.from("12345", "utf8"));
    const lineDiagnostic = formatStderrLineOverflow(lineLimits[0]!);
    assert.match(lineDiagnostic, /events\.jsonl/);
    assert.match(lineDiagnostic, /async output-N\.log.*raw stderr/);
    assert.match(
      lineDiagnostic,
      /artifacts\.mode.*debug.*diagnostic child transcript.*surrounding child protocol/,
    );
    assert.doesNotMatch(lineDiagnostic, /exact raw stderr is required/);
    assert.match(tail.text(), /end/);
  });

  it("bounds surfaced errors without sanitizing their content", () => {
    const raw = `prefix\u001b[31m ${"x".repeat(20_000)} tail`;
    const error = boundChildError(raw);
    assert.ok(error);
    assert.ok(Buffer.byteLength(error, "utf8") <= MAX_CHILD_ERROR_BYTES);
    assert.match(error, /^prefix/);
    assert.match(error, /child error truncated/);
    assert.ok(error.includes("\u001b[31m"));

    const stderrError = boundChildStderrError(`begin ${"x".repeat(20_000)} 😀 stderr-tail`, true);
    assert.ok(Buffer.byteLength(stderrError, "utf8") <= MAX_CHILD_ERROR_BYTES);
    assert.match(stderrError, /stderr-tail/);
    assert.match(stderrError, /stderr truncated/);
    assert.equal(stderrError.includes("�"), false);
    const ordinaryStderrError = boundChildStderrError(
      `begin ${"x".repeat(20_000)} ordinary-tail`,
      false,
    );
    assert.match(ordinaryStderrError, /stderr error truncated/);
    assert.doesNotMatch(ordinaryStderrError, /earlier diagnostic bytes were dropped/);
    assert.ok(Buffer.byteLength(boundChildError("large", 4) ?? "", "utf8") <= 4);
    assert.ok(Buffer.byteLength(boundChildStderrError("large", false, 4), "utf8") <= 4);
  });

  it("keeps the longest complete stderr suffix that fits after the marker", () => {
    const marker = " … [stderr error truncated; showing the bounded tail]\n";
    const text = `${"警告".repeat(100)}😀界é`;
    for (const [bytes, expected] of [
      [1, ""],
      [2, "é"],
      [4, "é"],
      [5, "界é"],
      [8, "界é"],
      [9, "😀界é"],
    ] as const) {
      const limit = Buffer.byteLength(marker) + bytes;
      assert.equal(boundChildStderrError(text, false, limit), marker + expected);
    }
  });

  it("skips leading low surrogates without rewriting malformed stderr inside the tail", () => {
    const marker = " … [stderr truncated; earlier diagnostic bytes were dropped]\n";
    const suffix = "a\udc00b\ud800";
    const tail = `\udc00\udfff${suffix}`;
    const limit = Buffer.byteLength(marker + tail);
    assert.equal(boundChildStderrError("x".repeat(100) + tail, true, limit), marker + suffix);
  });

  it("formats raw stdout overflow as a bounded prefix with a visible marker", () => {
    const prefix = createBoundedBytePrefix(8);
    prefix.push("startup ");
    prefix.push("failure details");
    assert.equal(prefix.text(), "startup ");
    assert.equal(prefix.wasTruncated(), true);
    assert.equal(
      formatBoundedRawStdout(prefix),
      "startup \n[stdout truncated: showing the bounded prefix; later child output was dropped]",
    );
  });

  it("retains a complete UTF-8 code point ending exactly at the raw stdout cap", () => {
    const prefix = createBoundedBytePrefix(6);
    const input = "xx😀 later";
    prefix.push(input);

    assert.equal(prefix.text(), "xx😀");
    assert.equal(prefix.byteLength(), 6);
    assert.equal(prefix.totalByteLength(), Buffer.byteLength(input, "utf8"));
    assert.equal(prefix.wasTruncated(), true);
    assert.equal(prefix.text().includes("�"), false);
  });

  it("omits a UTF-8 code point split by the raw stdout cap without replacement", () => {
    const prefix = createBoundedBytePrefix(6);
    const input = "xxx😀 later";
    prefix.push(input);
    prefix.push("tail");

    assert.equal(prefix.text(), "xxx");
    assert.equal(prefix.byteLength(), 3);
    assert.equal(
      prefix.totalByteLength(),
      Buffer.byteLength(input, "utf8") + Buffer.byteLength("tail", "utf8"),
    );
    assert.equal(prefix.wasTruncated(), true);
    assert.equal(prefix.text().includes("�"), false);
  });

  it("keeps split UTF-8 bytes out of raw stdout text when chunks meet the cap", () => {
    const prefix = createBoundedBytePrefix(6);
    const input = Buffer.from("xxx😀tail", "utf8");

    prefix.push(input.subarray(0, 6));
    assert.equal(prefix.text(), "xxx");
    assert.equal(prefix.byteLength(), 3);
    assert.equal(prefix.totalByteLength(), 6);
    assert.equal(prefix.wasTruncated(), false);

    prefix.push(input.subarray(6));
    assert.equal(prefix.text(), "xxx");
    assert.equal(prefix.totalByteLength(), input.length);
    assert.equal(prefix.wasTruncated(), true);
    assert.equal(prefix.text().includes("�"), false);
  });

  it("keeps the bounded message ledger synchronized through evictions", () => {
    const messages: Message[] = [];
    const ledger = { bytes: 0, sizes: [] };
    const message = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });
    appendBoundedChildMessage(messages, message("one"), 6, ledger, 10);
    appendBoundedChildMessage(messages, message("two"), 6, ledger, 10);
    assert.deepEqual(
      messages.map((item) => item.content),
      ["two"],
    );
    assert.deepEqual(ledger.sizes, [6]);
    assert.equal(ledger.bytes, 6);
    appendBoundedChildMessage(messages, message("three"), 4, ledger, 10);
    assert.deepEqual(
      messages.map((item) => item.content),
      ["two", "three"],
    );
    assert.deepEqual(ledger.sizes, [6, 4]);
    assert.equal(ledger.bytes, 10);
  });

  it("keeps protocol diagnostics on UTF-8 boundaries", () => {
    const limits: ProtocolOutputLimit[] = [];
    const reader = createBoundedLineReader({
      maxPendingLineBytes: 8,
      onLine: () => {},
      onLimit: (limit) => limits.push(limit),
    });
    reader.push(Buffer.from(`${"x".repeat(4095)}😀${"y".repeat(16)}`, "utf8"));
    const limit = limits[0]!;
    assert.equal(limit.diagnosticPrefix.includes("�"), false);
    assert.equal(limit.diagnosticTail.includes("�"), false);
    assert.ok(Buffer.byteLength(limit.diagnosticPrefix, "utf8") <= 4096);
    assert.ok(Buffer.byteLength(limit.diagnosticTail, "utf8") <= 4096);
  });

  it("retains a complete UTF-8 code point ending exactly at the diagnostic cutoff", () => {
    const limits: ProtocolOutputLimit[] = [];
    const reader = createBoundedLineReader({
      maxPendingLineBytes: 8,
      onLine: () => {},
      onLimit: (limit) => limits.push(limit),
    });
    const completePrefix = `${"x".repeat(4092)}😀`;
    reader.push(Buffer.from(`${completePrefix}overflow`, "utf8"));
    const limit = limits[0]!;
    assert.equal(limit.diagnosticPrefix, completePrefix);
    assert.equal(Buffer.byteLength(limit.diagnosticPrefix, "utf8"), 4096);
    assert.equal(limit.diagnosticPrefix.includes("�"), false);
  });

  it("drops a UTF-8 code point split by the diagnostic cutoff without replacement", () => {
    const limits: ProtocolOutputLimit[] = [];
    const reader = createBoundedLineReader({
      maxPendingLineBytes: 8,
      onLine: () => {},
      onLimit: (limit) => limits.push(limit),
    });
    const completePrefix = "x".repeat(4093);
    reader.push(Buffer.from(`${completePrefix}😀overflow`, "utf8"));
    const limit = limits[0]!;
    assert.equal(limit.diagnosticPrefix, completePrefix);
    assert.equal(Buffer.byteLength(limit.diagnosticPrefix, "utf8"), 4093);
    assert.equal(limit.diagnosticPrefix.includes("�"), false);
  });

  it("keeps the first terminal reason authoritative", () => {
    const timeout = {};
    assert.equal(claimChildTerminalReason(timeout, "timed_out"), true);
    assert.equal(claimChildTerminalReason(timeout, "output_limit"), false);
    const pause = {};
    assert.equal(claimChildTerminalReason(pause, "paused"), true);
    assert.equal(claimChildTerminalReason(pause, "output_limit"), false);
    const overflow = {};
    assert.equal(claimChildTerminalReason(overflow, "output_limit"), true);
    assert.equal(claimChildTerminalReason(overflow, "interrupted"), false);
  });
});
