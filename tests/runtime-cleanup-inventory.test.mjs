import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { RUNTIME_OWNED_TOPLEVEL } from "../scripts/tlh-install.mjs";
import {
  RUNTIME_MARKER_FILENAME,
  RUNTIME_STAGING_DIR_PREFIX,
  RUNTIME_PREVIOUS_DIR_PREFIX,
  RUNTIME_FAILED_DIR_PREFIX,
  RUNTIME_INSTALL_LOCK_NAME,
  RUNTIME_INSTALL_LOCK_RECLAIM_NAME,
} from "../scripts/lib/tlh-install-runtime.mjs";

test("the standalone uninstaller guards locks and only removes runtime files and staging entries", () => {
  const shell = readFileSync(new URL("../uninstall.sh", import.meta.url), "utf8");
  assert.ok(shell.includes('RUNTIME_MARKER_FILENAME="' + RUNTIME_MARKER_FILENAME + '"'));
  // Locks must block removal, even when the path is a dangling symlink.
  for (const lock of [RUNTIME_INSTALL_LOCK_NAME, RUNTIME_INSTALL_LOCK_RECLAIM_NAME]) {
    assert.ok(shell.includes('-e "${RUNTIME_DIR}/' + lock + '"'));
    assert.ok(shell.includes('-L "${RUNTIME_DIR}/' + lock + '"'));
  }
  const rules = shell.split('case "${_runtime_basename}" in')[1].split("esac")[0];
  const allowed = [...rules.matchAll(/^\s+([^#\s][^\n)]*)\) ;;/gm)].flatMap(([, alternatives]) =>
    alternatives.split("|"),
  );
  const names = allowed.map((name) =>
    name === '"${RUNTIME_MARKER_FILENAME}"' ? RUNTIME_MARKER_FILENAME : name,
  );
  assert.deepEqual(
    new Set(names),
    new Set([
      ...RUNTIME_OWNED_TOPLEVEL,
      ...[RUNTIME_STAGING_DIR_PREFIX, RUNTIME_PREVIOUS_DIR_PREFIX, RUNTIME_FAILED_DIR_PREFIX].map(
        (prefix) => prefix + "*",
      ),
    ]),
  );
});
