import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFrontmatter as primary } from "../extensions/the-last-harness/prompts.js";
import { parseFrontmatter as child } from "../extensions/subagents/src/agents/frontmatter.js";

test("primary and child prompts agree on common scalar headers", () => {
  for (const newline of ["\n", "\r\n"]) {
    const values = { name: "reviewer", model: "openrouter/org/model:high", thinking: "medium" };
    const source = [
      "---",
      ...Object.entries(values).map(([k, v]) => `${k}: ${v}`),
      "---",
      "Review the change.",
    ].join(newline);
    for (const parse of [primary, child]) {
      const { frontmatter, body } = parse(source);
      for (const [key, value] of Object.entries(values)) assert.equal(frontmatter[key], value);
      assert.equal(body.trim(), "Review the change.");
    }
  }
});
