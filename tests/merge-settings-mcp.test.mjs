import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test } from "node:test";

import {
  tempFixture as createMergeFixture,
  runMerge,
  readJson,
} from "./support/merge-settings-fixtures.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const settingsDefaultsPath = join(repoRoot, "config", "settings.defaults.json");
const bundledExtensionsPath = join(repoRoot, "config", "default-extensions.json");
const harnessPackage = "git:github.com/diegopetrucci/the-last-harness";
const changelogSentinel = "9999.0.0";
const builtinMcpExclusion = "-builtin:mcp";

function tempFixture(settingsValue, extensionsValue = []) {
  return createMergeFixture(readJson(settingsDefaultsPath), settingsValue, extensionsValue);
}

test("packaged settings defaults do not exclude builtin:mcp", () => {
  const defaults = readJson(settingsDefaultsPath);
  assert.ok(
    !Array.isArray(defaults.extensions) || !defaults.extensions.includes(builtinMcpExclusion),
    "settings defaults must not persist the builtin:mcp exclusion",
  );
});

test("fresh merge never adds the builtin:mcp exclusion or ownership marker", () => {
  const fixture = tempFixture(
    { packages: [harnessPackage], lastChangelogVersion: changelogSentinel },
    readJson(bundledExtensionsPath),
  );

  runMerge(fixture);

  const after = readJson(fixture.settings);
  assert.equal(after.extensions, undefined);
  assert.equal(after.tlh?.builtinMcpExclusionManaged, undefined);
});

test("merge withdraws a TLH-managed exclusion with its marker and keeps unrelated entries", () => {
  const fixture = tempFixture(
    {
      packages: [harnessPackage],
      extensions: ["./user-ext.js", builtinMcpExclusion, "./other-ext.js"],
      tlh: { builtinMcpExclusionManaged: true },
      lastChangelogVersion: changelogSentinel,
    },
    readJson(bundledExtensionsPath),
  );

  runMerge(fixture);

  const after = readJson(fixture.settings);
  assert.deepEqual(after.extensions, ["./user-ext.js", "./other-ext.js"]);
  assert.equal(after.tlh?.builtinMcpExclusionManaged, undefined);

  const secondOutput = runMerge(fixture, { quiet: false });
  assert.match(secondOutput, /No settings changes needed\./);
});

test("merge drops an emptied extensions array when withdrawing a TLH-managed exclusion", () => {
  const fixture = tempFixture(
    {
      packages: [harnessPackage],
      extensions: [builtinMcpExclusion],
      tlh: { builtinMcpExclusionManaged: true },
      lastChangelogVersion: changelogSentinel,
    },
    readJson(bundledExtensionsPath),
  );

  runMerge(fixture);

  const after = readJson(fixture.settings);
  assert.equal(after.extensions, undefined);
  assert.equal(after.tlh?.builtinMcpExclusionManaged, undefined);
});

test("merge preserves an unmarked user exclusion", () => {
  const extensions = ["./user-extension.js", builtinMcpExclusion];
  const fixture = tempFixture(
    {
      packages: [harnessPackage],
      extensions,
      lastChangelogVersion: changelogSentinel,
    },
    readJson(bundledExtensionsPath),
  );

  runMerge(fixture);

  const after = readJson(fixture.settings);
  assert.deepEqual(after.extensions, extensions);
  assert.equal(after.tlh?.builtinMcpExclusionManaged, undefined);

  const secondOutput = runMerge(fixture, { quiet: false });
  assert.match(secondOutput, /No settings changes needed\./);
});

test("merge preserves a user exclusion when the marker is explicitly false", () => {
  const fixture = tempFixture(
    {
      packages: [harnessPackage],
      extensions: [builtinMcpExclusion],
      tlh: { builtinMcpExclusionManaged: false },
      lastChangelogVersion: changelogSentinel,
    },
    readJson(bundledExtensionsPath),
  );

  runMerge(fixture);

  const after = readJson(fixture.settings);
  assert.deepEqual(after.extensions, [builtinMcpExclusion]);
  assert.equal(after.tlh?.builtinMcpExclusionManaged, false);
});
