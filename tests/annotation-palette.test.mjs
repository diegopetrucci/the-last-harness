import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { getThemeCssVars } from "../extensions/the-last-harness/annotate-last-message/theme.js";

test("standalone annotation CSS and runtime fallbacks follow the packaged theme", () => {
  const text = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const theme = JSON.parse(text("../themes/the-last-harness.json"));
  const html = text("../extensions/the-last-harness/annotate-last-message/web/index.html");
  for (const [name, value] of Object.entries(getThemeCssVars())) {
    const token = theme.colors[name.slice(2)];
    const color = theme.vars[token] ?? token;
    // xterm grayscale indices 232–255 map to levels 8–238 in steps of ten.
    const expected =
      typeof color === "number"
        ? "#" + (8 + (color - 232) * 10).toString(16).padStart(2, "0").repeat(3)
        : color || "inherit";
    assert.equal(value, expected, name);
    assert.ok(html.includes(`${name}: ${value};`), name);
  }
});
