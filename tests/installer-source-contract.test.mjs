import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { DEFAULT_REPO } from "../scripts/lib/tlh-install-utils.mjs";
import { TLH_REPO } from "../extensions/the-last-harness/constants.js";
test("installer, bootstrap and runtime agree on the default repository", () => {
  const read = (name) => readFileSync(new URL("../" + name, import.meta.url), "utf8");
  const repo = new URL(JSON.parse(read("package.json")).homepage).pathname
    .slice(1)
    .replace(/\/$/, "");
  assert.equal(DEFAULT_REPO, repo);
  assert.equal(TLH_REPO, repo);
  assert.ok(
    JSON.parse(read("config/settings.defaults.json")).packages.includes("git:github.com/" + repo),
  );
  assert.ok(read("install.sh").includes("TLH_REPO:-" + repo + "}"));
});
