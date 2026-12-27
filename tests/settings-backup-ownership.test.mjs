import assert from "node:assert/strict";
import { test } from "node:test";
import {
  backupPathWithTimestamp,
  isTlhOwnedBackupFilename,
} from "../scripts/lib/tlh-install-utils.mjs";
test("backup writers and retention agree on known names without claiming other markers", () => {
  for (const marker of ["", "before-install", "tlh-defaults", "tlh-tickets"]) {
    for (const includeMilliseconds of [true, false]) {
      const path = backupPathWithTimestamp("settings.json", { marker, includeMilliseconds });
      assert.ok(isTlhOwnedBackupFilename(path, "settings.json"), path);
      assert.ok(!isTlhOwnedBackupFilename(path, "keybindings.json"));
    }
  }
  for (const marker of ["personal", "tlh-gnosis"])
    assert.ok(
      !isTlhOwnedBackupFilename(
        backupPathWithTimestamp("settings.json", { marker }),
        "settings.json",
      ),
    );
});
