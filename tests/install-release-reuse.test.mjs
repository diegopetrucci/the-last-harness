import assert from "node:assert/strict";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test, { after } from "node:test";

import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { getNativeHostInfo } from "glimpseui";

import { installManagedGitCheckout } from "../scripts/lib/tlh-install-git.mjs";
import { extensionRefreshHasNoWork } from "../scripts/lib/tlh-install-npm.mjs";
import { buildInstallConfig, installHarnessPackage, parseArgs } from "../scripts/tlh-install.mjs";
import { gitCheckoutIo, runCommand } from "./install-git-test-helpers.mjs";
import { scrubInstallerEnv, writeFakePi } from "./install-stage1-core-test-helpers.mjs";

const HELPER = "node_modules/glimpseui/src/glimpse";
const MOVE_STEP_RE = /(fetch) origin|(reset) --hard [0-9a-f]{40}$|(clean) -fdx/;

function writeFile(root, path, content) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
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
      if (sameHead && !existsSync(fixture.piMarkerPath) && existsSync(join(targetDir, HELPER))) {
        return;
      }
      writeFileSync(fixture.piMarkerPath, "");
      git(targetDir, "reset", "--quiet", "--hard", "FETCH_HEAD^{commit}");
      git(targetDir, "clean", "--quiet", "-fdx");
      const lock = JSON.parse(readFileSync(join(targetDir, "package-lock.json"), "utf8"));
      for (const [path, { version, dev }] of Object.entries(lock.packages)) {
        if (path !== "" && !dev) writeFile(targetDir, `${path}/package.json`, `{"v":"${version}"}`);
      }
      if (fixture.buildTools) writeFile(targetDir, HELPER, "native helper");
      rmSync(fixture.piMarkerPath);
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
          runInDir: (_config, dir) => writeFile(dir, "node_modules/plain/package.json", "repaired"),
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
});

const DOUBTS = {
  "the record of an older TLH version": {
    ref: "v1.0.0",
    prepare: ({ editRecord }) =>
      editRecord((record) => ({ ...record, release: undefined, dependencyTree: undefined })),
  },
  "an unreadable record": {
    ref: "v1.0.0",
    prepare: ({ recordPath }) => writeFileSync(recordPath, "{"),
  },
  "a record for another commit": {
    ref: "v1.0.0",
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
    prepare({ git, targetDir, piMarkerPath }) {
      writeFileSync(piMarkerPath, "");
      git(targetDir, "fetch", "--quiet", "origin", "v1.1.0");
      git(targetDir, "reset", "--quiet", "--hard", "FETCH_HEAD");
    },
  },
  "a configured npm command": { ref: "v1.0.0", install: { config: { npmCommand: ["npm"] } } },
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

for (const [doubt, { ref, prepare, install }] of Object.entries(DOUBTS)) {
  test(`Pi does the whole install after ${doubt}`, (t) => {
    const fixture = createReleases(t);
    prepare?.(fixture);
    fixture.install(ref, install);
    assert.deepEqual(fixture.piRuns, [ref]);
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

/** Runs the installer for the release that is already there and returns whether it started Pi. */
function installAgainStartsPi(t, { repo = "diegopetrucci/the-last-harness", packages, args = [] }) {
  const { root, agentDir, targetDir } = createReleases(t);
  const checkoutDir = join(agentDir, "git", "github.com", repo);
  mkdirSync(dirname(checkoutDir), { recursive: true });
  renameSync(targetDir, checkoutDir);
  packages ??= [`git:github.com/${repo}@v1.0.0`];
  writeFile(agentDir, "settings.json", JSON.stringify({ packages }));

  const env = scrubInstallerEnv({ HOME: root, TLH_REPO: repo });
  const dirs = ["--agent-dir", agentDir, "--bin-dir", join(root, "bin")];
  const options = parseArgs([...dirs, "--ref", "v1.0.0", "--quiet", ...args], env);
  const config = buildInstallConfig(options, env);
  config.piCmd = join(root, "fakebin", "pi");
  writeFakePi(dirname(config.piCmd), `touch "${join(root, "pi-ran")}"`);
  installHarnessPackage(config);
  return existsSync(join(root, "pi-ran"));
}

test("the installer skips Pi only for official releases that the settings list", (t) => {
  assert.equal(installAgainStartsPi(t, {}), false);
  assert.equal(installAgainStartsPi(t, { args: ["--ref", "main"] }), true);
  assert.equal(installAgainStartsPi(t, { args: ["--no-settings"] }), true);
  assert.equal(installAgainStartsPi(t, { repo: "owner/fork" }), true);
  assert.equal(installAgainStartsPi(t, { packages: ["npm:plain@1.2.3"] }), true);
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
const PINNED = ["npm:plain@1.2.3", "npm:@scope/name@1.2.3-beta.1", "npm:plain@1.2.3+build"];
const UNPINNED = [
  "npm:plain",
  "npm:@scope/name",
  "npm:plain@latest",
  "npm:plain@^1.2.3",
  "npm:plain@1.2",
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
    await pi.update().catch(() => {});
    return commands.length;
  };

  assert.equal(await refresh(PINNED), 0);
  for (const source of ["npm:plain", "npm:plain@^1.2.3", "npm:plain@npm:other@1.2.3"]) {
    assert.notEqual(await refresh([...PINNED, source]), 0, source);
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
  assert.ok(getNativeHostInfo().path.endsWith(`${sep}${HELPER.replaceAll("/", sep)}`));
});
