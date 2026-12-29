import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import test, { after } from "node:test";

import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { getNativeHostInfo } from "glimpseui";

import { installManagedGitCheckout } from "../scripts/lib/tlh-install-git.mjs";
import {
  extensionRefreshHasNoWork,
  saveConfiguredPackageSource,
} from "../scripts/lib/tlh-install-npm.mjs";
import { directoryDigest } from "../scripts/lib/tlh-install-utils.mjs";
import { buildInstallConfig, installHarnessPackage, parseArgs } from "../scripts/tlh-install.mjs";
import { gitCheckoutIo, runCommand } from "./install-git-test-helpers.mjs";
import { scrubInstallerEnv, writeFakePi } from "./install-stage1-core-test-helpers.mjs";

const HELPER = "node_modules/glimpseui/src/glimpse";
const MOVE_STEP_RE = /(fetch) origin|(reset) --hard [0-9a-f]{40}$|(clean) -fdx/;

function writeFile(root, path, content) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function lockedPackages(targetDir) {
  const lock = JSON.parse(readFileSync(join(targetDir, "package-lock.json"), "utf8"));
  return Object.entries(lock.packages)
    .filter(([path, { dev }]) => path !== "" && !dev)
    .map(([path, { version }]) => [`${path}/package.json`, `{"v":"${version}"}`]);
}

/** An origin with releases, a profile to install them in, and a stand-in for Pi. */
function openFixture(root) {
  const originDir = join(root, "origin");
  const agentDir = join(root, "agent");
  const targetDir = join(agentDir, "git", "github.com", "owner", "repo");
  const git = (dir, ...args) => runCommand("git", ["-C", dir, ...args]);

  const fixture = {
    root,
    originDir,
    agentDir,
    targetDir,
    git,
    piRuns: [],
    tlhRepairs: 0,
    buildTools: true,
    piMarkerPath: join(dirname(targetDir), ".repo.pi-update-incomplete"),
    recordPath: join(targetDir, ".git", "tlh-npm-install-complete.json"),

    publish(version, { manifest = {}, runtime = {}, files = {} } = {}) {
      const dependencies = { glimpseui: "1.0.0", plain: "1.0.0" };
      const packages = {
        "": { version, dependencies, devDependencies: { tool: version } },
        "node_modules/glimpseui": { version: "1.0.0" },
        "node_modules/plain": { version: "1.0.0", ...runtime },
        "node_modules/tool": { version, dev: true },
      };
      const contents = {
        ".gitignore": "node_modules/\n*.log\n",
        "package.json": JSON.stringify({ name: "test", version, dependencies, ...manifest }),
        "package-lock.json": JSON.stringify({ version, packages }),
        "source.txt": `source of ${version}\n`,
        ...files,
      };
      for (const [path, content] of Object.entries(contents)) writeFile(originDir, path, content);
      git(originDir, "add", ".");
      git(originDir, "commit", "--quiet", "-m", version);
      git(originDir, "tag", `v${version}`);
    },

    pi(ref) {
      fixture.piRuns.push(ref);
      if (!existsSync(targetDir)) runCommand("git", ["clone", "--quiet", originDir, targetDir]);
      git(targetDir, "fetch", "--quiet", "origin", ref);
      const sameHead =
        git(targetDir, "rev-parse", "HEAD") === git(targetDir, "rev-parse", "FETCH_HEAD^{commit}");
      const installed = existsSync(join(targetDir, "node_modules"));
      const rebuild = !sameHead || !installed || existsSync(fixture.piMarkerPath);
      if (rebuild) {
        writeFileSync(fixture.piMarkerPath, "");
        git(targetDir, "reset", "--quiet", "--hard", "FETCH_HEAD^{commit}");
        git(targetDir, "clean", "--quiet", "-fdx");
        if (fixture.buildTools) writeFile(targetDir, HELPER, "native helper");
      }
      for (const [path, content] of lockedPackages(targetDir)) {
        if (!existsSync(join(targetDir, path))) writeFile(targetDir, path, content);
      }
      rmSync(fixture.piMarkerPath, { force: true });
    },

    /**
     * Installs a release and returns the steps in which TLH itself moved the checkout, starred when
     * Pi would find its marker and rebuild the checkout after a kill at that point.
     */
    install(ref, { config, options, onStep, runPi = () => fixture.pi(ref) } = {}) {
      const steps = [];
      const io = gitCheckoutIo([]);
      installManagedGitCheckout(
        { agentDir, ...config },
        {
          targetDir,
          repo: originDir,
          label: "test checkout",
          missingMessage: "missing checkout",
          releaseRef: ref,
          mayReuse: true,
          ...options,
        },
        runPi,
        {
          ...io,
          runCommand(ioConfig, args, commandOptions) {
            const step = MOVE_STEP_RE.exec(args.join(" "))?.slice(1).find(Boolean);
            if (step) {
              steps.push(existsSync(fixture.piMarkerPath) ? `${step}*` : step);
              onStep?.(step);
            }
            io.runCommand(ioConfig, args, commandOptions);
          },
          runInDir(_config, dir) {
            fixture.tlhRepairs += 1;
            for (const [path, content] of lockedPackages(dir)) writeFile(dir, path, content);
          },
        },
      );
      return steps;
    },

    editRecord(edit) {
      const record = JSON.parse(readFileSync(fixture.recordPath, "utf8"));
      writeFileSync(fixture.recordPath, JSON.stringify(edit(record)));
    },
  };
  return fixture;
}

let template;
after(() => {
  if (template) rmSync(template.root, { recursive: true, force: true });
});

/** v1.0.0 and v1.1.0, which lock the same runtime dependencies. */
function createTemplate() {
  const fixture = openFixture(mkdtempSync(join(tmpdir(), "tlh-release-reuse-template-")));
  const { originDir, agentDir, git } = fixture;
  mkdirSync(agentDir);
  runCommand("git", ["init", "--quiet", "--template=", originDir]);
  git(originDir, "config", "user.email", "tests@example.com");
  git(originDir, "config", "user.name", "TLH Tests");
  git(originDir, "config", "commit.gpgsign", "false");
  git(originDir, "config", "tag.gpgsign", "false");
  fixture.publish("1.0.0");
  fixture.publish("1.1.0");
  fixture.install("v1.0.0");
  return fixture;
}

function createReleases(t, { installed = true } = {}) {
  template ??= createTemplate();
  const root = mkdtempSync(join(tmpdir(), "tlh-release-reuse-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(template.root, root, { recursive: true });
  const fixture = openFixture(root);
  if (installed) {
    fixture.git(fixture.targetDir, "remote", "set-url", "origin", fixture.originDir);
  } else {
    rmSync(join(fixture.agentDir, "git"), { recursive: true });
  }
  return fixture;
}

function assertInstalled({ targetDir, git, piMarkerPath }, ref) {
  assert.equal(git(targetDir, "rev-parse", "HEAD"), git(targetDir, "rev-parse", "FETCH_HEAD"));
  assert.equal(
    readFileSync(join(targetDir, "source.txt"), "utf8"),
    `source of ${ref.slice(1)}\n`,
    "the checkout has the files of the release",
  );
  for (const [path, content] of lockedPackages(targetDir)) {
    assert.equal(readFileSync(join(targetDir, path), "utf8"), content, `${path} is what Pi built`);
  }
  assert.equal(git(targetDir, "status", "--porcelain", "--ignored"), "!! node_modules/");
  assert.equal(existsSync(piMarkerPath), false);
}

test("a release that is already installed needs neither Pi nor a download", (t) => {
  const fixture = createReleases(t, { installed: false });
  assert.deepEqual(fixture.install("v1.0.0"), []);
  assert.deepEqual(fixture.piRuns, ["v1.0.0"]);

  assert.deepEqual(fixture.install("v1.0.0"), []);
  assert.deepEqual(fixture.install("v1.0.0"), []);
  assert.deepEqual(fixture.piRuns, ["v1.0.0"]);
  assert.equal(fixture.tlhRepairs, 0);
  assertInstalled(fixture, "v1.0.0");
});

test("releases that lock the same dependencies share node_modules and skip Pi", (t) => {
  const fixture = createReleases(t);
  fixture.publish("1.2.0", { manifest: { scripts: { build: "changed" } } });
  writeFile(fixture.targetDir, "left-over.log", "Pi would remove this ignored file");
  writeFile(fixture.targetDir, "left-over/file.txt", "and this untracked one");

  for (const ref of ["v1.1.0", "v1.2.0"]) {
    assert.deepEqual(fixture.install(ref), ["fetch", "reset*", "clean*"], ref);
    assertInstalled(fixture, ref);
    assert.deepEqual(fixture.install(ref), [], `${ref} again`);
  }
  assert.deepEqual(fixture.piRuns, []);
  assert.equal(fixture.tlhRepairs, 0);
  assert.equal(readFileSync(join(fixture.targetDir, HELPER), "utf8"), "native helper");
});

const DOUBTS = {
  "the record of an older TLH version": {
    ref: "v1.0.0",
    prepare: ({ editRecord }) =>
      editRecord((record) => ({ ...record, release: undefined, dependencyTree: undefined })),
  },
  "an unreadable record": {
    ref: "v1.0.0",
    tlhRepairs: 1,
    prepare: ({ recordPath }) => writeFileSync(recordPath, "{"),
  },
  "a record for another commit": {
    ref: "v1.0.0",
    tlhRepairs: 1,
    prepare: ({ editRecord }) => editRecord((record) => ({ ...record, head: "0".repeat(40) })),
  },
  "a record that names a release the checkout does not have": {
    ref: "v1.1.0",
    prepare: ({ editRecord }) => editRecord((record) => ({ ...record, release: "v1.1.0" })),
  },
  "a record without a digest": {
    ref: "v1.1.0",
    prepare: ({ editRecord }) => editRecord((record) => ({ ...record, dependencyTree: undefined })),
  },
  "a Pi update that did not finish": {
    ref: "v1.0.0",
    prepare: ({ piMarkerPath }) => writeFileSync(piMarkerPath, ""),
  },
  "a move that was killed after git reset": {
    ref: "v1.1.0",
    tlhRepairs: 1,
    prepare({ git, targetDir, piMarkerPath }) {
      writeFileSync(piMarkerPath, "");
      git(targetDir, "fetch", "--quiet", "origin", "v1.1.0");
      git(targetDir, "reset", "--quiet", "--hard", "FETCH_HEAD");
    },
  },
  "a configured npm command": {
    ref: "v1.0.0",
    tlhRepairs: 1,
    install: { config: { npmCommand: ["npm"] } },
  },
  "an install that must run Pi": { ref: "v1.0.0", install: { options: { mayReuse: false } } },
  "an install of something other than a release": {
    ref: "v1.0.0",
    install: { options: { releaseRef: undefined } },
  },
  "a missing direct dependency": {
    ref: "v1.0.0",
    prepare: ({ targetDir }) =>
      rmSync(join(targetDir, "node_modules", "plain"), { recursive: true, force: true }),
  },
  "a changed file in node_modules": {
    ref: "v1.1.0",
    prepare: ({ targetDir }) =>
      writeFile(targetDir, "node_modules/plain/package.json", '{"v":"1.0.1"}'),
  },
  "an extra file in node_modules": {
    ref: "v1.1.0",
    prepare: ({ targetDir }) => writeFile(targetDir, "node_modules/plain/extra.js", ""),
  },
  "a renamed file in node_modules": {
    ref: "v1.1.0",
    prepare({ targetDir }) {
      const file = join(targetDir, "node_modules", "plain", "package.json");
      renameSync(file, `${file}c`);
    },
  },
  "a changed file mode in node_modules": {
    ref: "v1.1.0",
    prepare: ({ targetDir }) => chmodSync(join(targetDir, HELPER), 0o755),
  },
  "a changed mode of node_modules itself": {
    ref: "v1.1.0",
    prepare({ targetDir }) {
      const dir = join(targetDir, "node_modules");
      const before = statSync(dir).mode & 0o777;
      // With umask 0077 the fixture already starts at 0700.
      chmodSync(dir, before === 0o700 ? 0o750 : 0o700);
      assert.notEqual(statSync(dir).mode & 0o777, before);
    },
  },
  "a node_modules that is a link": {
    ref: "v1.1.0",
    prepare({ root, targetDir }) {
      renameSync(join(targetDir, "node_modules"), join(root, "moved"));
      symlinkSync(join(root, "moved"), join(targetDir, "node_modules"));
    },
  },
  "a link to an unchanged copy of a file": {
    ref: "v1.1.0",
    prepare({ root, targetDir }) {
      const file = join(targetDir, "node_modules", "plain", "package.json");
      renameSync(file, join(root, "copy.json"));
      symlinkSync(join(root, "copy.json"), file);
    },
  },
  "a link to an unchanged copy of a package": {
    ref: "v1.1.0",
    prepare({ root, targetDir }) {
      const packageDir = join(targetDir, "node_modules", "plain");
      cpSync(packageDir, join(root, "copy"), { recursive: true });
      rmSync(packageDir, { recursive: true });
      symlinkSync(join(root, "copy"), packageDir);
    },
  },
};

for (const [doubt, { ref, prepare, install, tlhRepairs = 0 }] of Object.entries(DOUBTS)) {
  test(`Pi does the whole install after ${doubt}`, (t) => {
    const fixture = createReleases(t);
    prepare?.(fixture);
    fixture.install(ref, install);
    assert.deepEqual(fixture.piRuns, [ref]);
    assert.equal(fixture.tlhRepairs, tlhRepairs, "Pi leaves this much for TLH to repair");
    assertInstalled(fixture, ref);
  });
}

test("Pi does the whole install after an upgrade of Node", (t) => {
  const fixture = createReleases(t);
  const versions = Object.getOwnPropertyDescriptor(process, "versions");
  t.after(() => Object.defineProperty(process, "versions", versions));
  Object.defineProperty(process, "versions", {
    ...versions,
    value: { ...versions.value, modules: "0" },
  });
  fixture.install("v1.1.0");
  assert.deepEqual(fixture.piRuns, ["v1.1.0"]);
  assertInstalled(fixture, "v1.1.0");
});

test("a dependency that is staged in the checkout survives the update", (t) => {
  const fixture = createReleases(t);
  fixture.git(fixture.targetDir, "add", "--force", HELPER);
  fixture.install("v1.1.0");
  assert.deepEqual(fixture.piRuns, ["v1.1.0"]);
  assert.equal(existsSync(join(fixture.targetDir, HELPER)), true);
});

test("ignored files stay when another release has the commit that is installed", (t) => {
  const fixture = createReleases(t);
  fixture.editRecord((record) => ({ ...record, release: "v0.9.0" }));
  writeFile(fixture.targetDir, "notes.log", "mine");
  assert.deepEqual(fixture.install("v1.0.0"), ["fetch"]);
  assert.deepEqual(fixture.piRuns, ["v1.0.0"]);
  assert.equal(readFileSync(join(fixture.targetDir, "notes.log"), "utf8"), "mine");

  fixture.install("v1.1.0");
  assert.deepEqual(fixture.piRuns, ["v1.0.0"], "the record of the dependencies is still good");
});

test("dependencies that a custom npm command built are not kept for the next release", (t) => {
  const fixture = createReleases(t, { installed: false });
  fixture.install("v1.0.0", { config: { npmCommand: ["npm", "--no-bin-links"] } });
  fixture.install("v1.1.0");
  assert.deepEqual(fixture.piRuns, ["v1.0.0", "v1.1.0"]);
});

test("the digest of a directory does not depend on what its links point to", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tlh-release-reuse-digest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFile(root, "inside/dir/file.txt", "inside");
  writeFile(root, "outside/file.txt", "outside");
  symlinkSync(join(root, "outside"), join(root, "inside", "link"));
  const digest = directoryDigest(join(root, "inside"));

  writeFile(root, "outside/file.txt", "changed");
  assert.equal(directoryDigest(join(root, "inside")), digest);
  writeFile(root, "inside/dir/file.txt", "changed");
  assert.notEqual(directoryDigest(join(root, "inside")), digest);
});

const CHANGED_INPUTS = {
  "a runtime dependency": { runtime: { version: "1.0.1" } },
  "the source of a runtime dependency": { runtime: { resolved: "https://example.com/plain.tgz" } },
  "an optional dependency": { manifest: { optionalDependencies: { extra: "1.0.0" } } },
  "the packages that may run install scripts": { manifest: { allowScripts: { plain: true } } },
  "the install script of TLH": { manifest: { scripts: { postinstall: "true" } } },
  "the npm configuration": { files: { ".npmrc": "ignore-scripts=true\n" } },
};

for (const [input, change] of Object.entries(CHANGED_INPUTS)) {
  test(`a release that changes ${input} is installed by Pi`, (t) => {
    const fixture = createReleases(t);
    fixture.publish("2.0.0", change);
    fixture.install("v2.0.0");
    assert.deepEqual(fixture.piRuns, ["v2.0.0"]);
    assertInstalled(fixture, "v2.0.0");
  });
}

test("a failed download ends the update without Pi, and the next update still skips Pi", (t) => {
  const fixture = createReleases(t);
  const noConnection = (step) => assert.notEqual(step, "fetch", "no connection");
  assert.throws(() => fixture.install("v1.1.0", { onStep: noConnection }), /no connection/);
  assert.deepEqual(fixture.piRuns, []);
  assert.equal(readFileSync(join(fixture.targetDir, "source.txt"), "utf8"), "source of 1.0.0\n");

  assert.deepEqual(fixture.install("v1.1.0"), ["fetch", "reset*", "clean*"]);
  assertInstalled(fixture, "v1.1.0");
  assert.deepEqual(fixture.piRuns, []);
});

for (const failingStep of ["reset", "clean"]) {
  test(`Pi does the whole install when git ${failingStep} fails`, (t) => {
    const fixture = createReleases(t);
    fixture.install("v1.1.0", {
      onStep(step) {
        if (step === failingStep) throw new Error("failed");
      },
    });
    assert.deepEqual(fixture.piRuns, ["v1.1.0"]);
    assertInstalled(fixture, "v1.1.0");
  });
}

const UNRECORDED_BUILDS = {
  "npm could not build the native helper": (fixture) => {
    fixture.buildTools = false;
    return () => fixture.pi("v1.0.0");
  },
  "Pi could not clean the checkout": (fixture) => () => {
    fixture.pi("v1.0.0");
    writeFileSync(fixture.piMarkerPath, "");
  },
  "TLH had to repair the dependencies": (fixture) => () => {
    fixture.pi("v1.0.0");
    rmSync(join(fixture.targetDir, "node_modules", "plain"), { recursive: true });
  },
};

for (const [reason, piFor] of Object.entries(UNRECORDED_BUILDS)) {
  test(`node_modules is not kept for the next release when ${reason}`, (t) => {
    const fixture = createReleases(t, { installed: false });
    fixture.install("v1.0.0", { runPi: piFor(fixture) });
    assert.equal(JSON.parse(readFileSync(fixture.recordPath, "utf8")).dependencyTree, undefined);
    rmSync(fixture.piMarkerPath, { force: true });
    fixture.install("v1.1.0");
    assert.deepEqual(fixture.piRuns, ["v1.0.0", "v1.1.0"]);
  });
}

/** Runs the installer, by default for the release that is already there. */
function runInstaller(
  t,
  { repo = "diegopetrucci/the-last-harness", ref = "v1.0.0", packages, args = [], prepare },
) {
  const { root, originDir, agentDir, targetDir } = createReleases(t);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const fetchLocally = `[ "$3 $4" = "fetch origin" ] && set -- -C "$2" fetch "${originDir}" "$5"`;
  writeFile(root, "fakebin/git", `#!/bin/sh\n${fetchLocally}\nexec "${realGit}" "$@"\n`);
  chmodSync(join(root, "fakebin", "git"), 0o755);
  const checkoutDir = join(agentDir, "git", "github.com", repo);
  mkdirSync(dirname(checkoutDir), { recursive: true });
  renameSync(targetDir, checkoutDir);
  packages ??= [`git:github.com/${repo}@v1.0.0`];
  writeFile(agentDir, "settings.json", JSON.stringify({ packages }));

  const PATH = [join(root, "fakebin"), process.env.PATH].join(delimiter);
  const env = scrubInstallerEnv({ HOME: root, TLH_REPO: repo, PATH });
  const dirs = ["--agent-dir", agentDir, "--bin-dir", join(root, "bin")];
  const options = parseArgs([...dirs, "--ref", ref, "--quiet", ...args], env);
  const config = buildInstallConfig(options, env);
  config.piCmd = join(root, "fakebin", "pi");
  writeFakePi(dirname(config.piCmd), `touch "${join(root, "pi-ran")}"`);
  prepare?.({ agentDir });
  installHarnessPackage(config);
  return {
    startedPi: existsSync(join(root, "pi-ran")),
    version: JSON.parse(readFileSync(join(checkoutDir, "package.json"), "utf8")).version,
    settings: readFileSync(config.settingsPath, "utf8"),
    backups: readdirSync(agentDir)
      .filter((name) => name.startsWith("settings.json."))
      .map((name) => readFileSync(join(agentDir, name), "utf8")),
  };
}

const installAgainStartsPi = (t, options) => runInstaller(t, options).startedPi;

test("the installer skips Pi only for official releases that the settings list", (t) => {
  assert.equal(installAgainStartsPi(t, {}), false);
  assert.equal(installAgainStartsPi(t, { args: ["--track", "latest-release"] }), false);
  assert.equal(installAgainStartsPi(t, { args: ["--ref", "main"] }), true);
  assert.equal(installAgainStartsPi(t, { args: ["--track", "ref"] }), true, "a branch can move");
  const prepare = ({ agentDir }) => writeFile(agentDir, ".pi/settings.json", "{}");
  assert.equal(installAgainStartsPi(t, { prepare }), true, "Pi would read these settings too");
  assert.equal(installAgainStartsPi(t, { args: ["--no-settings"] }), true);
  assert.equal(installAgainStartsPi(t, { repo: "owner/fork" }), true);
  assert.equal(installAgainStartsPi(t, { packages: ["npm:plain@1.2.3"] }), true);
  const packages = [{}, "git:github.com/diegopetrucci/the-last-harness@v1.0.0"];
  assert.equal(installAgainStartsPi(t, { packages }), true, "Pi reports the broken entry");
});

test("the settings name the new release as soon as the checkout has it", (t) => {
  const source = (ref) => `git:github.com/diegopetrucci/the-last-harness@${ref}`;
  for (const [ref, listed] of [
    ["v1.1.0", "v1.0.0"],
    ["v1.0.0", "v0.9.0"],
  ]) {
    for (const entry of [(value) => value, (value) => ({ source: value, extensions: ["mine"] })]) {
      const packages = ["npm:plain@1.2.3", entry(source(listed))];
      const { startedPi, version, settings, backups } = runInstaller(t, { ref, packages });
      assert.equal(startedPi, false);
      assert.equal(`v${version}`, ref);
      assert.deepEqual(JSON.parse(settings), { packages: [packages[0], entry(source(ref))] });
      assert.deepEqual(
        backups.map((text) => JSON.parse(text)),
        [{ packages }],
        "the old settings are kept",
      );
    }
  }
});

test("Pi finishes the install when TLH cannot save the settings", (t) => {
  for (const ref of ["v1.0.0", "v1.1.0"]) {
    const fixture = createReleases(t);
    const saveSource = () => {
      throw new Error("locked");
    };
    fixture.install(ref, { options: { saveSource } });
    assert.deepEqual(fixture.piRuns, [ref]);
    assertInstalled(fixture, ref);
  }
});

test("the source is not saved in settings that changed during the update", (t) => {
  const { root } = createPi(t, []);
  const settingsPath = join(root, "settings.json");
  const save = () => saveConfiguredPackageSource({ settingsPath, homeDir: root }, HARNESS_SOURCE);
  for (const [text, message] of [
    ['{"packages": []}', /no longer in the settings/],
    ["secret", (error) => !error.message.includes("secret")],
  ]) {
    writeFileSync(settingsPath, text);
    assert.throws(save, message);
    assert.equal(readFileSync(settingsPath, "utf8"), text);
  }
});

test("a dry run changes neither the checkout nor the settings", (t) => {
  for (const ref of ["v1.0.0", "v1.1.0"]) {
    const packages = ["git:github.com/diegopetrucci/the-last-harness@v0.9.0"];
    const result = runInstaller(t, { ref, packages, args: ["--dry-run"] });
    assert.equal(result.version, "1.0.0");
    assert.deepEqual(JSON.parse(result.settings), { packages });
  }
});

function createPi(t, packages) {
  const root = mkdtempSync(join(tmpdir(), "tlh-release-reuse-pi-"));
  const offline = process.env.PI_OFFLINE;
  delete process.env.PI_OFFLINE;
  t.after(() => {
    if (offline !== undefined) process.env.PI_OFFLINE = offline;
    rmSync(root, { recursive: true, force: true });
  });
  const pi = new DefaultPackageManager({
    cwd: root,
    agentDir: root,
    settingsManager: SettingsManager.inMemory({ packages }),
    commandOutput: "capture",
  });
  return { root, pi };
}

const HARNESS_SOURCE = "git:github.com/owner/repo@v1.0.0";
const LONGEST_VERSION = `1.2.3-${"a".repeat(250)}`;
const PINNED = [
  `npm:plain@${LONGEST_VERSION}`,
  "npm:plain@1.2.3",
  "npm:@scope/name@1.2.3-beta.1",
  "npm:plain@1.2.3+build",
];
const UNPINNED = [
  "npm:plain",
  "npm:@scope/name",
  "npm:plain@latest",
  "npm:plain@^1.2.3",
  "npm:plain@1.2",
  "npm:plain@1.2.3-test..1",
  "npm:plain@1.2.3-01",
  "npm:plain@1.2.3+",
  `npm:plain@${LONGEST_VERSION}a`,
  "npm:plain@npm:other@1.2.3",
  "git:github.com/owner/other@v1.0.0",
  "./local-package",
];

test("the extension refresh is skipped only when it has no work", (t) => {
  const { root } = createPi(t, []);
  const settingsPath = join(root, "settings.json");
  const hasNoWork = (packages) => {
    writeFileSync(settingsPath, JSON.stringify({ packages }));
    return extensionRefreshHasNoWork({
      agentDir: root,
      settingsPath,
      packageSource: HARNESS_SOURCE,
    });
  };

  const pinned = [HARNESS_SOURCE, ...PINNED, { source: PINNED[0], extensions: [] }];
  assert.equal(hasNoWork(pinned), true);
  for (const source of [...UNPINNED, "git:github.com/owner/repo@v0.9.0", 1, {}]) {
    assert.equal(hasNoWork([...pinned, source]), false, JSON.stringify(source));
  }
  assert.equal(hasNoWork("npm:plain@1.2.3"), false);
  assert.equal(hasNoWork(undefined), false);

  writeFile(root, ".pi/settings.json", "{}");
  assert.equal(hasNoWork(pinned), false, "Pi would also read the project settings");
  rmSync(join(root, ".pi"), { recursive: true });
  writeFile(root, "git/github.com/owner/.repo.pi-update-incomplete", "");
  assert.equal(hasNoWork(pinned), false, "Pi would finish the clean install of the checkout");
  rmSync(join(root, "git"), { recursive: true });
  assert.equal(hasNoWork(pinned), true);
  writeFileSync(settingsPath, "{");
  assert.equal(
    extensionRefreshHasNoWork({ agentDir: root, settingsPath, packageSource: HARNESS_SOURCE }),
    false,
  );
});

test("the installed Pi does nothing for pinned npm packages in a refresh", async (t) => {
  const refresh = async (packages) => {
    const { pi } = createPi(t, packages);
    const commands = [];
    const record = async (...command) => {
      commands.push(command);
      throw new Error("not in this test");
    };
    Object.assign(pi, { runCommand: record, runCommandCapture: record });
    const failure = await pi.update().then(() => undefined, String);
    return { commands: commands.length, failure };
  };

  assert.deepEqual(await refresh(PINNED), { commands: 0, failure: undefined });
  for (const source of UNPINNED.filter((entry) => entry.startsWith("npm:"))) {
    const { commands, failure } = await refresh([...PINNED, source]);
    assert.notEqual(commands, 0, source);
    assert.match(failure ?? "not in this test", /not in this test/, source);
  }
});

test("the installed Pi moves a checkout with the steps and the marker that TLH uses", async (t) => {
  const fixture = createReleases(t);
  const { pi } = createPi(t, []);
  const steps = [];
  const { runCommand: runPiCommand } = pi;
  Object.assign(pi, {
    runCommand(command, args, options) {
      steps.push([command, ...args].join(" "));
      return runPiCommand.call(pi, command, args, options);
    },
    async runNpmCommand(args) {
      steps.push(`npm ${args.join(" ")}, marker: ${existsSync(fixture.piMarkerPath)}`);
    },
  });
  const update = () =>
    pi.ensureGitRef(fixture.targetDir, ["fetch", "origin", "v1.1.0"], "FETCH_HEAD");
  const npmStep = "npm install --omit=dev --legacy-peer-deps --no-audit --no-fund, marker: true";

  await update();
  assert.deepEqual(steps.splice(0), [
    "git fetch origin v1.1.0",
    "git reset --hard FETCH_HEAD^{commit}",
    "git clean -fdx",
    npmStep,
  ]);
  assert.equal(existsSync(fixture.piMarkerPath), false);

  writeFileSync(fixture.piMarkerPath, "");
  await update();
  assert.deepEqual(
    steps,
    ["git fetch origin v1.1.0", "git clean -fdx", npmStep],
    "a marker that is left behind makes Pi rebuild a checkout that has the right commit",
  );
});

test("the installed glimpseui builds its native helper where TLH looks for it", (t) => {
  const backend = process.env.GLIMPSE_BACKEND;
  process.env.GLIMPSE_BACKEND = "native";
  t.after(() => {
    if (backend === undefined) delete process.env.GLIMPSE_BACKEND;
    else process.env.GLIMPSE_BACKEND = backend;
  });
  const { path } = getNativeHostInfo();
  assert.ok(path.endsWith(`${sep}${HELPER.replaceAll("/", sep)}`));

  const root = mkdtempSync(join(tmpdir(), "tlh-release-reuse-helper-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packageDir = join(root, "node_modules", "glimpseui");
  const buildScript = join("scripts", "build.mjs");
  const installedPackage = dirname(dirname(path));
  mkdirSync(join(packageDir, "src"), { recursive: true });
  cpSync(join(installedPackage, buildScript), join(packageDir, buildScript));
  writeFile(root, "bin/swiftc", '#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\n: > "$2"\n');
  chmodSync(join(root, "bin", "swiftc"), 0o755);
  const pathEnv = [join(root, "bin"), process.env.PATH].join(delimiter);
  execFileSync(process.execPath, [buildScript, "darwin"], {
    cwd: packageDir,
    env: { ...process.env, PATH: pathEnv },
  });
  assert.equal(existsSync(join(root, HELPER)), true);
});
