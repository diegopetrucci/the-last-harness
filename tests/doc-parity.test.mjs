import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Docs that list code-owned facts must agree with the code. Each test reads the
// authoritative source and the doc list and compares them as sets.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const sorted = (values) => [...new Set(values)].sort();

function section(markdown, heading) {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.trim() === heading);
  assert.notEqual(start, -1, `missing heading ${heading}`);
  const level = heading.match(/^#+/)[0].length;
  const out = [];
  for (const line of lines.slice(start + 1)) {
    const next = line.match(/^(#+) /);
    if (next && next[1].length <= level) break;
    out.push(line);
  }
  return out.join("\n");
}

/** First backticked cell of each table row, e.g. "| `/model` | ..." -> "/model". */
function tableCommands(markdown) {
  return [...markdown.matchAll(/^\|\s*`([^`]+)`/gm)].map((m) => m[1].split(" ")[0]);
}

function tableRows(markdown) {
  return markdown.split("\n").filter((line) => /^\|\s*`/.test(line));
}

function arrayLiteral(source, name) {
  const match = source.match(new RegExp(`${name} = \\[([^\\]]*)\\]`));
  assert.ok(match, `could not find ${name}`);
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

function tsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "test") out.push(...tsFiles(rel));
    } else if (entry.name.endsWith(".ts")) {
      out.push(rel);
    }
  }
  return out;
}

function registeredCommands() {
  const sources = tsFiles("extensions").map(read);
  const constants = new Map();
  for (const src of sources) {
    for (const m of src.matchAll(/const ([A-Z_]+_COMMAND) = "([^"]+)"/g)) {
      constants.set(m[1], m[2]);
    }
  }
  const names = [];
  for (const src of sources) {
    for (const m of src.matchAll(/registerCommand\(\s*(?:"([^"]+)"|([A-Z_]+))/g)) {
      const name = m[1] ?? constants.get(m[2]);
      assert.ok(name, `unresolved registerCommand argument ${m[2]}`);
      names.push(`/${name}`);
    }
  }
  return names;
}

const commandsDoc = read("docs/commands.md");

test("docs/commands.md TLH and first-party extension commands match registerCommand calls", () => {
  const documented = [
    ...tableCommands(section(commandsDoc, "## TLH commands")),
    ...tableCommands(section(commandsDoc, "## Packaged first-party extension commands")),
  ];
  assert.deepEqual(sorted(documented), sorted(registeredCommands()));
});

test("docs/commands.md primary-agent list matches the packaged primary roles", () => {
  const row = tableRows(section(commandsDoc, "## TLH commands")).find((r) =>
    r.startsWith("| `/switch-primary-agent`"),
  );
  assert.ok(row);
  const listed = [...row.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]).filter((n) => !n.includes("/"));
  const roles = arrayLiteral(
    read("extensions/shared/project-agent-provenance.ts"),
    "PACKAGED_PRIMARY_AGENT_ROLES",
  );
  assert.deepEqual(sorted(listed.filter((n) => n !== "switch-primary-agent")), sorted(roles));
});

test("docs/commands.md prompt-template commands match prompts/*.md", () => {
  const files = readdirSync(join(ROOT, "prompts")).filter((f) => f.endsWith(".md"));
  assert.deepEqual(
    sorted(tableCommands(section(commandsDoc, "## Packaged prompt templates"))),
    sorted(files.map((f) => `/${f.replace(/\.md$/, "")}`)),
  );
});

test("docs/commands.md bundled skill commands match skills/*", () => {
  const dirs = readdirSync(join(ROOT, "skills"), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => `/skill:${e.name}`);
  assert.deepEqual(
    sorted(tableCommands(section(commandsDoc, "## Bundled skill commands"))),
    sorted(dirs),
  );
});

test("docs/commands.md bundled extension commands name extensions in default-extensions.json", () => {
  const sources = JSON.parse(read("config/default-extensions.json"))
    .map((e) => e.source)
    .join("\n");
  const rows = [
    ...tableRows(section(commandsDoc, "## Bundled extension commands")),
    ...tableRows(section(commandsDoc, "### Hidden bundled extension commands")),
  ];
  assert.ok(rows.length > 0);
  for (const row of rows) {
    const ext = row.split("|")[2].trim().replaceAll("`", "");
    assert.ok(sources.includes(ext), `${ext} is not a bundled default extension source`);
  }
});

test("docs/commands.md hidden-command tables match HIDDEN_SLASH_COMMANDS", () => {
  const hiddenSource = read("extensions/the-last-harness/autocomplete.ts").match(
    /HIDDEN_SLASH_COMMANDS = new Set\(\[([^\]]*)\]/,
  );
  assert.ok(hiddenSource);
  const hidden = new Set([...hiddenSource[1].matchAll(/"([^"]+)"/g)].map((m) => `/${m[1]}`));
  const hiddenUpstream = tableCommands(section(commandsDoc, "### Hidden upstream Pi built-ins"));
  const hiddenExtension = tableCommands(
    section(commandsDoc, "### Hidden bundled extension commands"),
  );
  for (const name of [...hiddenUpstream, ...hiddenExtension]) {
    assert.ok(
      hidden.has(name),
      `${name} is documented as hidden but is not in HIDDEN_SLASH_COMMANDS`,
    );
  }
  const flagged = tableRows(section(commandsDoc, "## Upstream Pi built-ins"))
    .filter((row) => row.includes("hidden from TLH autocomplete"))
    .map((row) => row.match(/^\|\s*`([^`]+)`/)[1]);
  assert.deepEqual(sorted(flagged), sorted(hiddenUpstream));
});

const PRIMARY = arrayLiteral(
  read("extensions/shared/project-agent-provenance.ts"),
  "PACKAGED_PRIMARY_AGENT_ROLES",
);
const MINOR = arrayLiteral(
  read("extensions/shared/project-agent-provenance.ts"),
  "PACKAGED_MINOR_AGENT_ROLES",
);

test("docs/custom-subagents.md role/append table matches packaged roles and PROMPT_APPEND pattern", () => {
  const rows = tableRows(
    section(read("docs/custom-subagents.md"), "## Canonical packaged roles and append files"),
  );
  const documented = rows.map((row) => {
    const [, role, file] = row.match(/^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`/);
    return `${role} ${file}`;
  });
  const expected = [...PRIMARY, ...MINOR].map(
    (role) => `${role} .tlh/agents/builtin/${role.toUpperCase()}_PROMPT_APPEND.md`,
  );
  assert.deepEqual(sorted(documented), sorted(expected));
});

test("docs/subagents.md canonical role sentence matches packaged roles", () => {
  const sentence = read("docs/subagents.md").match(
    /The canonical packaged TLH roles are[^\n]*?\. The built-in/,
  );
  assert.ok(sentence, "canonical roles sentence not found");
  const listed = [...sentence[0].matchAll(/`([a-z-]+)`/g)].map((m) => m[1]);
  assert.deepEqual(sorted(listed), sorted([...PRIMARY, ...MINOR]));
});

test("packaged role lists match agents/primary and agents/subagents", () => {
  const names = (dir) =>
    readdirSync(join(ROOT, dir))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.replace(/\.md$/, ""));
  assert.deepEqual(sorted(names("agents/primary")), sorted(PRIMARY));
  assert.deepEqual(sorted(names("agents/subagents")), sorted(MINOR));
});

function usageFlags(script) {
  const options = script.match(/^Options:\n([\s\S]*?)\n\n/m);
  assert.ok(options, "no Options: block in usage()");
  return [...options[1].matchAll(/^ {2}(-[^\s,]+(?:, --[^\s]+)?)/gm)].flatMap((m) =>
    m[1].split(", "),
  );
}

test("docs/install.md uninstaller flag table matches uninstall.sh usage()", () => {
  const table = section(read("docs/install.md"), "### Uninstaller flags");
  const documented = tableRows(table).flatMap((row) =>
    [...row.split("|")[1].matchAll(/`(-[^`\s]+)/g)].map((m) => m[1]),
  );
  assert.deepEqual(sorted(documented), sorted(usageFlags(read("uninstall.sh"))));
});

test("README persona list matches agents/primary", () => {
  const match = read("README.md").match(/workflows\/personas: ([^.]+)\./);
  assert.ok(match, "persona sentence not found");
  const listed = match[1].split(",").map((s) => s.trim());
  const files = readdirSync(join(ROOT, "agents/primary")).map((f) => f.replace(/\.md$/, ""));
  assert.deepEqual(sorted(listed), sorted(files));
});

test("README bundled skills list matches skills/*", () => {
  const links = [
    ...section(read("README.md"), "### Bundled skills").matchAll(/\]\(skills\/([^)]+)\)/g),
  ].map((m) => m[1]);
  const dirs = readdirSync(join(ROOT, "skills"), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
  assert.deepEqual(sorted(links), sorted(dirs));
});
