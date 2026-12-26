import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { pathIsProtectedPiConfig } from "../scripts/lib/tlh-install-paths.mjs";
import { pathIsInNormalPiConfig } from "../scripts/lib/tlh-install-utils.mjs";
import { makeTempDir } from "./test-fixture-helpers.mjs";

test("both installer guards protect normal Pi and the physical agent root behind a symlink", (t) => {
  const homeDir = makeTempDir("tlh-protected-", t);
  const pi = join(homeDir, ".pi");
  const external = join(homeDir, "external");
  mkdirSync(pi);
  mkdirSync(external);
  symlinkSync(external, join(pi, "agent"), "dir");
  symlinkSync(pi, join(homeDir, "alias"), "dir");
  for (const guard of [pathIsInNormalPiConfig, pathIsProtectedPiConfig]) {
    for (const path of [
      pi,
      external,
      join(external, "settings.json"),
      join(pi, "agent", "settings.json"),
      join(homeDir, "alias", "other"),
    ]) {
      assert.equal(guard(path, { homeDir }), true, path);
    }
    for (const name of [".pi-other", "external2", ".the-last-harness"])
      assert.equal(guard(join(homeDir, name), { homeDir }), false);
  }
});
