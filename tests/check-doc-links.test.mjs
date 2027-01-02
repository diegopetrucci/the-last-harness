import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";

import { checkDocLinks } from "../scripts/check-doc-links.mjs";

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function check(files, only = Object.keys(files)) {
  const root = mkdtempSync(join(tmpdir(), "tlh-doc-links-"));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return checkDocLinks(root, only);
}

test("reports a missing target file", () => {
  const problems = check({ "a.md": "[x](missing.md)\n" });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /a\.md:1: missing file/);
});

test("reports a missing anchor in another file and in the same file", () => {
  const problems = check({ "a.md": "# Top\n[x](b.md#nope)\n[y](#gone)\n", "b.md": "# Real\n" }, [
    "a.md",
  ]);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /missing anchor "#nope" in b\.md/);
  assert.match(problems[1], /missing anchor "#gone"/);
});

test("inline HTML examples neither provide anchors nor reserve heading slugs", () => {
  const problems = check({
    "guide.md":
      "[example](page.md#example) [duplicate](page.md#sample-1) [real](page.md#real) [heading](page.md#sample)",
    "page.md": [
      '`<a id="example">` <a name="real"></a>',
      '``<a name="sample">``',
      "## `Sample`",
    ].join("\n"),
  });
  assert.deepEqual(problems, [
    'guide.md:1: missing anchor "#example" in page.md',
    'guide.md:1: missing anchor "#sample-1" in page.md',
  ]);
});

test("heading anchors keep literal arguments and link examples inside code spans", () => {
  const problems = check({
    "guide.md": [
      "[command](#run-tlh-path)",
      "[example](#example-labeltarget)",
      "[markup](#run-tlh)",
      "[duplicate](#run-tlh-1)",
      "# Run `tlh <path>`",
      "# Example ``[label](target)``",
      "# Run <b>tlh</b>",
    ].join("\n"),
  });
  assert.deepEqual(problems, ['guide.md:4: missing anchor "#run-tlh-1" in guide.md']);
});

test("punctuation-only code spans leave surrounding emphasis outside code", () => {
  const problems = check({
    "guide.md": [
      "[valid](#word) [invalid](#_word_)",
      "# `[]`_word_`[]`",
      "[mixed](#use-_name_-now)",
      "# _Use [`_name_`](guide.md) now_",
      "[padded](#arg)",
      "# `` `arg` ``",
    ].join("\n"),
  });
  assert.deepEqual(problems, ['guide.md:1: missing anchor "#_word_" in guide.md']);
});

test("heading anchors strip one pair of padding spaces from nonblank code spans", () => {
  const problems = check({
    "guide.md": [
      "[padded](#run-tlh-now) [duplicate](#run-tlh-now-1)",
      "[invalid](#run--tlh--now)",
      "[extra](#use--x--here) [one side](#use--y-here) [blank](#a---b)",
      "# Run `` `tlh` `` now",
      "# Run tlh now",
      "# Use `  x  ` here",
      "# Use ` y` here",
      "# A`   `B",
    ].join("\n"),
  });
  assert.deepEqual(problems, ['guide.md:2: missing anchor "#run--tlh--now" in guide.md']);
});

test("escaped underscores cannot open or close emphasis around inline code", () => {
  const problems = check({
    "guide.md": [
      "[left](#_alpha_) [right](#_beta_) [plain](#gamma) [paired](#delta)",
      "# \\_`alpha`_",
      "# _`beta`\\_",
      "# _`gamma`_",
      "# \\\\_`delta`_",
    ].join("\n"),
  });
  assert.deepEqual(problems, []);
});

test("escaped backticks leave HTML active while paired backslashes allow code", () => {
  const problems = check({
    "guide.md": [
      "[escaped](#text) [literal](#btextb) [paired](#iwordi)",
      "# \\`<b>text</b>\\`",
      "# `<b>text</b>`",
      "# \\\\`<i>word</i>`",
    ].join("\n"),
  });
  assert.deepEqual(problems, []);
});

test("accepts valid anchors including slug rules and duplicate suffixes", () => {
  const problems = check(
    {
      "a.md": [
        "[a](b.md#hello-world-1)",
        "[b](b.md#tlh-version)",
        "[c](b.md#reconcile)",
        "![img](img.png)",
        "[d](b.md#hello-world)",
        "[e](#self)",
        "# Self",
      ].join("\n"),
      "b.md": "# Hello, World!\n## Hello, World!\n### `tlh version`\n#### `/reconcile`\n",
      "img.png": "",
    },
    ["a.md"],
  );
  assert.deepEqual(problems, []);
});

test("skips external links", () => {
  const problems = check({
    "a.md": "[x](https://example.com/nope.md#x) [y](mailto:a@b.c) [z](//example.com/q)\n",
  });
  assert.deepEqual(problems, []);
});

test("skips links inside fenced code and inline code", () => {
  const problems = check({
    "a.md": "```md\n[x](missing.md)\n```\n~~~\n[y](missing.md)\n~~~\n`[z](missing.md)`\n",
  });
  assert.deepEqual(problems, []);
});

test("ignores headings inside fenced code when collecting anchors", () => {
  const problems = check({ "a.md": "[x](b.md#fake)\n", "b.md": "```\n# Fake\n```\n" }, ["a.md"]);
  assert.equal(problems.length, 1);
});

test("tracks every generated slug for GitHub collision rules", () => {
  const problems = check(
    {
      "a.md": "[a](b.md#foo)\n[b](b.md#foo-1)\n[c](b.md#foo-1-1)\n[d](b.md#foo-2)\n",
      "b.md": "# Foo\n# Foo\n# Foo-1\n",
    },
    ["a.md"],
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0], /missing anchor "#foo-2"/);
});

test("parses balanced and escaped parentheses in link destinations", () => {
  const problems = check({
    "a.md": [
      "[a](guide(v2).md#intro)",
      "[b](guide\\(v2\\).md#intro)",
      "[c](guide(v2).md#nope) text (more)",
      "[d](missing(x).md)",
    ].join("\n"),
    "guide(v2).md": "# Intro\n",
  });
  assert.equal(problems.length, 2);
  assert.match(problems[0], /a\.md:3: missing anchor "#nope"/);
  assert.match(problems[1], /a\.md:4: missing file for link "missing\(x\)\.md"/);
});

test("compares anchors exactly (no lowercase fallback)", () => {
  const problems = check({ "a.md": "[x](b.md#Intro)\n[y](b.md#intro)\n", "b.md": "# Intro\n" }, [
    "a.md",
  ]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /missing anchor "#Intro"/);
});

test("slugify strips HTML tags from headings", () => {
  const problems = check(
    { "a.md": "[x](b.md#hello-world)\n", "b.md": "# Hello <b>World</b> <<i>x\n" },
    ["a.md"],
  );
  assert.equal(problems.length, 1);
});

test("closing fence must be a bare fence run of sufficient length", () => {
  const problems = check({
    "a.md": [
      "````",
      "```",
      "[a](missing.md)",
      "```` not a close",
      "[b](missing.md)",
      "````  ",
      "[ok](missing-real.md)",
    ].join("\n"),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /a\.md:7: missing file/);
});

test("masks code spans by backtick run length", () => {
  const problems = check({
    "a.md": "``a ` [x](missing.md) b`` and `[y](missing.md)` then [z](missing2.md)\n",
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /missing2\.md/);
});

test("heading slugs strip emphasis but keep intraword underscores", () => {
  const problems = check(
    {
      "a.md": [
        "[a](b.md#emphasis-here)",
        "[b](b.md#strong-text)",
        "[c](b.md#star-text)",
        "[d](b.md#snake_case-name)",
        "[e](b.md#_x_-code)",
        "[f](b.md#a_b_c)",
      ].join("\n"),
      "b.md":
        "# _Emphasis_ here\n# __Strong__ text\n# *Star* text\n# snake_case name\n# `_x_` code\n# a_b_c\n",
    },
    ["a.md"],
  );
  assert.deepEqual(problems, []);
});
