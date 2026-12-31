// gh-1106: install and full update repair an older managed v5+ adapter pin.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  bundledMcporterNewerVersion as newerVersion,
  bundledMcporterVersion as manifestVersion,
} from "./support/bundled-pins.mjs";
import { readJson, runMerge, tempFixture } from "./support/merge-settings-fixtures.mjs";

const name = "@diegopetrucci/pi-mcp-adapter";
const identity = `npm:${name}`;
const pin = (version) => `${identity}@${version}`;
const harness = "git:github.com/diegopetrucci/the-last-harness";
const gitReplacement = "git:github.com/diegopetrucci/pi-mcp-adapter@tlh-v2.10.0-1";
const npmReplacement = "npm:pi-mcp-adapter";
const extensions = [
  { id: "mcporter", source: pin(manifestVersion), replaces: [npmReplacement, gitReplacement] },
];

function setup(entries, { installed, managed = [identity], at, installedName = name } = {}) {
  const settings = {
    theme: "user-theme",
    custom: { keep: true },
    packages: [harness, ...entries],
    tlh: { defaultExtensionProvenance: { managedPackageIdentities: managed } },
  };
  const fixture = tempFixture({}, settings, extensions);
  const dir = join(dirname(fixture.settings), ...(at ?? ["npm", "node_modules", name]));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    installed === "invalid"
      ? "{ nope"
      : JSON.stringify({ name: installedName, version: installed }),
  );
  return fixture;
}

const backups = (fixture) =>
  readdirSync(dirname(fixture.settings)).filter((file) => file.startsWith("settings.json.backup-"));

for (const [declared, installed, entry] of [
  ["5.5.0", manifestVersion, pin("5.5.0")],
  ["5.5.0", "5.0.0", pin("5.5.0")],
  ["5.0.0", "5.5.0", pin("5.0.0")],
  ["5.5.0", manifestVersion, { source: pin("5.5.0") }],
]) {
  const kind = typeof entry === "string" ? "string" : "source-only object";
  test(`merge moves a ${kind} pin ${declared} (installed ${installed}) to the manifest`, () => {
    const fixture = setup([entry], { installed });
    const before = readJson(fixture.settings);
    const original = readFileSync(fixture.settings, "utf8");

    runMerge(fixture);

    const after = readJson(fixture.settings);
    assert.deepEqual(after.packages, [harness, pin(manifestVersion)]);
    assert.equal(after.theme, before.theme);
    assert.deepEqual(after.custom, before.custom);
    assert.deepEqual(
      after.tlh.defaultExtensionProvenance.managedPackageIdentities,
      before.tlh.defaultExtensionProvenance.managedPackageIdentities,
    );
    const saved = backups(fixture);
    assert.equal(saved.length, 1);
    assert.equal(readFileSync(join(dirname(fixture.settings), saved[0]), "utf8"), original);

    const settled = readFileSync(fixture.settings, "utf8");
    assert.match(runMerge(fixture, { quiet: false }), /No settings changes needed\./);
    assert.equal(readFileSync(fixture.settings, "utf8"), settled);
    assert.equal(backups(fixture).length, 1);
  });
}

const excluded = [
  ["a pre-v5 pin", [pin("2.36.0")], { installed: "5.5.0" }],
  ["a pre-v5 install", [pin("5.5.0")], { installed: "4.9.0" }],
  ["an unmanaged pin", [pin("5.5.0")], { installed: manifestVersion, managed: [] }],
  ["a pin newer than the manifest", [pin(newerVersion)], { installed: manifestVersion }],
  ["an install newer than the manifest", [pin("5.5.0")], { installed: newerVersion }],
  ["a range", [pin("^5.5.0")], { installed: manifestVersion }],
  [
    "a git selection",
    [gitReplacement],
    {
      installed: manifestVersion,
      managed: ["git:github.com/diegopetrucci/pi-mcp-adapter"],
      at: ["git", "github.com", "diegopetrucci", "pi-mcp-adapter"],
    },
  ],
  [
    "a replacement identity",
    [`${npmReplacement}@5.5.0`],
    {
      installed: manifestVersion,
      managed: [npmReplacement],
      at: ["npm", "node_modules", "pi-mcp-adapter"],
      installedName: "pi-mcp-adapter",
    },
  ],
  [
    "a filtered object",
    [{ source: pin("5.5.0"), extensions: ["a.ts"] }],
    { installed: manifestVersion },
  ],
  [
    "a disabling filter",
    [{ source: pin("5.5.0"), extensions: [] }],
    { installed: manifestVersion },
  ],
  [
    "an object with options",
    [{ source: pin("5.5.0"), autoload: true }],
    { installed: manifestVersion },
  ],
  ["several entries", [pin("5.5.0"), `${npmReplacement}@5.5.0`], { installed: manifestVersion }],
  // Invalid metadata is never a conflict, so an already-current pin just stays put.
  ["invalid installed metadata", [pin(manifestVersion)], { installed: "invalid" }],
];

for (const [label, entries, options] of excluded) {
  for (const force of [false, true]) {
    test(`merge leaves ${label} unchanged${force ? " with --force" : ""}`, () => {
      const fixture = setup(entries, options);
      const before = JSON.stringify(readJson(fixture.settings).packages);
      runMerge(fixture, { force });
      assert.equal(JSON.stringify(readJson(fixture.settings).packages), before);
    });
  }
}

// Opting out removes the package (unchanged behaviour), so check the rule itself.
test("the eligibility rule rejects an opted-out profile", async () => {
  const { evaluateMcpAdapterCutover, mcpAdapterOlderPinRepairable } =
    await import("../scripts/lib/mcp-adapter-cutover.mjs");
  const fixture = setup([pin("5.5.0")], { installed: manifestVersion });
  const settings = readJson(fixture.settings);
  const extension = { ...extensions[0], aliases: [] };
  const decision = evaluateMcpAdapterCutover(settings, extension, {
    agentDir: dirname(fixture.settings),
  });
  assert.equal(mcpAdapterOlderPinRepairable(extension, decision, settings), true);
  settings.tlh.disabledDefaultExtensions = ["mcporter"];
  assert.equal(mcpAdapterOlderPinRepairable(extension, decision, settings), false);
});
