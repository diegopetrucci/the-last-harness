import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { repoRoot } from "../scripts/run-test-tmpdir-guard.mjs";
import { makeTempDir } from "./test-fixture-helpers.mjs";

const lockProfile = `
  import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
  import { homedir, tmpdir } from "node:os";
  import { join } from "node:path";
  import test, { after } from "node:test";
  function lockProfile() {
    const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
    mkdirSync(join(agentDir, "settings.json.lock"));
    rmdirSync(join(agentDir, "settings.json.lock"));
  }
`;

function runTestFile(t, source) {
  const dir = makeTempDir("tlh-decoy-home-test-", t);
  const callerProfiles = [join(dir, ".pi", "agent"), join(dir, "tlh-profile")];
  for (const path of callerProfiles) mkdirSync(path, { recursive: true });
  const dates = () => callerProfiles.map((path) => statSync(path, { bigint: true }).mtimeNs);
  const before = dates();
  const file = join(dir, "example.test.mjs");
  writeFileSync(file, `${lockProfile}\n${source}`);
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    PI_CODING_AGENT_DIR: callerProfiles[1],
  };
  delete env.NODE_TEST_CONTEXT;
  const runner = `
    const { runWithTmpdirGuard } = await import("./scripts/run-test-tmpdir-guard.mjs");
    process.exitCode = await runWithTmpdirGuard({
      dot: true,
      testFiles: [${JSON.stringify(file)}],
      skipSubagentSuites: true,
    });
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", runner], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
  });
  assert.deepEqual(dates(), before, "the caller's profiles must stay untouched");
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

for (const [when, body] of [
  ["in a test", "lockProfile();"],
  ["after its last test", "setTimeout(lockProfile, 50);"],
  ...["settings.json", "models-store.json"].map((name) => [
    `by overwriting ${name} in place`,
    `writeFileSync(join(homedir(), ".pi", "agent", "${name}"), '{"changed":true}');`,
  ]),
]) {
  test(`the runner names a test file that uses the default Pi profile ${when}`, (t) => {
    const { status, output } = runTestFile(t, `test("forgets its profile", () => { ${body} });`);
    assert.equal(status, 1, output);
    assert.match(output, /example\.test\.mjs-used-the-default-pi-profile/);
  });
}

test("the runner accepts a test file that sets its own profile", (t) => {
  const { status, output } = runTestFile(
    t,
    `process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "own-profile-"));
     after(() => rmSync(process.env.PI_CODING_AGENT_DIR, { recursive: true }));
     test("uses its own profile", lockProfile);`,
  );
  assert.equal(status, 0, output);
});
