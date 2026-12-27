import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeSafeProfileFile } from "../scripts/lib/tlh-safe-profile-write.mjs";
import {
  safeProfileFileTarget,
  pathIsProtectedPiConfig,
} from "../scripts/lib/tlh-install-paths.mjs";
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

test("profile copy and write guard the same destinations before replacement", (t) => {
  const homeDir = makeTempDir("tlh-destinations-", t);
  const agentDir = join(homeDir, "agent");
  const nested = join(agentDir, "nested");
  const foreign = join(homeDir, "other");
  mkdirSync(nested, { recursive: true });
  writeFileSync(foreign, "original");
  symlinkSync(homeDir, join(agentDir, "alias"), "dir");
  symlinkSync(foreign, join(nested, "link"));
  mkdirSync(join(nested, "directory"));
  const config = { agentDir };
  const options = { homeDir };
  const copyTarget = (path) => safeProfileFileTarget(config, path, "fixture", options);
  const write = (path) => writeSafeProfileFile(config, path, "new", "fixture", options);
  for (const path of ["../other", "alias/other", "nested/link", "nested/directory"]) {
    for (const operation of [copyTarget, write])
      assert.throws(() => operation(path), /refusing|unsafe|symlink|non-file/i);
  }
  assert.equal(readFileSync(foreign, "utf8"), "original");
  assert.equal(copyTarget("nested/file"), write("nested/file"));
  assert.equal(readFileSync(join(nested, "file"), "utf8"), "new");
});
