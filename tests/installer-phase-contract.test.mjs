import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./test-fixture-helpers.mjs";
import { parseArgs } from "../scripts/tlh-install.mjs";

function compareDryRun(t, ref, args) {
  const home = makeTempDir("tlh-stage-contract-", t);
  const script = join(home, "install.sh");
  copyFileSync(new URL("../install.sh", import.meta.url), script);
  const options = {
    encoding: "utf8",
    env: { HOME: home, PATH: process.env.PATH, TLH_REF: ref, HERDR_APP_HOME: join(home, "herdr") },
  };
  const preview = execFileSync("bash", [script, "--dry-run", ...args], { ...options, cwd: home });
  assert.match(preview, /no-stage1/);
  const source =
    'import {parseArgs,buildInstallConfig} from "./scripts/tlh-install.mjs"; const config=buildInstallConfig(parseArgs(process.argv.slice(1))); console.log(JSON.stringify([config.agentDir,config.binDir,config.wrapperName,config.packageSource]));';
  const [profile, bin, wrapper, sourceName] = JSON.parse(
    execFileSync(
      process.execPath,
      ["--input-type=module", "-e", source, "--", "--dry-run", ...args],
      options,
    ),
  );
  assert.ok(preview.includes("Isolated profile: " + profile + "\n"), preview);
  assert.ok(preview.includes("Wrapper path would be: " + join(bin, wrapper) + "\n"), preview);
  assert.ok(preview.includes("Package source: " + sourceName + "\n"), preview);
}
test("offline bootstrap and installer select the same main and tagged profiles", (t) => {
  for (const ref of ["main", "v1.2.3"]) compareDryRun(t, ref, []);
});

test("offline preview joins the wrapper name to a root bin directory just once", (t) => {
  compareDryRun(t, "main", ["--bin-dir", "/"]);
});

test("offline preview and installer require a boolean Pi ownership flag", (t) => {
  const home = makeTempDir("tlh-ownership-preview-", t);
  const script = join(home, "install.sh");
  copyFileSync(new URL("../install.sh", import.meta.url), script);
  const env = { HOME: home, PATH: process.env.PATH };
  for (const value of ["TrUe", "FALSE", "invalid", ""]) {
    for (const args of [["--pi-installed-by-tlh", value], [`--pi-installed-by-tlh=${value}`]]) {
      const preview = spawnSync("bash", [script, "--dry-run", ...args], {
        cwd: home,
        env,
        encoding: "utf8",
      });
      if (value === "invalid" || !value) {
        const error = value
          ? /--pi-installed-by-tlh must be true or false/
          : /--pi-installed-by-tlh requires a value/;
        assert.throws(() => parseArgs(args, env), error);
        assert.notEqual(preview.status, 0);
        assert.match(preview.stderr, error);
      } else {
        assert.equal(preview.status, 0, preview.stderr);
        assert.match(preview.stdout, /no-stage1/);
        assert.equal(parseArgs(args, env).piInstalledByTlhOverride, value === "TrUe");
      }
    }
  }
});

test("bootstrap and stage one accept split and equals forms for explicit targets", (t) => {
  const dir = makeTempDir("tlh-explicit-paths-", t);
  const flags = {
    "--agent-dir": join(dir, "custom profile"),
    "--bin-dir": join(dir, "commands"),
    "--wrapper-name": "tlh-test",
  };
  compareDryRun(t, "main", Object.entries(flags).flat());
  compareDryRun(
    t,
    "main",
    Object.entries(flags).map(([k, v]) => k + "=" + v),
  );
});
