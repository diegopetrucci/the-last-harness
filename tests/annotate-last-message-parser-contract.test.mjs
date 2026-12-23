import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { findLastAssistantMessage } = await jiti.import(
  "../extensions/the-last-harness/annotate-last-message/session.ts",
);

const rendererSource = readFileSync(
  new URL(
    "../extensions/the-last-harness/annotate-last-message/web/md-renderer.js",
    import.meta.url,
  ),
  "utf8",
);

function loadRenderer() {
  const context = vm.createContext({});
  vm.runInContext(rendererSource, context, { filename: "md-renderer.js" });
  return context.__tlhMdRenderer;
}

const { applyFenceState, classifyLine } = loadRenderer();

function messageEntry(text) {
  return {
    type: "message",
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text }],
    },
  };
}

function sessionSections(text) {
  const result = findLastAssistantMessage([messageEntry(text)]);
  assert.equal(result.ok, true);
  return result.data.sections.map((section) => ({
    startLine: section.startLine,
    endLine: section.endLine,
    text: section.text,
  }));
}

function rendererSections(text) {
  const lines = text.split("\n");
  const fenceState = applyFenceState(lines);
  const sections = [];
  let startIndex = null;

  const flushSection = (endIndex) => {
    if (startIndex == null) return;
    const sectionLines = lines.slice(startIndex, endIndex + 1);
    const onlyBreaks = sectionLines.every((line, offset) => {
      if (line.trim().length === 0) return true;
      const lineType = fenceState[startIndex + offset].lineType;
      return lineType === "plain" && classifyLine(line).type === "hr";
    });
    if (!onlyBreaks) {
      sections.push({
        startLine: startIndex + 1,
        endLine: endIndex + 1,
        text: sectionLines.join("\n"),
      });
    }
    startIndex = null;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineType = fenceState[index].lineType;
    const inFence = lineType === "fence-open" || lineType === "fence-body";
    if (inFence && line.trim().length === 0) {
      if (startIndex == null) startIndex = index;
      continue;
    }
    if (line.trim().length === 0) {
      flushSection(index - 1);
      continue;
    }
    if (startIndex == null) startIndex = index;
  }

  flushSection(lines.length - 1);
  return sections;
}

const CONTRACT_MESSAGES = [
  "a\n\n---\n\nb\n\n * * *\n_ _ _\n\nc",
  "Title\n---\n\nb",
  "a\n\n```\n---\n\n***\n```\n\nb",
  "    ---\n\n# Heading\n\nb",
  "a\n\n\t---\n\nb",
  "a\n\n```js\nx\n\ny\n```\n\nb",
  "a\n~~~\nx\n\ny\n~~~\n\nb",
  "a\n\n```\nx\n\ny\n\nz",
  "a\n    ```\n\nb",
  "````\nx\n\n```\n\n~~~~\n\n```` text\n\ny",
  "```\nx\n\n`````\n\nb",
  "   ---\n\n  ***\n\n_ _ _",
];

test("annotate session sections follow the markdown renderer fence and thematic-break rules", () => {
  for (const text of CONTRACT_MESSAGES) {
    assert.deepEqual(
      sessionSections(text),
      rendererSections(text),
      `section contract drifted for ${JSON.stringify(text)}`,
    );
  }
});
