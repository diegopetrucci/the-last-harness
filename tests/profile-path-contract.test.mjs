import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createJiti } from "jiti";
import { writeSafeProfileFile } from "../scripts/lib/tlh-safe-profile-write.mjs";
import {
  safeProfileFileTarget,
  pathIsProtectedPiConfig,
} from "../scripts/lib/tlh-install-paths.mjs";
import { pathIsInNormalPiConfig } from "../scripts/lib/tlh-install-utils.mjs";
import { makeTempDir, withEnv } from "./test-fixture-helpers.mjs";

const { assertSafeTlhSettingsPath, tlhSettingsPathForWrite, tlhStartupStatePath } =
  await createJiti(import.meta.url).import("../extensions/the-last-harness/profile-state.ts");

test("installer and runtime protect normal Pi and descendants of a symlinked agent", async (t) => {
  const homeDir = makeTempDir("tlh-protected-", t);
  const pi = join(homeDir, ".pi");
  const external = join(homeDir, "external");
  mkdirSync(pi);
  mkdirSync(join(external, "nested"), { recursive: true });
  symlinkSync(external, join(pi, "agent"), "dir");
  symlinkSync(pi, join(homeDir, "alias"), "dir");
  for (const [agentDir, protectedPath] of [
    [external, true],
    [join(external, "nested"), true],
    [join(pi, "agent", "nested"), true],
    [pi, true],
    [join(homeDir, "alias", "other"), true],
    [join(homeDir, ".pi-other"), false],
    [join(homeDir, "external2"), false],
    [join(homeDir, ".the-last-harness"), false],
  ]) {
    for (const guard of [pathIsInNormalPiConfig, pathIsProtectedPiConfig]) {
      assert.equal(guard(agentDir, { homeDir }), protectedPath, agentDir);
      assert.equal(guard(join(agentDir, "settings.json"), { homeDir }), protectedPath, agentDir);
    }
    await withEnv({ HOME: homeDir, PI_CODING_AGENT_DIR: agentDir }, () => {
      const settings = join(agentDir, "settings.json");
      if (protectedPath) {
        assert.equal(tlhSettingsPathForWrite(), undefined, agentDir);
        assert.equal(tlhStartupStatePath(), undefined, agentDir);
        assert.throws(() => assertSafeTlhSettingsPath(settings), /normal Pi config/, agentDir);
      } else {
        assert.equal(tlhSettingsPathForWrite(), settings);
        assert.equal(tlhStartupStatePath(), join(agentDir, "tlh", "startup-state.json"));
        assertSafeTlhSettingsPath(settings);
      }
    });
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
