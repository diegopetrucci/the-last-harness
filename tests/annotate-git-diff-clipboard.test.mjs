import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { __testing, readSystemClipboard, writeSystemClipboard } = await jiti.import(
  "../extensions/annotate-git-diff/clipboard.ts",
);

const { MAX_CLIPBOARD_BYTES } = __testing;

test("clipboard reader falls back across linux commands and preserves the bounded maxBuffer", () => {
  const calls = [];
  const text = readSystemClipboard({
    platform: "linux",
    runner(command, args, options) {
      calls.push({ command, args, options });
      if (command === "wl-paste") {
        return { status: 1, stderr: "missing wayland" };
      }
      if (command === "xclip") {
        return { status: 0, stdout: Buffer.from("copied text") };
      }
      return { status: 1, stderr: "unexpected" };
    },
  });

  assert.equal(text, "copied text");
  assert.deepEqual(
    calls.map(({ command }) => command),
    ["wl-paste", "xclip"],
  );
  assert.deepEqual(
    calls.map(({ options }) => options.maxBuffer),
    [MAX_CLIPBOARD_BYTES, MAX_CLIPBOARD_BYTES],
  );
});

test("clipboard writer falls back across linux commands and forwards input text", () => {
  const calls = [];
  writeSystemClipboard("review output", {
    platform: "linux",
    runner(command, args, options) {
      calls.push({ command, args, options });
      if (command === "wl-copy") {
        return { status: null, signal: "SIGTERM", stderr: "terminated" };
      }
      if (command === "xclip") {
        return { status: 0, stdout: "" };
      }
      return { status: 1, stderr: "unexpected" };
    },
  });

  assert.deepEqual(
    calls.map(({ command }) => command),
    ["wl-copy", "xclip"],
  );
  assert.deepEqual(
    calls.map(({ options }) => options.input),
    ["review output", "review output"],
  );
});

test("clipboard failures report every attempted command and honor injected platform labels", () => {
  assert.throws(
    () =>
      readSystemClipboard({
        platform: "aix",
        runner() {
          throw new Error("runner should not be used");
        },
      }),
    /system clipboard is unsupported on aix/i,
  );

  assert.throws(
    () =>
      writeSystemClipboard("review output", {
        platform: "linux",
        runner(command) {
          if (command === "wl-copy") {
            return { status: 1, stderr: "failed wayland" };
          }
          if (command === "xclip") {
            return { error: new Error("xclip missing") };
          }
          return { status: 1, stderr: "xsel failed" };
        },
      }),
    /No system clipboard command succeeded\. wl-copy --type text\/plain: wl-copy --type text\/plain exited with 1: failed wayland; xclip -selection clipboard -in: xclip missing; xsel --clipboard --input: xsel --clipboard --input exited with 1: xsel failed/,
  );
});

function openBridge(clipboard) {
  const html = readFileSync(
    new URL("../extensions/annotate-git-diff/web/index.html", import.meta.url),
    "utf8",
  );
  const script = html
    .split("<script>")
    .find((part) => part.includes("__reviewReceiveClipboardData"))
    .split("</script>")[0];
  const sent = [];
  const timers = new Set();
  const events = {};
  class Field extends EventTarget {
    value = "a note";
    selectionStart = 2;
    selectionEnd = 6;
    inputs = 0;
    constructor() {
      super();
      this.addEventListener("input", () => this.inputs++);
    }
  }
  const field = new Field();
  const document = {
    activeElement: field,
    addEventListener: (name, fn) => {
      events[name] = fn;
    },
  };
  const window = { glimpse: clipboard ? undefined : { send: (message) => sent.push(message) } };
  vm.runInNewContext(script, {
    document,
    window,
    navigator: { clipboard },
    Event,
    HTMLInputElement: Field,
    HTMLTextAreaElement: Field,
    setTimeout(fn) {
      timers.add(fn);
      return fn;
    },
    clearTimeout: (fn) => timers.delete(fn),
  });
  return {
    field,
    document,
    timers,
    press(key) {
      let prevented = false;
      events.keydown({
        key,
        metaKey: true,
        preventDefault() {
          prevented = true;
        },
      });
      assert.ok(prevented);
      return sent.at(-1);
    },
    reply(request, result) {
      window.__reviewReceiveClipboardData({
        type: "clipboard-data",
        requestId: request.requestId,
        ...result,
      });
    },
  };
}

test("Cut requires a matching successful clipboard write and applies it once", async () => {
  const ui = openBridge();
  const request = ui.press("x");
  assert.equal(request.text, "note");
  assert.ok(request.requestId);
  assert.equal(ui.field.value, "a note");
  ui.reply({ requestId: "stale" }, { written: true });
  await Promise.resolve();
  assert.equal(ui.field.value, "a note");
  ui.reply(request, { written: true });
  ui.reply(request, { written: true });
  await Promise.resolve();
  assert.equal(ui.field.value, "a ");
  assert.equal(ui.field.inputs, 1);
  assert.equal(ui.timers.size, 0);
});

for (const key of ["x", "v"]) {
  test(`${key === "x" ? "Cut" : "Paste"} ignores failed, expired, superseded or stale operations`, async () => {
    for (const change of [
      "failure",
      "timeout",
      "new request",
      "focus",
      "text",
      "selection",
      "blur",
    ]) {
      const ui = openBridge();
      const request = ui.press(key);
      const other = new ui.field.constructor();
      if (change === "failure") ui.reply(request, { written: false, text: "" });
      if (change === "timeout") for (const fn of ui.timers) fn();
      if (change === "new request") ui.press("v");
      if (change === "focus") ui.document.activeElement = other;
      if (change === "text") ui.field.value = "b note";
      if (change === "selection") ui.field.selectionStart = 0;
      if (change === "blur") ui.field.dispatchEvent(new Event("blur"));
      ui.reply(request, key === "x" ? { written: true } : { text: "replacement" });
      await Promise.resolve();
      assert.equal(ui.field.value, change === "text" ? "b note" : "a note", change);
      assert.equal(other.value, "a note", change);
      assert.equal(ui.field.inputs, 0, change);
    }
  });
}

test("Copy preserves the selection and Paste replaces only that selection", async () => {
  const ui = openBridge();
  const copy = ui.press("c");
  assert.equal(copy.text, "note");
  ui.reply(copy, { written: true });
  await Promise.resolve();
  assert.equal(ui.field.value, "a note");
  ui.reply(ui.press("v"), { text: "replacement" });
  await Promise.resolve();
  assert.equal(ui.field.value, "a replacement");
  assert.equal(ui.field.inputs, 1);
  assert.equal(ui.timers.size, 0);
});

test("browser clipboard fallback keeps a failed cut and waits for successful writes", async () => {
  const ui = openBridge({
    writeText: async () => {
      throw new Error("denied");
    },
  });
  ui.press("x");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ui.field.value, "a note");
  const success = openBridge({ writeText: async () => {} });
  success.press("x");
  assert.equal(success.field.value, "a note");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(success.field.value, "a ");
});
