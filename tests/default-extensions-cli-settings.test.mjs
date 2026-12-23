import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

const _tmpDirs = [];
after(() => {
  for (const d of _tmpDirs) rmSync(d, { recursive: true, force: true });
});

import {
  packageIdentity,
  readDefaultExtensions,
  setDefaultExtensionProvenance,
} from "../scripts/lib/default-extensions.mjs";

import {
  backupFiles,
  bundledExtensionsPath,
  bundledSource,
  defaultsScript,
  disablingExtensionFilterCases,
  mergeScript,
  packageSourceOf,
  previousPiWebAccessSource,
  readJson,
  repoRoot,
  runNode,
  symlinkFile,
  tempFixture,
} from "./support/default-extensions-fixtures.mjs";

test("shared package identity keeps npm, git, and local source semantics", () => {
  assert.equal(packageIdentity("npm:helper@1.2.3"), "npm:helper");
  assert.equal(packageIdentity("npm:@scope/helper@1.2.3"), "npm:@scope/helper");
  assert.equal(packageIdentity("git:github.com/TLH/helper@pin"), "git:github.com/tlh/helper");
  assert.equal(
    packageIdentity("https://github.com/TLH/helper.git#pin"),
    "git:github.com/tlh/helper",
  );
  assert.equal(packageIdentity("git@github.com:TLH/helper.git"), "git:github.com/tlh/helper");
  assert.equal(packageIdentity("../local-helper@pin"), "local:../local-helper@pin");

  const harnessIdentity = packageIdentity("git:github.com/diegopetrucci/the-last-harness");
  assert.equal(
    packageIdentity("git:github.com/diegopetrucci/the-last-harness@tlh-v0.16.0"),
    harnessIdentity,
  );
  assert.equal(
    packageIdentity("git:github.com/diegopetrucci/the-last-harness@feature/curated-startup-tips"),
    harnessIdentity,
  );
});

test("shared default-extension reader trims descriptions and can allow missing manifests", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "helper",
          description: "  Helpful default  ",
          source: "npm:helper",
        },
      ],
      null,
      2,
    ),
  );

  assert.deepEqual(readDefaultExtensions(fixture.extensions), [
    {
      id: "helper",
      aliases: [],
      replaces: [],
      migrateReplacements: false,
      critical: false,
      source: "npm:helper",
      description: "Helpful default",
    },
  ]);
  assert.deepEqual(
    readDefaultExtensions(join(fixture.dir, "missing-default-extensions.json"), {
      allowMissing: true,
    }),
    [],
  );
  assert.throws(
    () => readDefaultExtensions(join(fixture.dir, "missing-default-extensions.json")),
    /File does not exist:/,
  );
});

test("setDefaultExtensionProvenance returns false for non-plain-object settings", () => {
  for (const settings of [undefined, null, false, 0, 1n, "tlh", Symbol("tlh")]) {
    assert.equal(setDefaultExtensionProvenance(settings, ["npm:helper"]), false);
  }
  assert.equal(setDefaultExtensionProvenance([], ["npm:helper"]), false);
  assert.equal(setDefaultExtensionProvenance({ tlh: [] }, ["npm:helper"]), false);

  const settings = {};
  assert.equal(setDefaultExtensionProvenance(settings, ["npm:helper@1.2.3"]), true);
  assert.deepEqual(settings, {
    tlh: {
      defaultExtensionProvenance: {
        managedPackageIdentities: ["npm:helper"],
      },
    },
  });
});

test("tlh-defaults errors when the default-extension manifest is missing", () => {
  const fixture = tempFixture();
  writeFileSync(fixture.settings, JSON.stringify({ packages: [] }, null, 2));

  const result = spawnSync(
    process.execPath,
    [
      defaultsScript,
      "--settings",
      fixture.settings,
      "--defaults",
      join(fixture.dir, "missing-default-extensions.json"),
      "list",
    ],
    {
      cwd: repoRoot,
      env: process.env,
      encoding: "utf8",
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /File does not exist:/);
});

test("tlh-defaults rejects disabling critical defaults without changing settings", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "subagents",
          aliases: ["pi-subagents"],
          critical: true,
          source: "npm:subagents",
        },
        {
          id: "helper",
          source: "npm:helper",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: ["npm:subagents", "npm:helper"],
        tlh: { disabledDefaultExtensions: ["helper"] },
      },
      null,
      2,
    ),
  );
  const before = readFileSync(fixture.settings, "utf8");

  const result = spawnSync(
    process.execPath,
    [
      defaultsScript,
      "--settings",
      fixture.settings,
      "--defaults",
      fixture.extensions,
      "disable",
      "pi-subagents",
    ],
    {
      cwd: repoRoot,
      env: process.env,
      encoding: "utf8",
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /critical default extension 'subagents' cannot be disabled/i);
  assert.equal(readFileSync(fixture.settings, "utf8"), before);
});

test("bundled quiet-tools is mandatory for canonical and alias IDs and remains discoverable as critical", () => {
  const fixture = tempFixture();
  const oldSettings = {
    packages: ["npm:@diegopetrucci/pi-quiet-tools@0.1.12"],
    tlh: { disabledDefaultExtensions: ["quiet-tools", "compact-bash"] },
  };
  writeFileSync(fixture.settings, JSON.stringify(oldSettings, null, 2));

  const sources = runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    bundledExtensionsPath,
    "sources",
  ])
    .trim()
    .split("\n")
    .filter(Boolean);
  const criticalSources = runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    bundledExtensionsPath,
    "critical-sources",
  ])
    .trim()
    .split("\n")
    .filter(Boolean);
  const quietToolsSource = bundledSource("quiet-tools");
  assert.deepEqual(
    sources.filter((source) => source.includes("pi-quiet-tools")),
    [quietToolsSource],
  );
  assert.deepEqual(
    criticalSources.filter((source) => source.includes("pi-quiet-tools")),
    [quietToolsSource],
  );

  for (const id of ["quiet-tools", "compact-bash"]) {
    const before = readFileSync(fixture.settings, "utf8");
    const result = spawnSync(
      process.execPath,
      [
        defaultsScript,
        "--settings",
        fixture.settings,
        "--defaults",
        bundledExtensionsPath,
        "disable",
        id,
      ],
      { cwd: repoRoot, env: process.env, encoding: "utf8" },
    );
    assert.notEqual(result.status, 0, `${id} must not be disableable`);
    assert.match(result.stderr, /critical default extension 'quiet-tools' cannot be disabled/i);
    assert.equal(readFileSync(fixture.settings, "utf8"), before);
  }
});

test("tlh-defaults refuses to mutate normal Pi config paths", () => {
  const fixture = tempFixture();
  const homeDir = join(fixture.dir, "home");
  const protectedSettings = join(homeDir, ".pi", "agent", "settings.json");
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "helper",
          source: "npm:helper",
        },
      ],
      null,
      2,
    ),
  );

  const result = spawnSync(
    process.execPath,
    [
      defaultsScript,
      "--settings",
      protectedSettings,
      "--defaults",
      fixture.extensions,
      "disable",
      "helper",
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, HOME: homeDir },
      encoding: "utf8",
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /Refusing to modify normal Pi config from The Last Harness defaults command/,
  );
  assert.equal(existsSync(join(homeDir, ".pi")), false);
});

test("tlh-defaults enable cleans stale critical opt-outs while preserving non-critical opt-outs", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "subagents",
          aliases: ["pi-subagents"],
          critical: true,
          source: "npm:subagents",
        },
        {
          id: "helper",
          source: "npm:helper",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: ["npm:subagents"],
        tlh: { disabledDefaultExtensions: ["pi-subagents", "helper"] },
      },
      null,
      2,
    ),
  );

  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "enable",
    "subagents",
  ]);

  const settings = readJson(fixture.settings);
  assert.deepEqual(settings.tlh.disabledDefaultExtensions, ["helper"]);
  assert.deepEqual(settings.packages, ["npm:subagents"]);
});

test("tlh-defaults preserves settings and backup file modes when rewriting settings", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "helper",
          source: "npm:helper",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(fixture.settings, JSON.stringify({ packages: ["npm:helper"] }, null, 2));
  chmodSync(fixture.settings, 0o640);

  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "disable",
    "helper",
  ]);

  assert.equal(lstatSync(fixture.settings).mode & 0o777, 0o640);
  const backups = backupFiles(fixture.settings);
  assert.equal(backups.length, 1);
  assert.equal(lstatSync(join(dirname(fixture.settings), backups[0])).mode & 0o777, 0o640);
});

test("tlh-defaults rejects symlinked settings targets before creating backups", () => {
  const fixture = tempFixture();
  const externalDir = mkdtempSync(join(tmpdir(), "tlh-defaults-symlink-target-"));
  _tmpDirs.push(externalDir);
  const externalSettings = join(externalDir, "settings.json");
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "helper",
          source: "npm:helper",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(externalSettings, JSON.stringify({ packages: ["npm:helper"] }, null, 2));
  symlinkFile(externalSettings, fixture.settings);

  const result = spawnSync(
    process.execPath,
    [
      defaultsScript,
      "--settings",
      fixture.settings,
      "--defaults",
      fixture.extensions,
      "disable",
      "helper",
    ],
    {
      cwd: repoRoot,
      env: process.env,
      encoding: "utf8",
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /symlinked TLH defaults settings source/);
  assert.deepEqual(backupFiles(fixture.settings), []);
});

test("merge updates critical package pins without --force", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "subagents",
          critical: true,
          source: "git:github.com/tlh/pi-subagents@new-pin",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify({ packages: ["git:github.com/tlh/pi-subagents@old-pin"] }, null, 2),
  );

  runNode(mergeScript, [
    fixture.defaults,
    "--settings",
    fixture.settings,
    "--default-extensions",
    fixture.extensions,
    "--quiet",
  ]);

  const packages = readJson(fixture.settings).packages;
  assert(packages.includes("git:github.com/tlh/pi-subagents@new-pin"));
  assert(!packages.includes("git:github.com/tlh/pi-subagents@old-pin"));
});

test("merge repairs critical same-identity package entries with disabling extension filters", () => {
  for (const { name, extensions } of disablingExtensionFilterCases) {
    const fixture = tempFixture();
    const criticalSource = "git:github.com/tlh/pi-subagents@new-pin";
    const oldSource = "git:github.com/tlh/pi-subagents@old-pin";
    writeFileSync(
      fixture.extensions,
      JSON.stringify(
        [
          {
            id: "subagents",
            critical: true,
            source: criticalSource,
          },
        ],
        null,
        2,
      ),
    );
    writeFileSync(
      fixture.settings,
      JSON.stringify(
        {
          packages: [{ source: oldSource, extensions, owner: "preserve" }],
        },
        null,
        2,
      ),
    );

    runNode(mergeScript, [
      fixture.defaults,
      "--settings",
      fixture.settings,
      "--default-extensions",
      fixture.extensions,
      "--quiet",
    ]);

    const packages = readJson(fixture.settings).packages;
    const repaired = packages.find((entry) => packageSourceOf(entry) === criticalSource);
    assert(repaired, `${name}: critical package source was not repaired`);
    assert.equal(
      repaired.owner,
      "preserve",
      `${name}: unrelated package fields should be preserved`,
    );
    assert.equal(
      Object.hasOwn(repaired, "extensions"),
      false,
      `${name}: disabling extension filter should be removed`,
    );
    assert.equal(
      packages.some((entry) => packageSourceOf(entry) === oldSource),
      false,
      `${name}: old source should be removed`,
    );
  }
});

test("merge removes critical package extension filters even when source is already canonical", () => {
  const fixture = tempFixture();
  const criticalSource = "git:github.com/tlh/pi-subagents@new-pin";
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "subagents",
          critical: true,
          source: criticalSource,
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [
          { source: criticalSource, extensions: ["-src/extension/index.ts"], owner: "preserve" },
        ],
      },
      null,
      2,
    ),
  );

  runNode(mergeScript, [
    fixture.defaults,
    "--settings",
    fixture.settings,
    "--default-extensions",
    fixture.extensions,
    "--quiet",
  ]);

  const repaired = readJson(fixture.settings).packages.find(
    (entry) => packageSourceOf(entry) === criticalSource,
  );
  assert.deepEqual(repaired, { source: criticalSource, owner: "preserve" });
});

test("merge --force updates non-critical package source when identity matches a new pinned source", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "helper",
          source: "git:github.com/tlh/helper@new-pin",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify({ packages: ["git:github.com/tlh/helper@old-pin"] }, null, 2),
  );

  runNode(mergeScript, [
    fixture.defaults,
    "--settings",
    fixture.settings,
    "--default-extensions",
    fixture.extensions,
    "--force",
    "--quiet",
  ]);

  const packages = readJson(fixture.settings).packages;
  assert(packages.includes("git:github.com/tlh/helper@new-pin"));
  assert(!packages.includes("git:github.com/tlh/helper@old-pin"));
});

test("tlh-defaults emits critical sources despite disabling package extension filters", () => {
  for (const { name, extensions } of disablingExtensionFilterCases) {
    const fixture = tempFixture();
    const criticalSource = "git:github.com/tlh/critical@new-pin";
    writeFileSync(
      fixture.extensions,
      JSON.stringify(
        [
          {
            id: "critical",
            critical: true,
            source: criticalSource,
          },
        ],
        null,
        2,
      ),
    );
    writeFileSync(
      fixture.settings,
      JSON.stringify(
        {
          packages: [{ source: "git:github.com/tlh/critical@old-pin", extensions }],
        },
        null,
        2,
      ),
    );

    const sources = runNode(defaultsScript, [
      "--settings",
      fixture.settings,
      "--defaults",
      fixture.extensions,
      "sources",
    ])
      .trim()
      .split("\n")
      .filter(Boolean);
    assert.deepEqual(sources, [criticalSource], `${name}: sources should include critical default`);

    const criticalSources = runNode(defaultsScript, [
      "--settings",
      fixture.settings,
      "--defaults",
      fixture.extensions,
      "critical-sources",
    ])
      .trim()
      .split("\n")
      .filter(Boolean);
    assert.deepEqual(
      criticalSources,
      [criticalSource],
      `${name}: critical-sources should include critical default`,
    );
  }
});

test("tlh-defaults list does not report critical defaults as disabled by package filters", () => {
  for (const { name, extensions } of disablingExtensionFilterCases) {
    const fixture = tempFixture();
    const criticalSource = "git:github.com/tlh/critical@new-pin";
    writeFileSync(
      fixture.extensions,
      JSON.stringify(
        [
          {
            id: "critical",
            critical: true,
            source: criticalSource,
          },
        ],
        null,
        2,
      ),
    );
    writeFileSync(
      fixture.settings,
      JSON.stringify(
        {
          packages: [{ source: "git:github.com/tlh/critical@old-pin", extensions }],
        },
        null,
        2,
      ),
    );

    const output = runNode(defaultsScript, [
      "--settings",
      fixture.settings,
      "--defaults",
      fixture.extensions,
      "list",
    ]);
    assert.match(
      output,
      /enabled\s+critical/,
      `${name}: critical default should be listed as enabled`,
    );
    assert.doesNotMatch(
      output,
      /disabled by package filter/,
      `${name}: critical package filter should not disable status`,
    );
  }
});

test("tlh-defaults keeps non-critical allowlisted package entrypoints enabled", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "helper",
          source: "npm:helper",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [{ source: "npm:helper", extensions: ["index.ts"] }],
      },
      null,
      2,
    ),
  );

  const output = runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "list",
  ]);
  assert.match(output, /enabled\s+helper/, "non-critical allowlist should be listed as enabled");
  assert.doesNotMatch(
    output,
    /disabled by package filter/,
    "non-critical allowlist should not be treated as disabled",
  );

  const sources = runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "sources",
  ])
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(sources, ["npm:helper"]);
});

test("tlh-defaults sources emit bundled pinned npm sources for existing unpinned managed defaults", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "oracle",
          source: "npm:@diegopetrucci/pi-oracle@0.1.12",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: ["npm:@diegopetrucci/pi-oracle"],
      },
      null,
      2,
    ),
  );

  const sources = runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "sources",
  ])
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(sources, ["npm:@diegopetrucci/pi-oracle@0.1.12"]);
});

test("tlh-defaults sources and enable hold legacy MCP selections without emitting the native pin", () => {
  const fixture = tempFixture();
  const nativeSource = "npm:@diegopetrucci/pi-mcp-adapter@5.0.0";
  const legacySource = "npm:@diegopetrucci/pi-mcp-adapter@2.36.0";
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [{ id: "mcporter", source: nativeSource, aliases: [], replaces: [legacySource] }],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [legacySource],
      },
      null,
      2,
    ),
  );

  const runDefaults = (command) =>
    spawnSync(
      process.execPath,
      [
        defaultsScript,
        "--settings",
        fixture.settings,
        "--defaults",
        fixture.extensions,
        ...command,
      ],
      { cwd: repoRoot, env: process.env, encoding: "utf8" },
    );
  const sources = runDefaults(["sources"]);
  assert.equal(sources.status, 0, sources.stderr);
  assert.equal(sources.stdout.trim(), "");
  assert.match(sources.stderr, /selected adapter is pre-v5/);

  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [legacySource],
        tlh: { disabledDefaultExtensions: ["mcporter"] },
      },
      null,
      2,
    ),
  );

  const enabled = runDefaults(["enable", "mcporter"]);
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.match(enabled.stderr, /selected adapter is pre-v5/);
  const settings = readJson(fixture.settings);
  assert.deepEqual(settings.packages, [legacySource]);
  assert.deepEqual(settings.tlh?.disabledDefaultExtensions ?? [], []);
  assert.doesNotMatch(JSON.stringify(settings), /pi-mcp-adapter@5\.0\.0/);
});

test("tlh-defaults sources emit the bundled npm pin when the installed managed package has an older same-identity pin", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "oracle",
          source: "npm:@diegopetrucci/pi-oracle@0.1.13",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: ["npm:@diegopetrucci/pi-oracle@0.1.12"],
      },
      null,
      2,
    ),
  );

  const sources = runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "sources",
  ])
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(sources, ["npm:@diegopetrucci/pi-oracle@0.1.13"]);
});

test("tlh-defaults sources still respect disabled defaults while migrating pi-web-access replacements to the managed npm pin", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "oracle",
          source: "npm:@diegopetrucci/pi-oracle@0.1.12",
        },
        {
          id: "notify",
          source: "npm:@diegopetrucci/pi-notify@0.1.5",
        },
        {
          id: "pi-web-access",
          replaces: [
            "npm:pi-web-access",
            "git:github.com/nicobailon/pi-web-access",
            previousPiWebAccessSource,
          ],
          migrateReplacements: true,
          source: bundledSource("pi-web-access"),
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [
          "npm:@diegopetrucci/pi-oracle",
          "npm:@diegopetrucci/pi-notify",
          "npm:pi-web-access",
        ],
        tlh: { disabledDefaultExtensions: ["notify"] },
      },
      null,
      2,
    ),
  );

  const sources = runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "sources",
  ])
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(sources, [
    "npm:@diegopetrucci/pi-oracle@0.1.12",
    bundledSource("pi-web-access"),
  ]);
});

test("tlh-defaults sources defers non-migrating replacements and ignores stale/manual critical opt-outs", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "deferred",
          replaces: ["npm:old-default"],
          critical: true,
          source: "npm:new-default",
        },
        {
          id: "critical-enabled",
          critical: true,
          source: "git:github.com/tlh/critical@pin",
        },
        {
          id: "critical-disabled",
          critical: true,
          source: "git:github.com/tlh/disabled@pin",
        },
        {
          id: "non-critical-disabled",
          source: "npm:non-critical",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: ["npm:old-default", "git:github.com/tlh/critical@old-pin"],
        tlh: { disabledDefaultExtensions: ["critical-disabled", "non-critical-disabled"] },
      },
      null,
      2,
    ),
  );

  const sources = runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "sources",
  ])
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(sources, ["git:github.com/tlh/critical@pin", "git:github.com/tlh/disabled@pin"]);

  const criticalSources = runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "critical-sources",
  ])
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(criticalSources, [
    "git:github.com/tlh/critical@pin",
    "git:github.com/tlh/disabled@pin",
  ]);
});

for (const replacementSource of [
  "npm:pi-web-access@0.10.7",
  "git:github.com/nicobailon/pi-web-access@v0.10.7",
  previousPiWebAccessSource,
]) {
  test(`tlh-defaults enable switches ${replacementSource} to the bundled TLH source`, () => {
    const fixture = tempFixture();
    writeFileSync(
      fixture.extensions,
      JSON.stringify(
        [
          {
            id: "pi-web-access",
            replaces: [
              "npm:pi-web-access",
              "git:github.com/nicobailon/pi-web-access",
              previousPiWebAccessSource,
            ],
            migrateReplacements: true,
            source: bundledSource("pi-web-access"),
          },
        ],
        null,
        2,
      ),
    );
    writeFileSync(
      fixture.settings,
      JSON.stringify(
        {
          packages: [replacementSource],
          tlh: { disabledDefaultExtensions: ["pi-web-access"] },
        },
        null,
        2,
      ),
    );

    runNode(defaultsScript, [
      "--settings",
      fixture.settings,
      "--defaults",
      fixture.extensions,
      "enable",
      "pi-web-access",
    ]);

    const settings = readJson(fixture.settings);
    assert.deepEqual(settings.packages, [bundledSource("pi-web-access")]);
    assert.deepEqual(settings.tlh.disabledDefaultExtensions, []);
    assert.deepEqual(settings.tlh.defaultExtensionProvenance.managedPackageIdentities, [
      "npm:@diegopetrucci/pi-web-access",
    ]);
  });
}

test("tlh-defaults disable anthropic-auth removes package and drops warnings.anthropicExtraUsage when it is the tlh default", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "anthropic-auth",
          source: "npm:@gotgenes/pi-anthropic-auth",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: ["npm:@gotgenes/pi-anthropic-auth"],
        warnings: { anthropicExtraUsage: false },
      },
      null,
      2,
    ),
  );

  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "disable",
    "anthropic-auth",
  ]);

  const settings = readJson(fixture.settings);
  assert(
    !settings.packages.includes("npm:@gotgenes/pi-anthropic-auth"),
    "package should be removed",
  );
  assert.equal(settings.warnings, undefined, "warnings should be dropped when it becomes empty");
  assert.deepEqual(settings.tlh?.defaultExtensionProvenance?.managedPackageIdentities, []);
});

test("tlh-defaults enable anthropic-auth restores warnings.anthropicExtraUsage when no warnings object is present", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "anthropic-auth",
          source: "npm:@gotgenes/pi-anthropic-auth",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [],
        tlh: { disabledDefaultExtensions: ["anthropic-auth"] },
      },
      null,
      2,
    ),
  );

  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "enable",
    "anthropic-auth",
  ]);

  const settings = readJson(fixture.settings);
  assert(settings.packages.includes("npm:@gotgenes/pi-anthropic-auth"), "package should be added");
  assert.equal(
    settings.warnings?.anthropicExtraUsage,
    false,
    "warnings.anthropicExtraUsage should be set to false",
  );
  assert.deepEqual(settings.tlh.defaultExtensionProvenance.managedPackageIdentities, [
    "npm:@gotgenes/pi-anthropic-auth",
  ]);
});

test("tlh-defaults disable anthropic-auth preserves explicit warnings.anthropicExtraUsage: true set by the user", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "anthropic-auth",
          source: "npm:@gotgenes/pi-anthropic-auth",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: ["npm:@gotgenes/pi-anthropic-auth"],
        warnings: { anthropicExtraUsage: true },
      },
      null,
      2,
    ),
  );

  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "disable",
    "anthropic-auth",
  ]);

  const settings = readJson(fixture.settings);
  assert(
    !settings.packages.includes("npm:@gotgenes/pi-anthropic-auth"),
    "package should be removed",
  );
  assert.equal(
    settings.warnings?.anthropicExtraUsage,
    true,
    "explicit true value should be preserved",
  );
  assert(settings.warnings !== undefined, "warnings object should remain intact");
});

// ---------------------------------------------------------------------------
// syncDefaultExtensionProvenance shrink regression (pma-ru86 fix A)
// ---------------------------------------------------------------------------

test("tlh-defaults disable removes a managed identity from managedPackageIdentities", () => {
  const fixture = tempFixture();
  const webAccessSrc = bundledSource("pi-web-access");
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "pi-web-access",
          source: webAccessSrc,
          aliases: [],
          replaces: [],
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [webAccessSrc],
        tlh: {
          defaultExtensionProvenance: {
            managedPackageIdentities: ["npm:@diegopetrucci/pi-web-access"],
          },
        },
      },
      null,
      2,
    ),
  );

  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "disable",
    "pi-web-access",
  ]);

  const settings = readJson(fixture.settings);
  assert.deepEqual(
    settings.tlh?.defaultExtensionProvenance?.managedPackageIdentities ?? [],
    [],
    "disabling should remove the identity from managedPackageIdentities",
  );
});

test("tlh-defaults non-frozen enable drops stale managed identities not in the recomputed set", () => {
  const fixture = tempFixture();
  const webAccessSrc = bundledSource("pi-web-access");
  const anthropicSrc = "npm:@gotgenes/pi-anthropic-auth";
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "pi-web-access",
          source: webAccessSrc,
          aliases: [],
          replaces: [],
        },
        {
          id: "anthropic-auth",
          source: anthropicSrc,
        },
      ],
      null,
      2,
    ),
  );
  // pi-web-access is disabled; both identities are stale in managedPackageIdentities.
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [webAccessSrc, anthropicSrc],
        tlh: {
          disabledDefaultExtensions: ["pi-web-access"],
          defaultExtensionProvenance: {
            managedPackageIdentities: [
              "npm:@diegopetrucci/pi-web-access",
              "npm:@gotgenes/pi-anthropic-auth",
            ],
          },
        },
      },
      null,
      2,
    ),
  );

  // enable anthropic-auth (non-mcporter, so mcpDecision is undefined — not frozen)
  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "enable",
    "anthropic-auth",
  ]);

  const settings = readJson(fixture.settings);
  // anthropic-auth is now enabled and present in packages → identity is managed
  // pi-web-access is still disabled → its identity must be dropped
  assert.deepEqual(
    settings.tlh?.defaultExtensionProvenance?.managedPackageIdentities,
    ["npm:@gotgenes/pi-anthropic-auth"],
    "stale disabled-extension identity must not survive a non-frozen enable",
  );
});

test("tlh-defaults frozen MCP enable preserves only MCP adapter identity in managedPackageIdentities", () => {
  const fixture = tempFixture();
  const nativeSrc = "npm:@diegopetrucci/pi-mcp-adapter@5.0.0";
  const legacySrc = "npm:@diegopetrucci/pi-mcp-adapter@2.36.0";
  const anthropicSrc = "npm:@gotgenes/pi-anthropic-auth";
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        { id: "mcporter", source: nativeSrc, aliases: [], replaces: [legacySrc] },
        { id: "anthropic-auth", source: anthropicSrc },
      ],
      null,
      2,
    ),
  );
  // mcporter and anthropic-auth are both disabled; legacy pin is in packages.
  // Both identities are stale in managedPackageIdentities.
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [legacySrc, anthropicSrc],
        tlh: {
          disabledDefaultExtensions: ["mcporter", "anthropic-auth"],
          defaultExtensionProvenance: {
            managedPackageIdentities: [
              "npm:@diegopetrucci/pi-mcp-adapter",
              "npm:@gotgenes/pi-anthropic-auth",
            ],
          },
        },
      },
      null,
      2,
    ),
  );

  // enable mcporter → mcpDecision is set and is frozen (legacy pre-v5 selection)
  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "enable",
    "mcporter",
  ]);

  const settings = readJson(fixture.settings);
  // MCP identity is preserved by frozen preservation (it was previously managed)
  // anthropic-auth identity is dropped: not recomputed (disabled) and not an MCP identity
  assert.deepEqual(
    settings.tlh?.defaultExtensionProvenance?.managedPackageIdentities,
    ["npm:@diegopetrucci/pi-mcp-adapter"],
    "frozen MCP enable must preserve only the MCP adapter identity, not other stale identities",
  );
});

test("merge does not introduce warnings.anthropicExtraUsage when anthropic-auth is in disabledDefaultExtensions", () => {
  const fixture = tempFixture();
  // Synthetic defaults with the warnings suppression that ships in config/settings.defaults.json.
  writeFileSync(
    fixture.defaults,
    JSON.stringify({ packages: [], warnings: { anthropicExtraUsage: false } }, null, 2),
  );
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "anthropic-auth",
          source: "npm:@gotgenes/pi-anthropic-auth",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [],
        tlh: { disabledDefaultExtensions: ["anthropic-auth"] },
      },
      null,
      2,
    ),
  );

  runNode(mergeScript, [
    fixture.defaults,
    "--settings",
    fixture.settings,
    "--default-extensions",
    fixture.extensions,
    "--quiet",
  ]);

  const settings = readJson(fixture.settings);
  assert.equal(
    settings.warnings?.anthropicExtraUsage,
    undefined,
    "warnings.anthropicExtraUsage should not be introduced by merge",
  );
  assert.equal(settings.warnings, undefined, "warnings object should not be created by merge");
});

// ---------------------------------------------------------------------------
// tlh defaults disable/enable mcporter <-> -builtin:mcp exclusion coordination
// ---------------------------------------------------------------------------

test("tlh-defaults disable mcporter removes -builtin:mcp from settings.extensions", () => {
  const fixture = tempFixture();
  const mcporterSrc = bundledSource("mcporter");
  writeFileSync(
    fixture.extensions,
    JSON.stringify([{ id: "mcporter", source: mcporterSrc, aliases: [], replaces: [] }], null, 2),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [mcporterSrc],
        extensions: ["-builtin:mcp"],
        tlh: { builtinMcpExclusionManaged: true },
      },
      null,
      2,
    ),
  );

  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "disable",
    "mcporter",
  ]);

  const settings = readJson(fixture.settings);
  assert.ok(
    !Array.isArray(settings.extensions) || !settings.extensions.includes("-builtin:mcp"),
    "disabling mcporter must remove -builtin:mcp from extensions",
  );
  assert.equal(settings.tlh?.builtinMcpExclusionManaged, undefined);
});

test("tlh-defaults disable mcporter preserves an unmarked user exclusion", () => {
  const fixture = tempFixture();
  const mcporterSrc = bundledSource("mcporter");
  writeFileSync(
    fixture.extensions,
    JSON.stringify([{ id: "mcporter", source: mcporterSrc, aliases: [], replaces: [] }], null, 2),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [mcporterSrc],
        extensions: ["-builtin:mcp"],
      },
      null,
      2,
    ),
  );

  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "disable",
    "mcporter",
  ]);

  const settings = readJson(fixture.settings);
  assert.deepEqual(settings.extensions, ["-builtin:mcp"]);
  assert.equal(settings.tlh?.builtinMcpExclusionManaged, undefined);
});

test("tlh-defaults disable mcporter preserves unrelated extension entries", () => {
  const fixture = tempFixture();
  const mcporterSrc = bundledSource("mcporter");
  writeFileSync(
    fixture.extensions,
    JSON.stringify([{ id: "mcporter", source: mcporterSrc, aliases: [], replaces: [] }], null, 2),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [mcporterSrc],
        extensions: ["./user-ext.js", "-builtin:mcp", "./other-ext.js"],
        tlh: { builtinMcpExclusionManaged: true },
      },
      null,
      2,
    ),
  );

  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "disable",
    "mcporter",
  ]);

  const settings = readJson(fixture.settings);
  assert.ok(Array.isArray(settings.extensions), "extensions array must be preserved");
  assert.ok(settings.extensions.includes("./user-ext.js"), "unrelated entries must be preserved");
  assert.ok(settings.extensions.includes("./other-ext.js"), "unrelated entries must be preserved");
  assert.ok(
    !settings.extensions.includes("-builtin:mcp"),
    "-builtin:mcp must be removed when mcporter is disabled",
  );
  assert.equal(settings.tlh?.builtinMcpExclusionManaged, undefined);
});

test("tlh-defaults enable mcporter restores -builtin:mcp without claiming a preexisting exclusion", () => {
  const fixture = tempFixture();
  const mcporterSrc = bundledSource("mcporter");
  writeFileSync(
    fixture.extensions,
    JSON.stringify([{ id: "mcporter", source: mcporterSrc, aliases: [], replaces: [] }], null, 2),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [],
        extensions: ["./user-ext.js", "-builtin:mcp"],
        tlh: { disabledDefaultExtensions: ["mcporter"] },
      },
      null,
      2,
    ),
  );

  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "enable",
    "mcporter",
  ]);

  const settings = readJson(fixture.settings);
  assert.deepEqual(settings.extensions, ["./user-ext.js", "-builtin:mcp"]);
  assert.equal(settings.tlh?.builtinMcpExclusionManaged, undefined);
});

test("tlh-defaults enable mcporter restores -builtin:mcp to settings.extensions", () => {
  const fixture = tempFixture();
  const mcporterSrc = bundledSource("mcporter");
  writeFileSync(
    fixture.extensions,
    JSON.stringify([{ id: "mcporter", source: mcporterSrc, aliases: [], replaces: [] }], null, 2),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [],
        extensions: ["./user-ext.js"],
        tlh: { disabledDefaultExtensions: ["mcporter"] },
      },
      null,
      2,
    ),
  );

  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "enable",
    "mcporter",
  ]);

  const settings = readJson(fixture.settings);
  assert.ok(Array.isArray(settings.extensions), "extensions array must exist after enable");
  assert.ok(
    settings.extensions.includes("-builtin:mcp"),
    "enable mcporter must restore -builtin:mcp to extensions",
  );
  assert.ok(
    settings.extensions.includes("./user-ext.js"),
    "unrelated extension entries must be preserved",
  );
  assert.equal(settings.tlh?.builtinMcpExclusionManaged, true);
});

test("tlh-defaults enable mcporter adds -builtin:mcp when no extensions array exists", () => {
  const fixture = tempFixture();
  const mcporterSrc = bundledSource("mcporter");
  writeFileSync(
    fixture.extensions,
    JSON.stringify([{ id: "mcporter", source: mcporterSrc, aliases: [], replaces: [] }], null, 2),
  );
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [],
        tlh: { disabledDefaultExtensions: ["mcporter"] },
      },
      null,
      2,
    ),
  );

  runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "enable",
    "mcporter",
  ]);

  const settings = readJson(fixture.settings);
  assert.ok(
    Array.isArray(settings.extensions) && settings.extensions.includes("-builtin:mcp"),
    "enable mcporter must add -builtin:mcp even when no extensions array was present",
  );
  assert.equal(settings.tlh?.builtinMcpExclusionManaged, true);
});

test("tlh-defaults mcporter enable/disable cycles keep ownership idempotent", () => {
  const fixture = tempFixture();
  const mcporterSrc = bundledSource("mcporter");
  writeFileSync(
    fixture.extensions,
    JSON.stringify([{ id: "mcporter", source: mcporterSrc, aliases: [], replaces: [] }], null, 2),
  );
  writeFileSync(fixture.settings, JSON.stringify({ packages: [] }, null, 2));

  const runDefaults = (command) =>
    runNode(defaultsScript, [
      "--settings",
      fixture.settings,
      "--defaults",
      fixture.extensions,
      command,
      "mcporter",
    ]);

  runDefaults("enable");
  let settings = readJson(fixture.settings);
  assert.deepEqual(settings.extensions, ["-builtin:mcp"]);
  assert.equal(settings.tlh?.builtinMcpExclusionManaged, true);

  runDefaults("disable");
  settings = readJson(fixture.settings);
  assert.equal(settings.extensions, undefined);
  assert.equal(settings.tlh?.builtinMcpExclusionManaged, undefined);

  runDefaults("enable");
  settings = readJson(fixture.settings);
  assert.deepEqual(settings.extensions, ["-builtin:mcp"]);
  assert.equal(settings.tlh?.builtinMcpExclusionManaged, true);
});

test("tlh-defaults enable on already-enabled extension with retired toolBudget key removes the key and writes a backup", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "helper",
          source: "npm:helper",
        },
      ],
      null,
      2,
    ),
  );
  // Settings already has helper enabled; the only mutation is the retired toolBudget key.
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: ["npm:helper"],
        subagents: {
          agentOverrides: {
            developer: { toolBudget: 50 },
          },
        },
      },
      null,
      2,
    ),
  );

  const result = runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "enable",
    "helper",
  ]);

  const saved = readJson(fixture.settings);
  assert.equal(
    saved.subagents?.agentOverrides?.developer?.toolBudget,
    undefined,
    "retired toolBudget key must be removed",
  );
  const backups = backupFiles(fixture.settings);
  assert.equal(backups.length, 1, "a backup must be written when the scrub changes settings");
  assert.doesNotMatch(
    result,
    /No settings changes were needed/,
    "must not report no-op when toolBudget was scrubbed",
  );
});

test("tlh-defaults disable on already-disabled extension with retired toolBudget key removes the key and writes a backup", () => {
  const fixture = tempFixture();
  writeFileSync(
    fixture.extensions,
    JSON.stringify(
      [
        {
          id: "helper",
          source: "npm:helper",
        },
      ],
      null,
      2,
    ),
  );
  // Settings already has helper disabled; the only mutation is the retired toolBudget key.
  writeFileSync(
    fixture.settings,
    JSON.stringify(
      {
        packages: [],
        tlh: { disabledDefaultExtensions: ["helper"] },
        subagents: {
          agentOverrides: {
            developer: { toolBudget: 50 },
          },
        },
      },
      null,
      2,
    ),
  );

  const result = runNode(defaultsScript, [
    "--settings",
    fixture.settings,
    "--defaults",
    fixture.extensions,
    "disable",
    "helper",
  ]);

  const saved = readJson(fixture.settings);
  assert.equal(
    saved.subagents?.agentOverrides?.developer?.toolBudget,
    undefined,
    "retired toolBudget key must be removed",
  );
  const backups = backupFiles(fixture.settings);
  assert.equal(backups.length, 1, "a backup must be written when the scrub changes settings");
  assert.doesNotMatch(
    result,
    /No settings changes were needed/,
    "must not report no-op when toolBudget was scrubbed",
  );
});
