import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { makeTempDir } from "./install-stage1-test-helpers.mjs";
import {
  TLH_PINNED_PI_VERSION,
  escapeRegExp,
  runInstaller,
  safeInstallerPath,
  scrubInstallerEnv,
  linkRuntimePiToLibCli,
  seedRuntimeLock,
  writeFakeCommand,
  writeFakeNpmCiInstaller,
  writeFakePi,
  writeFakeTk,
  writeLoggingPi,
} from "./install-stage1-core-test-helpers.mjs";

// ---------------------------------------------------------------------------
// Lockfile-based install (staged npm ci) tests — tlha-e7lp
// ---------------------------------------------------------------------------

function setupLockfileInstall(t, label) {
  const root = makeTempDir(`tlh-install-lockfile-${label}-`);
  const homeDir = join(root, "home");
  const agentDir = join(root, "agent");
  const binDir = join(root, "bin");
  const fakebin = join(root, "fakebin");
  const packageDir = join(root, "package-source");
  const templateDir = join(root, "pi-template");
  const npmLog = join(root, "npm.log");
  const piLog = join(root, "pi.log");
  const runtimeDir = join(root, "runtime");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(homeDir, { recursive: true });
  mkdirSync(packageDir, { recursive: true });
  writeFakeCommand(fakebin, "git", "exit 0");
  writeFakeTk(fakebin);

  const env = scrubInstallerEnv({
    HOME: homeDir,
    PATH: safeInstallerPath(fakebin),
    TLH_PACKAGE_SOURCE: packageDir,
    TLH_SKIP_GNOSIS_INSTALL: "1",
  });
  function run(extraArgs = []) {
    const { status, stdout, stderr } = runInstaller(
      [...extraArgs, "--agent-dir", agentDir, "--bin-dir", binDir, "--no-settings", "--no-wrapper"],
      env,
    );
    return { status, output: `${stdout}\n${stderr}` };
  }

  return { agentDir, fakebin, templateDir, npmLog, piLog, runtimeDir, run };
}

function seedOwnedRuntime(runtimeDir, piLog) {
  writeLoggingPi(join(runtimeDir, "bin"), piLog, TLH_PINNED_PI_VERSION);
  const realRuntimeDir = realpathSync(runtimeDir);
  writeFileSync(
    join(runtimeDir, ".tlh-runtime-owned"),
    JSON.stringify({
      schemaVersion: 1,
      packageName: "@earendil-works/pi-coding-agent",
      runtimeAbsPath: realRuntimeDir,
      origin: "created",
    }),
    "utf8",
  );
}

const differentLock = '{"different":"lock"}';

function seedMismatchedRuntime(runtimeDir, piLog) {
  seedOwnedRuntime(runtimeDir, piLog);
  // A regular bin/pi would force repair on its own, even if the lock matched.
  linkRuntimePiToLibCli(runtimeDir);
  writeFileSync(join(runtimeDir, "lib", "package-lock.json"), differentLock);
  const piBin = join(runtimeDir, "bin", "pi");
  return { target: readlinkSync(piBin), bytes: readFileSync(piBin) };
}

function assertRuntimePreserved(runtimeDir, previousPi) {
  const piBin = join(runtimeDir, "bin", "pi");
  assert.equal(readlinkSync(piBin), previousPi.target);
  assert.deepEqual(readFileSync(piBin), previousPi.bytes);
  assert.equal(readFileSync(join(runtimeDir, "lib", "package-lock.json"), "utf8"), differentLock);
  assert.deepEqual(
    readdirSync(runtimeDir).filter((entry) => entry.startsWith(".tlh-runtime-staging-")),
    [],
    "staging dirs must be cleaned up on failure",
  );
}

test("lockfile install: fresh install creates bin/pi symlink and lib/package-lock.json", (t) => {
  const { fakebin, templateDir, npmLog, piLog, runtimeDir, run } = setupLockfileInstall(t, "fresh");
  writeLoggingPi(templateDir, piLog, TLH_PINNED_PI_VERSION);
  writeFakeNpmCiInstaller(fakebin, { npmLog, templatePiPath: join(templateDir, "pi") });

  const { status, output } = run();

  assert.equal(status, 0, output);
  // npm ci was called once.
  assert.deepEqual(readFileSync(npmLog, "utf8").trim().split(/\r?\n/).filter(Boolean), [
    "ci --ignore-scripts --no-audit --no-fund",
  ]);
  const piBin = join(runtimeDir, "bin", "pi");
  assert.ok(existsSync(piBin), "bin/pi must exist after fresh install");
  assert.equal(
    readlinkSync(piBin),
    "../lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  );
  // lib/package-lock.json must exist (came from staging dir via swap).
  assert.ok(
    existsSync(join(runtimeDir, "lib", "package-lock.json")),
    "lib/package-lock.json must exist after lockfile install",
  );
});

test("lockfile install: same version + differing lock triggers reinstall", (t) => {
  const { fakebin, templateDir, npmLog, piLog, runtimeDir, run } = setupLockfileInstall(
    t,
    "lock-mismatch",
  );
  seedMismatchedRuntime(runtimeDir, piLog);

  writeLoggingPi(templateDir, piLog, TLH_PINNED_PI_VERSION);
  writeFakeNpmCiInstaller(fakebin, { npmLog, templatePiPath: join(templateDir, "pi") });

  const { status, output } = run(["--verbose"]);

  assert.equal(status, 0, output);
  // npm ci must have been called (lock mismatch → reinstall).
  assert.ok(existsSync(npmLog), "npm must be called when lock differs");
  assert.deepEqual(
    readFileSync(npmLog, "utf8").trim().split(/\r?\n/).filter(Boolean),
    ["ci --ignore-scripts --no-audit --no-fund"],
    "npm ci must be called for lock mismatch",
  );
  assert.match(output, /runtime lock mismatch/);
  assert.match(
    output,
    new RegExp(`Pinning local Pi runtime to ${escapeRegExp(TLH_PINNED_PI_VERSION)}`),
    "output must mention pinning",
  );
});

test("lockfile install: global-layout runtime without lib/package-lock.json triggers reinstall", (t) => {
  const { fakebin, templateDir, npmLog, piLog, runtimeDir, run } = setupLockfileInstall(
    t,
    "old-layout",
  );
  // Legacy global installs have a regular bin/pi and no lib/package-lock.json.
  seedOwnedRuntime(runtimeDir, piLog);

  writeLoggingPi(templateDir, piLog, TLH_PINNED_PI_VERSION);
  writeFakeNpmCiInstaller(fakebin, { npmLog, templatePiPath: join(templateDir, "pi") });

  const { status, output } = run();

  assert.equal(status, 0, output);
  // npm ci must have been called (no lock file → reinstall).
  assert.ok(existsSync(npmLog), "npm must be called when lib/package-lock.json is absent");
  assert.deepEqual(
    readFileSync(npmLog, "utf8").trim().split(/\r?\n/).filter(Boolean),
    ["ci --ignore-scripts --no-audit --no-fund"],
    "npm ci must be called for old-layout runtime without lockfile",
  );
});

test("lockfile install: matching version + identical lock reuses without npm", (t) => {
  const { fakebin, npmLog, piLog, runtimeDir, run } = setupLockfileInstall(t, "reuse");
  seedOwnedRuntime(runtimeDir, piLog);
  seedRuntimeLock(runtimeDir, { linkPi: true });

  // npm exits 97 on any call — must NOT be invoked.
  writeFakeCommand(fakebin, "npm", `printf '%s\\n' "$*" >>"${npmLog}"\nexit 97`);

  const { status, output } = run();

  assert.equal(status, 0, output);
  // npm must NOT be called when version + lock match.
  assert.equal(
    existsSync(npmLog),
    false,
    "npm must not be called when version and lock file both match",
  );
});

test("lockfile install: failed npm ci leaves previous runtime intact and no staging dir", (t) => {
  const { fakebin, piLog, runtimeDir, run } = setupLockfileInstall(t, "npm-fail");
  const previousPi = seedMismatchedRuntime(runtimeDir, piLog);

  writeFakeCommand(fakebin, "npm", "printf 'npm ci failure\\n' >&2; exit 1");

  const { status, output } = run();

  assert.equal(status, 1, output);
  assert.match(output, /npm ci failure/);
  assert.match(output, /command failed: npm ci/);
  assertRuntimePreserved(runtimeDir, previousPi);
});

test("lockfile install: failed staged validation leaves previous runtime intact and no staging dir", (t) => {
  const { fakebin, templateDir, npmLog, piLog, runtimeDir, run } = setupLockfileInstall(
    t,
    "staged-validation-fail",
  );
  const previousPi = seedMismatchedRuntime(runtimeDir, piLog);

  // Template pi reports wrong version (0.80.7) — staged validation will fail.
  writeFakePi(
    templateDir,
    'if [[ "${1:-}" == "--version" ]]; then printf \'0.80.7\\n\'; exit 0; fi\nexit 0',
  );
  writeFakeNpmCiInstaller(fakebin, { npmLog, templatePiPath: join(templateDir, "pi") });

  const { status, output } = run();

  assert.equal(status, 1, output);
  assert.match(output, /0\.80\.7/, "error must mention the wrong version");
  assertRuntimePreserved(runtimeDir, previousPi);
});

test("lockfile install: migrated prefix with only TLH content is reconciled (swaps lib)", (t) => {
  const { agentDir, fakebin, templateDir, npmLog, piLog, runtimeDir, run } = setupLockfileInstall(
    t,
    "migrated-ok",
  );
  mkdirSync(join(agentDir, "tlh"), { recursive: true });
  // Old npm -g install layout: lib/node_modules has only TLH content, no package-lock.json.
  mkdirSync(join(runtimeDir, "bin"), { recursive: true });
  writeLoggingPi(join(runtimeDir, "bin"), piLog, TLH_PINNED_PI_VERSION);
  mkdirSync(join(runtimeDir, "lib", "node_modules", "@earendil-works", "pi-coding-agent"), {
    recursive: true,
  });
  mkdirSync(join(runtimeDir, "lib", "node_modules", ".bin"), { recursive: true });
  // No lib/package-lock.json → triggers reinstall.
  // Install-state carries piInstalledByTlh=true → migrated origin.
  writeFileSync(
    join(agentDir, "tlh", "install-state.json"),
    JSON.stringify({
      schemaVersion: 1,
      repo: "diegopetrucci/the-last-harness",
      piInstalledByTlh: true,
    }),
    "utf8",
  );

  writeLoggingPi(templateDir, piLog, TLH_PINNED_PI_VERSION);
  writeFakeNpmCiInstaller(fakebin, { npmLog, templatePiPath: join(templateDir, "pi") });

  const { status, output } = run();

  assert.equal(status, 0, output);
  // npm ci must have been called.
  assert.ok(existsSync(npmLog), "npm ci must be called for migrated prefix with TLH-only lib");
});

test("lockfile install: migrated prefix with foreign lib content refuses without changes", (t) => {
  const { agentDir, fakebin, templateDir, npmLog, piLog, runtimeDir, run } = setupLockfileInstall(
    t,
    "migrated-foreign",
  );
  mkdirSync(join(agentDir, "tlh"), { recursive: true });
  // Old npm -g install layout WITH a foreign package in lib/node_modules.
  mkdirSync(join(runtimeDir, "bin"), { recursive: true });
  writeLoggingPi(join(runtimeDir, "bin"), piLog, TLH_PINNED_PI_VERSION);
  mkdirSync(join(runtimeDir, "lib", "node_modules", "@earendil-works", "pi-coding-agent"), {
    recursive: true,
  });
  // Foreign package in node_modules.
  mkdirSync(join(runtimeDir, "lib", "node_modules", "some-foreign-tool"), { recursive: true });
  writeFileSync(
    join(runtimeDir, "lib", "node_modules", "some-foreign-tool", "index.js"),
    "// foreign content\n",
    "utf8",
  );
  // Install-state carries piInstalledByTlh=true → migrated origin.
  writeFileSync(
    join(agentDir, "tlh", "install-state.json"),
    JSON.stringify({
      schemaVersion: 1,
      repo: "diegopetrucci/the-last-harness",
      piInstalledByTlh: true,
    }),
    "utf8",
  );

  writeLoggingPi(templateDir, piLog, TLH_PINNED_PI_VERSION);
  writeFakeNpmCiInstaller(fakebin, { npmLog, templatePiPath: join(templateDir, "pi") });

  const { status, output } = run();

  // Must fail with an actionable message about content TLH does not own.
  assert.notEqual(status, 0, `expected failure on foreign lib content:\n${output}`);
  assert.match(output, /does not own/, "error must say entries TLH does not own");
  assert.match(output, /left.*unchanged/, "error must say prefix was left unchanged");
  assert.match(output, /some-foreign-tool/, "error must name the unrecognised entry");
  // Foreign content must be untouched.
  assert.ok(
    existsSync(join(runtimeDir, "lib", "node_modules", "some-foreign-tool", "index.js")),
    "foreign package content must be untouched",
  );
  // npm must NOT be called.
  assert.equal(existsSync(npmLog), false, "npm must not be called when foreign lib content exists");
});

test("lockfile install: dry-run prints planned actions and writes nothing", (t) => {
  const { fakebin, runtimeDir, run } = setupLockfileInstall(t, "dryrun");
  // npm exits 98 on any call — must NOT be invoked in dry-run.
  writeFakeCommand(fakebin, "npm", "printf 'npm must not run in dry-run\\n' >&2; exit 98");

  const { status, output } = run(["--dry-run"]);

  assert.equal(status, 0, output);
  // Dry-run must print the actual npm ci command (not the synthetic bash -c form).
  assert.match(
    output,
    /npm ci --ignore-scripts --no-audit --no-fund/,
    "dry-run must print exact npm ci command",
  );
  // The npm ci line must appear as a direct command (+ npm ci ...), not wrapped in bash -c.
  const npmCiLine = output.split(/\r?\n/).find((l) => l.includes("npm ci"));
  assert.ok(npmCiLine, "must find a line mentioning npm ci");
  assert.doesNotMatch(npmCiLine, /bash -c/, "npm ci must not appear inside a bash -c wrapper line");
  // Runtime dir must NOT have been created.
  assert.equal(existsSync(runtimeDir), false, "runtime dir must not be created in dry-run");
});

test("lockfile install: lib/ has no bin/ subdirectory after fresh install (Fix #2)", (t) => {
  const { fakebin, templateDir, npmLog, piLog, runtimeDir, run } = setupLockfileInstall(
    t,
    "no-lib-bin",
  );
  writeLoggingPi(templateDir, piLog, TLH_PINNED_PI_VERSION);
  writeFakeNpmCiInstaller(fakebin, { npmLog, templatePiPath: join(templateDir, "pi") });

  const { status, output } = run();

  assert.equal(status, 0, output);
  // bin/pi must exist at the runtime prefix level (not inside lib/).
  assert.ok(existsSync(join(runtimeDir, "bin", "pi")), "runtime bin/pi must exist");
  // lib/bin must NOT exist — it would mean the staged bin dir leaked into lib after swap.
  assert.equal(
    existsSync(join(runtimeDir, "lib", "bin")),
    false,
    "lib/bin must not exist after staged swap (staged bin dir must be removed before swap)",
  );
});

// ---------------------------------------------------------------------------
// Exact rendered text for pinnedPiInstallGuidance error messages — tlha-h20u
// ---------------------------------------------------------------------------

test("version error: required-version message has no leading capital in guidance fragment", (t) => {
  // When the staged pi reports a wrong version, the error must read:
  //   "Pi X.Y.Z is required (found A.B.C). Re-run the TLH installer … ."
  // where the guidance is capitalised as a standalone sentence (capital R, single period).
  // Specifically it must NOT contain ', or Re-run' (capital R) — that would indicate the
  // guidance was incorrectly embedded mid-sentence with its old capitalisation.
  const { fakebin, templateDir, npmLog, run } = setupLockfileInstall(t, "version-msg");
  // Template pi reports wrong version so staged validation fails.
  writeFakePi(
    templateDir,
    'if [[ "${1:-}" == "--version" ]]; then printf \'0.80.7\\n\'; exit 0; fi\nexit 0',
  );
  writeFakeNpmCiInstaller(fakebin, { npmLog, templatePiPath: join(templateDir, "pi") });

  const { status, output } = run();

  assert.notEqual(status, 0, `expected failure on wrong version:\n${output}`);
  // Exact required-version fragment (version numbers are deterministic).
  assert.ok(
    output.includes(
      `Pi ${TLH_PINNED_PI_VERSION} is required (found 0.80.7). Re-run the TLH installer (\`tlh update\` or the install.sh script) to provision the private runtime.`,
    ),
    `output must contain exact required-version message:\n${output}`,
  );
  // Must not contain the old mid-sentence capital in the guidance fragment.
  assert.ok(!output.includes(", or Re-run"), `must not contain ', or Re-run':\n${output}`);
});

test("version error: unparseable-version message has lowercase guidance fragment", (t) => {
  // When the staged pi prints non-semver output the error must read:
  //   "unable to parse Pi version from …: not-a-semver. … or re-run the TLH installer …."
  // The guidance must be lowercase (fragment embedded mid-sentence) ending with one period.
  const { fakebin, templateDir, npmLog, run } = setupLockfileInstall(t, "unparseable-msg");
  // Template pi prints non-semver output so the parse step fails.
  writeFakePi(
    templateDir,
    'if [[ "${1:-}" == "--version" ]]; then printf \'not-a-semver\\n\'; exit 0; fi\nexit 0',
  );
  writeFakeNpmCiInstaller(fakebin, { npmLog, templatePiPath: join(templateDir, "pi") });

  const { status, output } = run();

  assert.notEqual(status, 0, `expected failure on unparseable version:\n${output}`);
  // Must contain the unparseable-version prefix and the lowercase guidance fragment.
  assert.ok(
    output.includes("unable to parse Pi version from"),
    `output must mention 'unable to parse Pi version from':\n${output}`,
  );
  assert.ok(
    output.includes("not-a-semver"),
    `output must include the unparseable output:\n${output}`,
  );
  assert.ok(
    output.includes(
      `or re-run the TLH installer (\`tlh update\` or the install.sh script) to provision the private runtime.`,
    ),
    `output must contain lowercase guidance fragment ending with single period:\n${output}`,
  );
  // Must not contain the old capitalised guidance fragment in mid-sentence position.
  assert.ok(!output.includes(", or Re-run"), `must not contain ', or Re-run':\n${output}`);
});
