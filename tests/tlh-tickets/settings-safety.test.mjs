import { linkSync } from "node:fs";
import test from "node:test";
import {
  assert,
  chmodSync,
  existsSync,
  join,
  mkdirSync,
  readFileSync,
  readdirSync,
  runTickets,
  statSync,
  tempFixture,
  ticketEnableArgs,
  writeFileSync,
  writeSwapParentAfterMkdirPreload,
  writeSwapParentBeforeMkdirPreload,
  writeSwapSettingsBackupParentBeforeOpenPreload,
  writeSwapSettingsParentBeforeRealpathPreload,
  writeSwapSettingsParentBeforeStageWritePreload,
} from "./test-helpers.mjs";

test(
  "settings writes do not follow the old predictable temp-file symlink",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const symlinkTarget = join(fixture.external, "sentinel-settings.json");
    const symlinkPathRecord = join(fixture.dir, "old-temp-path");
    writeFileSync(symlinkTarget, "original sentinel");

    const preload = join(fixture.dir, "predictable-temp-symlink.mjs");
    writeFileSync(
      preload,
      `import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const settings = process.env.TLH_TEST_SETTINGS_PATH;
const oldTempPath = \`${settings}.tmp-\${process.pid}\`;
mkdirSync(dirname(settings), { recursive: true });
symlinkSync(process.env.TLH_TEST_SYMLINK_TARGET, oldTempPath, "file");
writeFileSync(process.env.TLH_TEST_SYMLINK_PATH_RECORD, oldTempPath);
`,
    );

    const result = runTickets(ticketEnableArgs(fixture, settings), {
      env: {
        HOME: fixture.home,
        TLH_TEST_SETTINGS_PATH: settings,
        TLH_TEST_SYMLINK_TARGET: symlinkTarget,
        TLH_TEST_SYMLINK_PATH_RECORD: symlinkPathRecord,
      },
      nodeArgs: ["--import", preload],
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(symlinkTarget, "utf8"), "original sentinel");
    assert.equal(existsSync(readFileSync(symlinkPathRecord, "utf8")), true);
    const written = JSON.parse(readFileSync(settings, "utf8"));
    assert.equal(written.tlh.tickets.enabled, true);
  },
);

test(
  "settings stage write refuses parent swap without touching external sentinels",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const externalSettings = join(fixture.external, "settings.json");
    const externalTk = join(fixture.external, "tk");
    const preload = writeSwapSettingsParentBeforeStageWritePreload(fixture);
    writeFileSync(externalSettings, "original settings sentinel");
    writeFileSync(externalTk, "original tk sentinel");

    const result = runTickets(ticketEnableArgs(fixture, settings), {
      env: {
        HOME: fixture.home,
        TLH_TEST_SETTINGS_PARENT: fixture.agent,
        TLH_TEST_EXTERNAL: fixture.external,
      },
      nodeArgs: ["--import", preload],
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /settings lock was lost or replaced/i);
    assert.equal(readFileSync(externalSettings, "utf8"), "original settings sentinel");
    assert.equal(readFileSync(externalTk, "utf8"), "original tk sentinel");
  },
);

test(
  "settings stage write leaves normal Pi untouched on a parent swap",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const normalPiAgent = join(fixture.home, ".pi", "agent");
    const normalSettings = join(normalPiAgent, "settings.json");
    const normalTk = join(normalPiAgent, "tk");
    const preload = writeSwapSettingsParentBeforeStageWritePreload(fixture);
    mkdirSync(normalPiAgent, { recursive: true });
    writeFileSync(normalTk, "normal Pi tk sentinel");

    const result = runTickets(ticketEnableArgs(fixture, settings), {
      env: {
        HOME: fixture.home,
        TLH_TEST_SETTINGS_PARENT: fixture.agent,
        TLH_TEST_EXTERNAL: normalPiAgent,
      },
      nodeArgs: ["--import", preload],
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /settings lock was lost or replaced/i);
    assert.equal(existsSync(normalSettings), false);
    assert.equal(readFileSync(normalTk, "utf8"), "normal Pi tk sentinel");
    assert.deepEqual(readdirSync(normalPiAgent), ["tk"]);
  },
);

test(
  "settings backup write refuses parent swap before open without copying settings outside",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const externalSettings = join(fixture.external, "settings.json");
    const externalTk = join(fixture.external, "tk");
    const preload = writeSwapSettingsBackupParentBeforeOpenPreload(fixture);
    writeFileSync(settings, `{"secret":"do-not-leak","tlh":{"tickets":{"enabled":true}}}\n`);
    writeFileSync(externalSettings, "original settings sentinel");
    writeFileSync(externalTk, "original tk sentinel");

    const result = runTickets(ticketEnableArgs(fixture, settings), {
      env: {
        HOME: fixture.home,
        TLH_TEST_EXTERNAL: fixture.external,
      },
      nodeArgs: ["--import", preload],
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /settings lock was lost or replaced/i);
    assert.ok(readdirSync(fixture.external).some((entry) => entry.endsWith(".witness")));
    assert.equal(readFileSync(externalSettings, "utf8"), "original settings sentinel");
    assert.equal(readFileSync(externalTk, "utf8"), "original tk sentinel");
    for (const entry of readdirSync(fixture.external)) {
      assert.doesNotMatch(readFileSync(join(fixture.external, entry), "utf8"), /do-not-leak/);
    }
  },
);

test(
  "settings write refuses parent swap before intended directory realpath capture",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const settingsDir = join(fixture.agent, "settings-parent");
    const settings = join(settingsDir, "settings.json");
    const normalPiAgent = join(fixture.home, ".pi", "agent");
    const normalSettings = join(normalPiAgent, "settings.json");
    const normalTk = join(normalPiAgent, "tk");
    const preload = writeSwapSettingsParentBeforeRealpathPreload(fixture);
    mkdirSync(normalPiAgent, { recursive: true });
    writeFileSync(normalSettings, "normal Pi settings sentinel");
    writeFileSync(normalTk, "normal Pi tk sentinel");

    const result = runTickets(ticketEnableArgs(fixture, settings), {
      env: {
        HOME: fixture.home,
        TLH_TEST_SWAP_REALPATH_PATH: settingsDir,
        TLH_TEST_EXTERNAL: normalPiAgent,
      },
      nodeArgs: ["--import", preload],
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /intended settings directory|normal Pi config|symlinked/i);
    assert.equal(readFileSync(normalSettings, "utf8"), "normal Pi settings sentinel");
    assert.equal(readFileSync(normalTk, "utf8"), "normal Pi tk sentinel");
    assert.deepEqual(readdirSync(normalPiAgent).sort(), ["settings.json", "tk"]);
  },
);

test(
  "settings directory creation does not clean up a directory when parent revalidation fails",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const settingsDir = join(fixture.agent, "settings-parent");
    const settings = join(settingsDir, "settings.json");
    const normalPiAgent = join(fixture.home, ".pi", "agent");
    const normalSettings = join(normalPiAgent, "settings.json");
    const normalTk = join(normalPiAgent, "tk");
    const externalCreatedSettingsDir = join(normalPiAgent, "settings-parent");
    const preload = writeSwapParentBeforeMkdirPreload(fixture);
    mkdirSync(normalPiAgent, { recursive: true });
    writeFileSync(normalSettings, "normal Pi settings sentinel");
    writeFileSync(normalTk, "normal Pi tk sentinel");

    const result = runTickets(ticketEnableArgs(fixture, settings), {
      env: {
        HOME: fixture.home,
        TLH_TEST_SWAP_MKDIR_PATH: settingsDir,
        TLH_TEST_EXTERNAL: normalPiAgent,
      },
      nodeArgs: ["--import", preload],
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /outside the intended directory|symlinked/i);
    assert.equal(readFileSync(normalSettings, "utf8"), "normal Pi settings sentinel");
    assert.equal(readFileSync(normalTk, "utf8"), "normal Pi tk sentinel");
    assert.equal(statSync(externalCreatedSettingsDir).isDirectory(), true);
    assert.deepEqual(readdirSync(externalCreatedSettingsDir), []);
    assert.deepEqual(readdirSync(normalPiAgent).sort(), ["settings-parent", "settings.json", "tk"]);
  },
);

test(
  "settings directory creation does not remove external directory swapped after mkdir",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const settingsDir = join(fixture.agent, "settings-parent");
    const settings = join(settingsDir, "settings.json");
    const normalPiAgent = join(fixture.home, ".pi", "agent");
    const normalSettings = join(normalPiAgent, "settings.json");
    const normalTk = join(normalPiAgent, "tk");
    const externalSettingsDir = join(normalPiAgent, "settings-parent");
    const preload = writeSwapParentAfterMkdirPreload(fixture);
    mkdirSync(externalSettingsDir, { recursive: true });
    writeFileSync(normalSettings, "normal Pi settings sentinel");
    writeFileSync(normalTk, "normal Pi tk sentinel");

    const result = runTickets(ticketEnableArgs(fixture, settings), {
      env: {
        HOME: fixture.home,
        TLH_TEST_SWAP_MKDIR_PATH: settingsDir,
        TLH_TEST_EXTERNAL: normalPiAgent,
      },
      nodeArgs: ["--import", preload],
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /outside the intended directory|symlinked|normal Pi config/i);
    assert.equal(readFileSync(normalSettings, "utf8"), "normal Pi settings sentinel");
    assert.equal(readFileSync(normalTk, "utf8"), "normal Pi tk sentinel");
    assert.equal(statSync(externalSettingsDir).isDirectory(), true);
    assert.deepEqual(readdirSync(externalSettingsDir), []);
    assert.deepEqual(readdirSync(normalPiAgent).sort(), ["settings-parent", "settings.json", "tk"]);
  },
);

test(
  "settings writes create new settings with restrictive mode",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");

    const result = runTickets(ticketEnableArgs(fixture, settings), { env: { HOME: fixture.home } });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(statSync(settings).mode & 0o777, 0o600);
  },
);

test(
  "settings writes preserve existing settings and backup modes",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    writeFileSync(settings, `{"tlh":{"tickets":{"enabled":true}}}\n`);
    chmodSync(settings, 0o640);

    const result = runTickets(ticketEnableArgs(fixture, settings, ["--detail"]), {
      env: { HOME: fixture.home },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(statSync(settings).mode & 0o777, 0o640);
    const backups = readdirSync(fixture.agent).filter((entry) =>
      entry.startsWith("settings.json.backup-tlh-tickets-"),
    );
    assert.equal(backups.length, 1);
    assert.equal(statSync(join(fixture.agent, backups[0])).mode & 0o777, 0o640);
  },
);

test(
  "enable leaves read-only settings intact even when the directory is writable",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    writeFileSync(settings, "{}\n", { mode: 0o444 });
    const result = runTickets(ticketEnableArgs(fixture, settings), { env: { HOME: fixture.home } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /EACCES|permission denied/i);
    assert.equal(readFileSync(settings, "utf8"), "{}\n");
    assert.deepEqual(readdirSync(fixture.agent), ["settings.json"]);
  },
);

test("enable repairs malformed ticket fields without reporting a concurrent edit", () => {
  const fixture = tempFixture();
  const settings = join(fixture.agent, "settings.json");
  writeFileSync(
    settings,
    JSON.stringify({ tlh: { tickets: { enabled: {}, installedSha256: [] } } }),
  );
  const result = runTickets(ticketEnableArgs(fixture, settings), { env: { HOME: fixture.home } });
  assert.equal(result.status, 0, result.stderr);
  const { tickets } = JSON.parse(readFileSync(settings, "utf8")).tlh;
  assert.equal(tickets.enabled, true);
  assert.equal(tickets.installedSha256, undefined);
});

function saveDuringTkHelp(command, replacement) {
  const fixture = tempFixture();
  const settings = join(fixture.agent, "settings.json");
  const tk = join(fixture.external, "tk");
  const tickets = { enabled: false, installPath: tk, installPathSource: "user" };
  const initial = { editor: "old", tlh: { tickets } };
  const incoming = "\uFEFF" + JSON.stringify(replacement(initial)) + "\n";
  writeFileSync(settings, JSON.stringify(initial));
  writeFileSync(join(fixture.home, "incoming"), incoming);
  writeFileSync(
    tk,
    `#!/bin/sh
set -eu
test "$1" = help
echo help >> "$HOME/calls"
mkdir "$TLH_TEST_SETTINGS.lock"
cp "$HOME/incoming" "$TLH_TEST_SETTINGS"
rmdir "$TLH_TEST_SETTINGS.lock"
echo 'Usage: tk ticket'
`,
    { mode: 0o755 },
  );
  const result = runTickets(
    [
      command,
      "--settings",
      settings,
      "--agent-dir",
      fixture.agent,
      "--unsafe-test-ticket-source-url",
      "disabled",
      ...(command === "enable" ? ["--install-path", tk] : []),
    ],
    { env: { HOME: fixture.home, PATH: "/usr/bin:/bin", TLH_TEST_SETTINGS: settings } },
  );
  assert.equal(readFileSync(join(fixture.home, "calls"), "utf8"), "help\n");
  assert.equal(existsSync(`${settings}.lock`), false);
  return { fixture, settings, incoming, result };
}

for (const command of ["configure-install", "enable"]) {
  test(
    `${command} merges and backs up the Pi save that landed during tk help`,
    { skip: process.platform === "win32" },
    () => {
      const { fixture, settings, incoming, result } = saveDuringTkHelp(command, (initial) => ({
        ...initial,
        editor: "new",
        tlh: { tickets: { ...initial.tlh.tickets, custom: "kept" } },
      }));
      assert.equal(result.status, 0, result.stderr);
      const next = JSON.parse(incoming.slice(1));
      next.tlh.tickets.enabled = true;
      assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), next);
      const backups = readdirSync(fixture.agent).filter((entry) =>
        entry.startsWith("settings.json.backup-tlh-tickets-"),
      );
      assert.equal(backups.length, 1);
      assert.equal(readFileSync(join(fixture.agent, backups[0]), "utf8"), incoming);
    },
  );
}

test(
  "configure-install refuses to overwrite a new ticket choice made during tk help",
  { skip: process.platform === "win32" },
  () => {
    const { fixture, settings, incoming, result } = saveDuringTkHelp(
      "configure-install",
      (initial) => ({
        tlh: { tickets: { ...initial.tlh.tickets, installPath: "/new/tk" } },
      }),
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ticket settings changed.*retry/i);
    assert.equal(readFileSync(settings, "utf8"), incoming);
    assert.deepEqual(readdirSync(fixture.agent), ["settings.json"]);
  },
);

test(
  "enable refuses hard-linked settings without publishing a backup",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    writeFileSync(settings, "{}\n");
    linkSync(settings, join(fixture.external, "other"));
    const result = runTickets(ticketEnableArgs(fixture, settings), { env: { HOME: fixture.home } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /hard links/);
    assert.equal(readFileSync(settings, "utf8"), "{}\n");
    assert.deepEqual(readdirSync(fixture.agent), ["settings.json"]);
  },
);

test(
  "dry runs and status ignore a foreign settings lock, but enable respects it",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    writeFileSync(settings, "{}\n");
    mkdirSync(`${settings}.lock`);
    const options = { env: { HOME: fixture.home, PATH: "" } };
    for (const args of [
      ["status", "--settings", settings, "--agent-dir", fixture.agent],
      ticketEnableArgs(fixture, settings, ["--dry-run"]),
    ]) {
      const result = runTickets(args, options);
      assert.equal(result.status, 0, result.stderr);
    }
    const result = runTickets(ticketEnableArgs(fixture, settings), options);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /waiting for settings lock/);
    assert.equal(readFileSync(settings, "utf8"), "{}\n");
    assert.deepEqual(readdirSync(fixture.agent).sort(), ["settings.json", "settings.json.lock"]);
  },
);
