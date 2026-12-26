import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { QuietGlimpseWindowImpl } = await jiti.import("../extensions/shared/quiet-glimpse.ts");

function fakeHost() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
}

test("quiet glimpse tolerates late host failures after the first error listener detaches", () => {
  const proc = fakeHost();
  const window = new QuietGlimpseWindowImpl(proc, "");
  const events = [];
  window.once("error", (error) => {
    events.push(error.message);
    window.close();
  });
  window.once("closed", () => events.push("closed"));

  proc.stdout.end("malformed one\nmalformed two\n");
  proc.emit("error", new Error("late process error"));
  proc.emit("exit", 1, null);

  assert.deepEqual(events, ["Malformed glimpse protocol line: malformed one", "closed"]);
  assert.equal(window.listenerCount("error"), 0);
});

test("quiet glimpse reports process and exit failures to attached listeners", () => {
  const proc = fakeHost();
  const window = new QuietGlimpseWindowImpl(proc, "");
  const errors = [];
  window.on("error", (error) => errors.push(error.message));

  proc.emit("error", new Error("process error"));
  proc.stderr.end("host failed\n");
  proc.emit("exit", 1, null);

  assert.deepEqual(errors, ["process error", "host failed"]);
});

test("quiet glimpse silently ignores non-object JSON and preserves valid message data", async () => {
  const expectedMessageData = {
    kind: "future-message",
    nested: { values: ["preserve", 7] },
  };
  const protocolLines = [
    "null",
    "[1,2]",
    JSON.stringify("primitive"),
    "42",
    JSON.stringify({ type: "future_event", extraField: { nested: true } }),
    JSON.stringify({
      type: "message",
      data: expectedMessageData,
      extraField: { nested: "preserve" },
    }),
  ];
  const childScript = `setTimeout(() => process.stdout.write(${JSON.stringify(`${protocolLines.join("\n")}\n`)}), 10)`;
  const proc = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const window = new QuietGlimpseWindowImpl(proc, "<p>initial</p>");
  const messages = [];
  const errors = [];
  window.on("message", (data) => messages.push(data));
  window.on("error", (error) => errors.push(error));

  await new Promise((resolve) => window.on("closed", resolve));

  assert.deepEqual(messages, [expectedMessageData]);
  assert.deepEqual(errors, []);
});
