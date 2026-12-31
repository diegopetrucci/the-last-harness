import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";

import {
  DEFAULT_GNOSIS_REPO,
  DEFAULT_GNOSIS_VERSION,
  gnosisInstallSkippedByEnv,
} from "../scripts/lib/tlh-install-utils.mjs";
import { makeInjectedScripts } from "./support/settings-cas-inject.mjs";

const _tmpDirs = [];
after(() => {
  for (const d of _tmpDirs) rmSync(d, { recursive: true, force: true });
});

const repoRoot = resolve(import.meta.dirname, "..");
const gnosisScript = join(repoRoot, "scripts", "tlh-gnosis.mjs");

function runGnosis(args, options = {}) {
  return spawnSync(process.execPath, [...(options.nodeArgs || []), gnosisScript, ...args], {
    cwd: repoRoot,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
  });
}

function tempFixture() {
  const dir = mkdtempSync(join(tmpdir(), "tlh-gnosis-test-"));
  _tmpDirs.push(dir);
  const home = join(dir, "home");
  const agent = join(dir, "agent");
  const external = join(dir, "external");
  mkdirSync(home, { recursive: true });
  mkdirSync(agent, { recursive: true });
  mkdirSync(external, { recursive: true });
  return { dir, home, agent, external };
}

function symlinkDirectory(target, path) {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

function writeUnsupportedPlatformPreload(fixture, { platform = "freebsd", arch = "x64" } = {}) {
  const preload = join(fixture.dir, "unsupported-platform.mjs");
  writeFileSync(
    preload,
    [
      `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`,
      `Object.defineProperty(process, "arch", { value: ${JSON.stringify(arch)} });`,
      "",
    ].join("\n"),
  );
  return preload;
}

function gnosisAssetName(version) {
  let os;
  if (process.platform === "darwin") os = "darwin";
  else if (process.platform === "linux") os = "linux";
  else return undefined;

  let arch;
  if (process.arch === "arm64") arch = "arm64";
  else if (process.arch === "x64") arch = "amd64";
  else return undefined;

  return `gnosis_${version}_${os}_${arch}.tar.gz`;
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("install-managed dry-run uses the pinned default Gnosis release", () => {
  const fixture = tempFixture();

  const result = runGnosis(
    [
      "--agent-dir",
      fixture.agent,
      "--target",
      join(fixture.agent, "bin", "gn"),
      "--dry-run",
      "install-managed",
    ],
    { env: { HOME: fixture.home, TLH_GNOSIS_REPO: "", TLH_GNOSIS_VERSION: "" } },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stderr.includes(
      `Would download Gnosis ${DEFAULT_GNOSIS_VERSION} from https://github.com/${DEFAULT_GNOSIS_REPO}`,
    ),
    result.stderr,
  );
  assert.equal(result.stdout.trim(), join(fixture.agent, "bin", "gn"));
});

test("help shows the pinned default Gnosis release", () => {
  const result = runGnosis(["--help"]);

  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stdout.includes(
      `--gnosis-version <v> Gnosis version to install (default: ${DEFAULT_GNOSIS_VERSION})`,
    ),
    result.stdout,
  );
  assert.ok(
    result.stdout.includes(
      `--gnosis-repo <r>    Gnosis GitHub repo, owner/name (default: ${DEFAULT_GNOSIS_REPO})`,
    ),
    result.stdout,
  );
});

test("install-managed dry-run still honors TLH_GNOSIS_VERSION and CLI overrides", () => {
  const fixture = tempFixture();
  const target = join(fixture.agent, "bin", "gn");

  const envOverride = runGnosis(
    ["--agent-dir", fixture.agent, "--target", target, "--dry-run", "install-managed"],
    {
      env: { HOME: fixture.home, TLH_GNOSIS_VERSION: "latest", TLH_GNOSIS_REPO: "example/gnosis" },
    },
  );
  assert.equal(envOverride.status, 0, envOverride.stderr);
  assert.match(
    envOverride.stderr,
    /Would download latest compatible release from https:\/\/github\.com\/example\/gnosis/,
  );

  const cliOverride = runGnosis(
    [
      "--agent-dir",
      fixture.agent,
      "--target",
      target,
      "--gnosis-version",
      "0.5.2",
      "--gnosis-repo",
      "fork/gnosis",
      "--dry-run",
      "install-managed",
    ],
    {
      env: { HOME: fixture.home, TLH_GNOSIS_VERSION: "latest", TLH_GNOSIS_REPO: "example/gnosis" },
    },
  );
  assert.equal(cliOverride.status, 0, cliOverride.stderr);
  assert.match(
    cliOverride.stderr,
    /Would download Gnosis 0\.5\.2 from https:\/\/github\.com\/fork\/gnosis/,
  );
});

test("install-managed rejects agent bin symlink before network or writes", () => {
  const fixture = tempFixture();
  symlinkDirectory(fixture.external, join(fixture.agent, "bin"));

  const fetchSentinel = join(fixture.dir, "fetch-called");
  const preload = join(fixture.dir, "fail-fetch.mjs");
  writeFileSync(
    preload,
    `import { writeFileSync } from "node:fs";\nglobalThis.fetch = async () => {\n\twriteFileSync(${JSON.stringify(fetchSentinel)}, "called");\n\tthrow new Error("fetch should not be called");\n};\n`,
  );

  const result = runGnosis(
    ["--agent-dir", fixture.agent, "--target", join(fixture.agent, "bin", "gn"), "install-managed"],
    {
      env: { HOME: fixture.home },
      nodeArgs: ["--import", preload],
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /symlinked target parent component/i);
  assert.equal(existsSync(fetchSentinel), false);
  assert.deepEqual(readdirSync(fixture.external), []);
});

test("install-managed rejects agent bin symlink during dry-run", () => {
  const fixture = tempFixture();
  symlinkDirectory(fixture.external, join(fixture.agent, "bin"));

  const result = runGnosis(
    [
      "--agent-dir",
      fixture.agent,
      "--target",
      join(fixture.agent, "bin", "gn"),
      "--dry-run",
      "install-managed",
    ],
    { env: { HOME: fixture.home } },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /symlinked target parent component/i);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /Would install Gnosis/i);
  assert.deepEqual(readdirSync(fixture.external), []);
});

test("install-managed fails on unsupported platforms before dry-run output", () => {
  const fixture = tempFixture();
  const preload = writeUnsupportedPlatformPreload(fixture);

  const result = runGnosis(
    [
      "--agent-dir",
      fixture.agent,
      "--target",
      join(fixture.agent, "bin", "gn"),
      "--dry-run",
      "install-managed",
    ],
    {
      env: { HOME: fixture.home },
      nodeArgs: ["--import", preload],
    },
  );

  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(
    result.stderr,
    /Unsupported platform for managed Gnosis install: freebsd\/x64\. Prebuilt gn binaries are only available for darwin\/linux on x64\/arm64\./,
  );
  assert.doesNotMatch(result.stderr, /warning:/i);
  assert.doesNotMatch(result.stderr, /Would install Gnosis/i);
});

test("configure-install fails on unsupported platforms when automatic install would be required", () => {
  const fixture = tempFixture();
  const preload = writeUnsupportedPlatformPreload(fixture);

  const result = runGnosis(
    [
      "--agent-dir",
      fixture.agent,
      "--target",
      join(fixture.agent, "bin", "gn"),
      "configure-install",
    ],
    {
      env: { HOME: fixture.home, PATH: "" },
      nodeArgs: ["--import", preload],
    },
  );

  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(
    result.stderr,
    /Unsupported platform for managed Gnosis install: freebsd\/x64\. Prebuilt gn binaries are only available for darwin\/linux on x64\/arm64\./,
  );
  assert.doesNotMatch(result.stderr, /warning:/i);
});

test(
  "install-managed revalidates target before creating swapped parent directories",
  {
    skip: process.platform === "win32" || !gnosisAssetName("1.2.3"),
  },
  () => {
    const fixture = tempFixture();
    const version = "1.2.3";
    const assetName = gnosisAssetName(version);
    const target = join(fixture.agent, "bin", "nested", "gn");

    const archiveSource = join(fixture.dir, "archive-source");
    mkdirSync(archiveSource, { recursive: true });
    const gn = join(archiveSource, "gn");
    writeFileSync(
      gn,
      `#!/usr/bin/env node\nconst first = process.argv[2];\nconst second = process.argv[3];\nprocess.exit(first === "help" && ["plan", "review"].includes(second) ? 0 : 1);\n`,
    );
    chmodSync(gn, 0o755);

    const archivePath = join(fixture.dir, assetName);
    const tarResult = spawnSync("tar", ["-czf", archivePath, "-C", archiveSource, "gn"], {
      encoding: "utf8",
    });
    assert.equal(tarResult.status, 0, tarResult.stderr || String(tarResult.error));
    const checksum = sha256File(archivePath);

    const preload = join(fixture.dir, "swap-target-parent.mjs");
    writeFileSync(
      preload,
      `import { readFileSync, symlinkSync } from "node:fs";\nconst archive = readFileSync(process.env.TLH_TEST_ARCHIVE);\nconst archiveBytes = archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength);\nconst checksums = \`${checksum}  ${assetName}\\n\`;\nglobalThis.fetch = async (url) => {\n\tif (String(url).endsWith("/checksums.txt")) {\n\t\tsymlinkSync(process.env.TLH_TEST_EXTERNAL_DIR, process.env.TLH_TEST_SWAP_LINK, "dir");\n\t\treturn { ok: true, status: 200, statusText: "OK", text: async () => checksums };\n\t}\n\treturn { ok: true, status: 200, statusText: "OK", arrayBuffer: async () => archiveBytes };\n};\n`,
    );

    const result = runGnosis(
      [
        "--agent-dir",
        fixture.agent,
        "--target",
        target,
        "--gnosis-version",
        version,
        "install-managed",
      ],
      {
        env: {
          HOME: fixture.home,
          TLH_TEST_ARCHIVE: archivePath,
          TLH_TEST_EXTERNAL_DIR: fixture.external,
          TLH_TEST_SWAP_LINK: join(fixture.agent, "bin"),
        },
        nodeArgs: ["--import", preload],
      },
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /symlinked target parent component/i);
    assert.equal(lstatSync(join(fixture.agent, "bin")).isSymbolicLink(), true);
    assert.deepEqual(readdirSync(fixture.external), []);
  },
);

test("install-managed rejects dry-run target spelled through a symlinked agent path", () => {
  const fixture = tempFixture();
  const agentLink = join(fixture.dir, "agent-link");
  symlinkDirectory(fixture.agent, agentLink);

  const result = runGnosis(
    [
      "--agent-dir",
      fixture.agent,
      "--target",
      join(agentLink, "bin", "gn"),
      "--dry-run",
      "install-managed",
    ],
    { env: { HOME: fixture.home } },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /outside the configured tlh profile path/i);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /Would install Gnosis/i);
});

test(
  "install-managed ignores a pre-existing predictable temp symlink",
  {
    skip: process.platform === "win32" || !gnosisAssetName("1.2.3"),
  },
  () => {
    const fixture = tempFixture();
    const version = "1.2.3";
    const assetName = gnosisAssetName(version);
    const target = join(fixture.agent, "bin", "gn");
    const externalVictim = join(fixture.external, "victim");
    const predictableLinkSentinel = join(fixture.dir, "predictable-link");
    writeFileSync(externalVictim, "do-not-touch");
    chmodSync(externalVictim, 0o600);

    const archiveSource = join(fixture.dir, "archive-source");
    mkdirSync(archiveSource, { recursive: true });
    const gn = join(archiveSource, "gn");
    writeFileSync(
      gn,
      `#!/usr/bin/env node\nconst first = process.argv[2];\nconst second = process.argv[3];\nprocess.exit(first === "help" && ["plan", "review"].includes(second) ? 0 : 1);\n`,
    );
    chmodSync(gn, 0o755);

    const archivePath = join(fixture.dir, assetName);
    const tarResult = spawnSync("tar", ["-czf", archivePath, "-C", archiveSource, "gn"], {
      encoding: "utf8",
    });
    assert.equal(tarResult.status, 0, tarResult.stderr || String(tarResult.error));
    const checksum = sha256File(archivePath);

    const preload = join(fixture.dir, "stub-managed-install.mjs");
    writeFileSync(
      preload,
      `import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";\nimport { dirname } from "node:path";\nconst target = process.env.TLH_TEST_TARGET;\nconst predictableLink = \`${"${target}"}.tmp.${"${process.pid}"}\`;\nmkdirSync(dirname(target), { recursive: true });\nsymlinkSync(process.env.TLH_TEST_EXTERNAL_VICTIM, predictableLink);\nwriteFileSync(process.env.TLH_TEST_PREDICTABLE_LINK_SENTINEL, predictableLink);\nconst archive = readFileSync(process.env.TLH_TEST_ARCHIVE);\nconst archiveBytes = archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength);\nconst checksums = \`${checksum}  ${assetName}\\n\`;\nglobalThis.fetch = async (url) => {\n\tif (String(url).endsWith("/checksums.txt")) {\n\t\treturn { ok: true, status: 200, statusText: "OK", text: async () => checksums };\n\t}\n\treturn { ok: true, status: 200, statusText: "OK", arrayBuffer: async () => archiveBytes };\n};\n`,
    );

    const result = runGnosis(
      [
        "--agent-dir",
        fixture.agent,
        "--target",
        target,
        "--gnosis-version",
        version,
        "install-managed",
      ],
      {
        env: {
          HOME: fixture.home,
          TLH_TEST_ARCHIVE: archivePath,
          TLH_TEST_EXTERNAL_VICTIM: externalVictim,
          TLH_TEST_PREDICTABLE_LINK_SENTINEL: predictableLinkSentinel,
          TLH_TEST_TARGET: target,
        },
        nodeArgs: ["--import", preload],
      },
    );

    assert.equal(result.status, 0, result.stderr);
    const predictableLink = readFileSync(predictableLinkSentinel, "utf8");
    assert.equal(lstatSync(predictableLink).isSymbolicLink(), true);
    assert.equal(lstatSync(target).isSymbolicLink(), false);
    assert.equal(readFileSync(externalVictim, "utf8"), "do-not-touch");
    assert.equal(statSync(externalVictim).mode & 0o777, 0o600);
    assert.deepEqual(
      readdirSync(dirname(target)).filter((entry) => entry.startsWith(".tlh-gnosis-")),
      [],
    );
  },
);

test("configure-install rejects a managed target whose parent is symlinked", () => {
  const fixture = tempFixture();
  const managedTarget = join(fixture.agent, "bin", "gn");
  symlinkDirectory(fixture.external, join(fixture.agent, "bin"));

  const linkedGn = join(fixture.external, "gn");
  const gnSentinel = join(fixture.dir, "gn-called");
  writeFileSync(
    linkedGn,
    `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.GN_SENTINEL, "called");\nconst [, , first, second] = process.argv;\nprocess.exit(first === "help" && ["plan", "review"].includes(second) ? 0 : 1);\n`,
  );
  chmodSync(linkedGn, 0o755);

  const fetchSentinel = join(fixture.dir, "fetch-called");
  const preload = join(fixture.dir, "fail-fetch.mjs");
  writeFileSync(
    preload,
    `import { writeFileSync } from "node:fs";\nglobalThis.fetch = async () => {\n\twriteFileSync(${JSON.stringify(fetchSentinel)}, "called");\n\tthrow new Error("fetch should not be called");\n};\n`,
  );

  const result = runGnosis(
    ["--agent-dir", fixture.agent, "--target", managedTarget, "configure-install"],
    {
      env: { GN_SENTINEL: gnSentinel, HOME: fixture.home },
      nodeArgs: ["--import", preload],
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /symlinked target parent component/i);
  assert.equal(existsSync(gnSentinel), false);
  assert.equal(existsSync(fetchSentinel), false);
  assert.deepEqual(readdirSync(fixture.external), ["gn"]);
});

test("configure-install rejects a managed target spelled through a symlinked agent path", () => {
  const fixture = tempFixture();
  const agentLink = join(fixture.dir, "agent-link");
  symlinkDirectory(fixture.agent, agentLink);
  symlinkDirectory(fixture.external, join(fixture.agent, "bin"));

  const linkedGn = join(fixture.external, "gn");
  const gnSentinel = join(fixture.dir, "gn-called");
  writeFileSync(
    linkedGn,
    `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.GN_SENTINEL, "called");\nconst [, , first, second] = process.argv;\nprocess.exit(first === "help" && ["plan", "review"].includes(second) ? 0 : 1);\n`,
  );
  chmodSync(linkedGn, 0o755);

  const fetchSentinel = join(fixture.dir, "fetch-called");
  const preload = join(fixture.dir, "fail-fetch.mjs");
  writeFileSync(
    preload,
    `import { writeFileSync } from "node:fs";\nglobalThis.fetch = async () => {\n\twriteFileSync(${JSON.stringify(fetchSentinel)}, "called");\n\tthrow new Error("fetch should not be called");\n};\n`,
  );

  const result = runGnosis(["--agent-dir", agentLink, "configure-install"], {
    env: { GN_SENTINEL: gnSentinel, HOME: fixture.home },
    nodeArgs: ["--import", preload],
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /symlinked target parent component/i);
  assert.equal(existsSync(gnSentinel), false);
  assert.equal(existsSync(fetchSentinel), false);
  assert.deepEqual(readdirSync(fixture.external), ["gn"]);
});

test("the Gnosis skip flag accepts only 1, true and yes, ignoring case", () => {
  for (const value of ["1", "TrUe", "YES"]) {
    assert.equal(gnosisInstallSkippedByEnv({ TLH_SKIP_GNOSIS_INSTALL: value }), true);
  }
  for (const value of [undefined, "", "0", "false", "on", " yes "]) {
    assert.equal(gnosisInstallSkippedByEnv({ TLH_SKIP_GNOSIS_INSTALL: value }), false);
  }
});

test("configure-install honors TLH_SKIP_GNOSIS_INSTALL", () => {
  const fixture = tempFixture();

  const result = runGnosis(["--agent-dir", fixture.agent, "configure-install"], {
    env: { HOME: fixture.home, TLH_SKIP_GNOSIS_INSTALL: "1" },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Gnosis integration: skipped/);
});

test(
  "configure-install exits non-zero when release fetch fails",
  { skip: !gnosisAssetName("1.2.3") },
  () => {
    const fixture = tempFixture();

    // Preload overrides fetch so every request throws, simulating an unreachable release host.
    const preload = join(fixture.dir, "fail-fetch-configure.mjs");
    writeFileSync(
      preload,
      [
        "globalThis.fetch = async (url) => {",
        "\tthrow new Error(`simulated fetch failure for configure-install: ${url}`);",
        "};",
        "",
      ].join("\n"),
    );

    const result = runGnosis(["--agent-dir", fixture.agent, "configure-install"], {
      env: { HOME: fixture.home, PATH: "" },
      nodeArgs: ["--import", preload],
    });

    // Must exit non-zero.
    assert.notEqual(result.status, 0);
    // Must NOT print the ready line.
    assert.doesNotMatch(result.stdout, /Gnosis integration: ready/);
    // Must NOT print the old "not ready" success line.
    assert.doesNotMatch(result.stdout, /Gnosis integration: not ready/);
    // Must print a clear error on stderr.
    assert.match(result.stderr, /error:.*[Gg]nosis/);
  },
);

// --- configure-install managed pin tracking ---------------------------------

const FAKE_GN_SCRIPT = `#!/usr/bin/env node\nconst [, , first, second] = process.argv;\nprocess.exit(first === "help" && ["plan", "review"].includes(second) ? 0 : 1);\n`;

function writeFakeGnosisArchives(fixture, versions) {
  const archiveDir = join(fixture.dir, "archives");
  mkdirSync(archiveDir, { recursive: true });
  for (const version of versions) {
    const source = join(fixture.dir, `archive-source-${version}`);
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "gn"), `${FAKE_GN_SCRIPT}// ${version}\n`);
    chmodSync(join(source, "gn"), 0o755);
    const assetName = gnosisAssetName(version);
    const archivePath = join(archiveDir, assetName);
    const tarResult = spawnSync("tar", ["-czf", archivePath, "-C", source, "gn"], {
      encoding: "utf8",
    });
    assert.equal(tarResult.status, 0, tarResult.stderr || String(tarResult.error));
    writeFileSync(
      join(archiveDir, `checksums-${version}.txt`),
      `${sha256File(archivePath)}  ${assetName}\n`,
    );
  }
  return archiveDir;
}

function writeFakeReleaseFetchPreload(fixture) {
  const preload = join(fixture.dir, "fake-release-fetch.mjs");
  writeFileSync(
    preload,
    [
      'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "globalThis.fetch = async (url) => {",
      "\tconst value = String(url);",
      "\tconst dir = process.env.TLH_TEST_ARCHIVE_DIR;",
      "\tconst version = /\\/download\\/v([^/]+)\\//.exec(value)?.[1];",
      "\tif (!dir || !version) throw new Error(`unexpected fetch: ${value}`);",
      '\tif (value.endsWith("/checksums.txt")) {',
      "\t\tconst file = join(dir, `checksums-${version}.txt`);",
      "\t\tif (!existsSync(file)) throw new Error(`no release ${version}`);",
      '\t\treturn { ok: true, status: 200, statusText: "OK", text: async () => readFileSync(file, "utf8") };',
      "\t}",
      '\tconst asset = value.split("/").pop();',
      "\tconst file = join(dir, asset);",
      "\tif (!existsSync(file)) throw new Error(`no release asset ${asset}`);",
      "\tappendFileSync(process.env.TLH_TEST_DOWNLOAD_LOG, `${asset}\\n`);",
      "\tconst bytes = readFileSync(file);",
      '\treturn { ok: true, status: 200, statusText: "OK", arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };',
      "};",
      "",
    ].join("\n"),
  );
  return preload;
}

function configureFixture(versions) {
  const fixture = tempFixture();
  const archiveDir = writeFakeGnosisArchives(fixture, versions);
  const preload = writeFakeReleaseFetchPreload(fixture);
  const downloadLog = join(fixture.dir, "downloads.log");
  const settingsPath = join(fixture.agent, "settings.json");
  const managedGn = join(fixture.agent, "bin", "gn");
  const emptyPathDir = join(fixture.dir, "empty-path");
  mkdirSync(emptyPathDir, { recursive: true });
  const baseEnv = {
    HOME: fixture.home,
    PATH: `${emptyPathDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
    TLH_TEST_ARCHIVE_DIR: archiveDir,
    TLH_TEST_DOWNLOAD_LOG: downloadLog,
  };
  const configure = (version, { env = {}, extraArgs = [], settings = settingsPath } = {}) =>
    runGnosis(
      [
        "--agent-dir",
        fixture.agent,
        "--settings",
        settings,
        "--gnosis-version",
        version,
        ...extraArgs,
        "configure-install",
      ],
      { env: { ...baseEnv, ...env }, nodeArgs: ["--import", preload] },
    );
  const downloads = () =>
    existsSync(downloadLog) ? readFileSync(downloadLog, "utf8").trim().split("\n") : [];
  const recordedVersion = () =>
    JSON.parse(readFileSync(settingsPath, "utf8")).tlh?.gnosis?.installedVersion;
  return { fixture, configure, downloads, recordedVersion, settingsPath, managedGn, baseEnv };
}

const managedPinTest = { skip: process.platform === "win32" || !gnosisAssetName("1.2.3") };

test("configure-install fresh install records the managed Gnosis version", managedPinTest, () => {
  const ctx = configureFixture(["1.2.3"]);

  const result = ctx.configure("v1.2.3");

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Gnosis integration: ready/);
  assert.equal(ctx.recordedVersion(), "1.2.3");
  assert.equal(existsSync(ctx.managedGn), true);
  assert.equal(ctx.downloads().length, 1);
});

test("configure-install does not download again when the pin matches", managedPinTest, () => {
  const ctx = configureFixture(["1.2.3"]);
  assert.equal(ctx.configure("1.2.3").status, 0);
  const settingsBefore = readFileSync(ctx.settingsPath, "utf8");

  const result = ctx.configure("1.2.3");

  assert.equal(result.status, 0, result.stderr);
  assert.equal(ctx.downloads().length, 1);
  assert.equal(readFileSync(ctx.settingsPath, "utf8"), settingsBefore);
});

test(
  "configure-install restores the pin after another settings file replaces the shared gn",
  managedPinTest,
  () => {
    const ctx = configureFixture(["1.2.3", "1.2.4"]);
    const custom = join(ctx.fixture.agent, "custom settings.json");
    assert.equal(ctx.configure("1.2.3").status, 0);
    const original = readFileSync(ctx.settingsPath, "utf8");
    const repair = ctx.configure("1.2.4", { settings: custom });
    assert.equal(repair.status, 0, repair.stderr);
    assert.equal(readFileSync(ctx.settingsPath, "utf8"), original);
    assert.match(readFileSync(ctx.managedGn, "utf8"), /\/\/ 1\.2\.4/);

    const preview = ctx.configure("1.2.3", { extraArgs: ["--dry-run", "--detail"] });
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stderr, /Would download Gnosis 1\.2\.3/);
    assert.equal(ctx.downloads().length, 2);

    const restore = ctx.configure("1.2.3");
    assert.equal(restore.status, 0, restore.stderr);
    assert.match(readFileSync(ctx.managedGn, "utf8"), /\/\/ 1\.2\.3/);
    assert.equal(ctx.downloads().length, 3);
  },
);

test(
  "configure-install reinstalls on pin upgrade and downgrade, backing up settings",
  managedPinTest,
  () => {
    const ctx = configureFixture(["1.2.3", "1.2.4"]);
    assert.equal(ctx.configure("1.2.3").status, 0);

    const upgrade = ctx.configure("1.2.4");
    assert.equal(upgrade.status, 0, upgrade.stderr);
    assert.equal(ctx.recordedVersion(), "1.2.4");
    assert.equal(ctx.downloads().length, 2);
    assert.match(readFileSync(ctx.managedGn, "utf8"), /\/\/ 1\.2\.4/);
    assert.ok(
      readdirSync(ctx.fixture.agent).some((name) => name.startsWith("settings.json.backup-")),
    );

    const downgrade = ctx.configure("1.2.3");
    assert.equal(downgrade.status, 0, downgrade.stderr);
    assert.equal(ctx.recordedVersion(), "1.2.3");
    assert.equal(ctx.downloads().length, 3);
    assert.match(readFileSync(ctx.managedGn, "utf8"), /\/\/ 1\.2\.3/);
  },
);

for (const [label, gnosis] of [
  ["no record", undefined],
  ["only a version", { installedVersion: "1.2.3" }],
]) {
  test(`configure-install replaces an existing managed gn with ${label}`, managedPinTest, () => {
    const ctx = configureFixture(["1.2.3"]);
    mkdirSync(dirname(ctx.managedGn), { recursive: true });
    writeFileSync(ctx.managedGn, `${FAKE_GN_SCRIPT}// legacy\n`);
    chmodSync(ctx.managedGn, 0o755);
    writeFileSync(ctx.settingsPath, JSON.stringify({ theme: "dark", tlh: { other: 1, gnosis } }));

    const result = ctx.configure("1.2.3");

    assert.equal(result.status, 0, result.stderr);
    assert.equal(ctx.downloads().length, 1);
    assert.match(readFileSync(ctx.managedGn, "utf8"), /\/\/ 1\.2\.3/);
    const settings = JSON.parse(readFileSync(ctx.settingsPath, "utf8"));
    assert.equal(settings.theme, "dark");
    assert.equal(settings.tlh.other, 1);
    assert.equal(settings.tlh.gnosis.installedVersion, "1.2.3");
    assert.equal(settings.tlh.gnosis.installedSha256, sha256File(ctx.managedGn));
    assert.ok(
      readdirSync(ctx.fixture.agent).some((name) => name.startsWith("settings.json.backup-")),
    );
  });
}

test(
  "configure-install installs the managed gn even when a valid PATH gn exists",
  managedPinTest,
  () => {
    const ctx = configureFixture(["1.2.3"]);
    const pathBin = join(ctx.fixture.dir, "path-bin");
    mkdirSync(pathBin, { recursive: true });
    const pathGn = join(pathBin, "gn");
    writeFileSync(pathGn, `${FAKE_GN_SCRIPT}// path\n`);
    chmodSync(pathGn, 0o755);
    const pathBefore = readFileSync(pathGn, "utf8");

    const result = ctx.configure("1.2.3", {
      env: { PATH: `${pathBin}:${dirname(process.execPath)}:/usr/bin:/bin` },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(ctx.downloads().length, 1);
    assert.equal(ctx.recordedVersion(), "1.2.3");
    assert.equal(existsSync(ctx.managedGn), true);
    assert.equal(readFileSync(pathGn, "utf8"), pathBefore);
  },
);

test(
  "configure-install warns and falls back to a valid PATH gn when the managed install fails",
  managedPinTest,
  () => {
    const ctx = configureFixture([]);
    const pathBin = join(ctx.fixture.dir, "path-bin");
    mkdirSync(pathBin, { recursive: true });
    const pathGn = join(pathBin, "gn");
    writeFileSync(pathGn, FAKE_GN_SCRIPT);
    chmodSync(pathGn, 0o755);

    const result = ctx.configure("1.2.3", {
      env: { PATH: `${pathBin}:${dirname(process.execPath)}:/usr/bin:/bin` },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /warning:/i);
    assert.match(result.stdout, /Gnosis integration: ready \(.*path-bin\/gn\)/);
    assert.equal(existsSync(ctx.settingsPath), false);
    assert.equal(existsSync(ctx.managedGn), false);
  },
);

test("configure-install dry-run on unsupported platforms uses a valid PATH gn", () => {
  const fixture = tempFixture();
  const preload = writeUnsupportedPlatformPreload(fixture);
  const pathBin = join(fixture.dir, "path-bin");
  mkdirSync(pathBin, { recursive: true });
  const pathGn = join(pathBin, "gn");
  writeFileSync(pathGn, FAKE_GN_SCRIPT);
  chmodSync(pathGn, 0o755);

  const result = runGnosis(["--agent-dir", fixture.agent, "--dry-run", "configure-install"], {
    env: { HOME: fixture.home, PATH: `${pathBin}:${dirname(process.execPath)}:/usr/bin:/bin` },
    nodeArgs: ["--import", preload],
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Gnosis integration: ready \(.*path-bin\/gn\)/);
  assert.doesNotMatch(result.stderr, /Would install Gnosis/);
  assert.equal(existsSync(join(fixture.agent, "bin", "gn")), false);
  assert.equal(existsSync(join(fixture.agent, "settings.json")), false);
});

test("configure-install dry-run on unsupported platforms fails without a valid gn", () => {
  const fixture = tempFixture();
  const preload = writeUnsupportedPlatformPreload(fixture);

  const result = runGnosis(["--agent-dir", fixture.agent, "--dry-run", "configure-install"], {
    env: { HOME: fixture.home, PATH: "" },
    nodeArgs: ["--import", preload],
  });

  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Unsupported platform for managed Gnosis install: freebsd\/x64\./);
});

test(
  "configure-install fails when the managed install fails and nothing valid exists",
  managedPinTest,
  () => {
    const ctx = configureFixture([]);

    const result = ctx.configure("1.2.3");

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /error:.*[Gg]nosis/);
    assert.equal(existsSync(ctx.settingsPath), false);
  },
);

test("configure-install skip env leaves settings and bin untouched", managedPinTest, () => {
  const ctx = configureFixture(["1.2.3"]);

  const result = ctx.configure("1.2.3", { env: { TLH_SKIP_GNOSIS_INSTALL: "1" } });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Gnosis integration: skipped/);
  assert.equal(ctx.downloads().length, 0);
  assert.equal(existsSync(ctx.settingsPath), false);
  assert.equal(existsSync(ctx.managedGn), false);
});

test("configure-install dry-run reports the install without writing", managedPinTest, () => {
  const ctx = configureFixture(["1.2.3"]);

  const result = ctx.configure("1.2.3", { extraArgs: ["--dry-run"] });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Would install Gnosis/);
  assert.equal(ctx.downloads().length, 0);
  assert.equal(existsSync(ctx.settingsPath), false);
  assert.equal(existsSync(ctx.managedGn), false);
});

test(
  "install-managed requests checksums while the archive download is in flight",
  { skip: process.platform === "win32" || !gnosisAssetName("1.2.3") },
  () => {
    const fixture = tempFixture();
    const version = "1.2.3";
    const target = join(fixture.agent, "bin", "gn");
    const log = join(fixture.dir, "fetch-order.log");
    const preload = join(fixture.dir, "overlap-fetch.mjs");
    writeFileSync(
      preload,
      [
        'import { appendFileSync } from "node:fs";',
        "const log = process.env.TLH_TEST_LOG;",
        "globalThis.fetch = async (url) => {",
        "\tconst value = String(url);",
        '\tif (value.endsWith("/checksums.txt")) {',
        '\t\tappendFileSync(log, "checksums-start\\n");',
        '\t\tthrow new Error("simulated checksums failure");',
        "\t}",
        '\tappendFileSync(log, "archive-start\\n");',
        "\tawait new Promise((resolve) => setTimeout(resolve, 100));",
        '\tappendFileSync(log, "archive-fail\\n");',
        '\tthrow new Error("simulated archive failure");',
        "};",
      ].join("\n"),
    );
    const result = runGnosis(
      [
        "--agent-dir",
        fixture.agent,
        "--target",
        target,
        "--gnosis-version",
        version,
        "install-managed",
      ],
      { env: { HOME: fixture.home, TLH_TEST_LOG: log }, nodeArgs: ["--import", preload] },
    );
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
      "archive-start",
      "checksums-start",
      "archive-fail",
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /simulated archive failure/);
    assert.doesNotMatch(result.stderr, /unhandled|ERR_UNHANDLED/i);
    assert.equal(existsSync(target), false);
  },
);

function configureInjected(ctx, mode) {
  const { gnosisScript: script } = makeInjectedScripts(ctx.fixture.dir);
  const preload = join(ctx.fixture.dir, "fake-release-fetch.mjs");
  return spawnSync(
    process.execPath,
    [
      "--import",
      preload,
      script,
      "--agent-dir",
      ctx.fixture.agent,
      "--settings",
      ctx.settingsPath,
      "--gnosis-version",
      "1.2.3",
      "configure-install",
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ...ctx.baseEnv,
        CAS_INJECT_MODE: mode,
        CAS_INJECT_STATE: join(ctx.fixture.dir, "inject-count"),
      },
    },
  );
}

test(
  "configure-install records the version on fresh settings after a concurrent save, without reinstalling",
  managedPinTest,
  () => {
    const ctx = configureFixture(["1.2.3"]);
    writeFileSync(ctx.settingsPath, JSON.stringify({ theme: "dark", tlh: { other: 1 } }));

    const result = configureInjected(ctx, "once");

    assert.equal(result.status, 0, result.stderr);
    const settings = JSON.parse(readFileSync(ctx.settingsPath, "utf8"));
    assert.equal(settings.theme, "pi-theme");
    assert.equal(settings.tlh.other, 1);
    assert.equal(settings.tlh.gnosis.installedVersion, "1.2.3");
    assert.equal(ctx.downloads().length, 1);
    assert.equal(existsSync(`${ctx.settingsPath}.lock`), false);
  },
);

test(
  "configure-install reports an installed-but-unrecorded binary when settings keep changing",
  managedPinTest,
  () => {
    const ctx = configureFixture(["1.2.3"]);
    writeFileSync(ctx.settingsPath, JSON.stringify({ theme: "dark" }));

    const result = configureInjected(ctx, "always");

    assert.equal(result.status, 1);
    assert.match(result.stderr, /is installed at .*but the version was not recorded/);
    assert.match(result.stderr, /rerun the installer\/update/);
    assert.equal(ctx.recordedVersion(), undefined);
    assert.equal(existsSync(ctx.managedGn), true);
    assert.equal(ctx.downloads().length, 1);
    assert.equal(existsSync(`${ctx.settingsPath}.lock`), false);
  },
);

test("configure-install never echoes malformed settings content", managedPinTest, () => {
  const { fixture, configure, settingsPath } = configureFixture(["1.2.3"]);
  writeFileSync(settingsPath, "sk-SECRET123-sentinel\n");
  const result = configure("1.2.3");
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(output.includes("SECRET123"), false, output);
  assert.notEqual(result.status, 0);
  assert.match(output, /not valid JSON/);
  assert.ok(fixture);
});
