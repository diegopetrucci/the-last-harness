import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { evaluateTracePolicy } from "./evals/trace-policy/trace-policy-checker.mjs";

const primaryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "agents", "primary");

function readPrimary(name) {
  return readFileSync(join(primaryRoot, `${name}.md`), "utf8");
}

function normalizeWhitespace(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function fragmentsBetween(name, start, end) {
  const text = normalizeWhitespace(readPrimary(name));
  const fragments = [];
  for (let from = text.indexOf(start); from !== -1; from = text.indexOf(start, from + 1)) {
    const to = text.indexOf(end, from);
    assert.notEqual(to, -1, `${name}: fragment starting "${start}" has no end`);
    fragments.push(text.slice(from, to + end.length));
  }
  return fragments;
}

test("CI-watch paragraph is identical across architect and rush prompts", () => {
  const start = "After opening a PR, monitor CI/status checks";
  const end = "unless the user explicitly asks.";
  const copies = [
    ...fragmentsBetween("architect", start, end),
    ...fragmentsBetween("rush", start, end),
  ];
  assert.ok(copies.length >= 3, "expected CI-watch paragraph copies in architect and rush");
  for (const copy of copies) assert.equal(copy, copies[0]);
});

test("product.md writable-output list matches the trace-policy product write boundary", () => {
  const prompt = readPrimary("product");
  const section = prompt.slice(prompt.indexOf("Writable outputs are limited to:"));
  const listed = section.slice(0, section.indexOf("- Use `write`"));
  const promptAllows = {
    "docs/x.md": /`docs\/PRODUCT_STRATEGY\.md`.*under `docs\/`/,
    "AGENTS.md": /`AGENTS\.md`/,
    "KNOWLEDGEBASE.md": /`KNOWLEDGEBASE\.md`/,
    ".tickets/x.md": /`tk` tickets/,
  };
  const violationFor = (path) =>
    evaluateTracePolicy({
      agent: "product",
      steps: [
        { type: "user", approved: true },
        { type: "tool", tool: "write", path },
      ],
    }).violations.some((v) => v.code === "product.write_boundary");

  for (const [path, pattern] of Object.entries(promptAllows)) {
    assert.match(listed, pattern, `product.md should list ${path}`);
    assert.equal(violationFor(path), false, `trace policy should allow ${path}`);
  }
  assert.equal(violationFor("src/index.ts"), true);
  assert.equal(violationFor("README.md"), true);
});
