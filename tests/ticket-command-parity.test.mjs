import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./test-fixture-helpers.mjs";
import { findValidTlhTicketCommand } from "../extensions/the-last-harness/tickets.js";
test("ticket discovery skips invalid configured help before using the managed fallback", (t) => {
  const dir = makeTempDir("tlh-tk-parity-", t);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const managed = join(bin, "tk"),
    configured = join(dir, "tk");
  const settings = { tlh: { tickets: { enabled: true, installPath: configured } } };
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
  const valid = "#!/bin/sh\necho 'Usage: tk ticket'\n";
  writeFileSync(managed, valid, { mode: 0o755 });
  for (const [text, expected] of [
    ["#!/bin/sh\necho 'Usage: tk'\n", managed],
    [valid, configured],
  ]) {
    writeFileSync(configured, text, { mode: 0o755 });
    const status = execFileSync(
      process.execPath,
      ["scripts/tlh-tickets.mjs", "status", "--agent-dir", dir],
      { encoding: "utf8" },
    );
    assert.ok(status.includes(`command: ${expected}\n`), status);
    assert.equal(findValidTlhTicketCommand(settings, dir), expected);
  }
});
