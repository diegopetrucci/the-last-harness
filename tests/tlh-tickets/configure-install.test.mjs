import test from "node:test";
import {
  assert,
  createTicketArchive,
  dirname,
  existsSync,
  fixtureTicketSourceUrl,
  join,
  mkdirSync,
  readFileSync,
  runTickets,
  tempFixture,
  unsafeTicketSourceArgs,
  writeFetchPreload,
  writeFileSync,
  writeValidTkLikeCommand,
} from "./test-helpers.mjs";

test(
  "configure-install re-enables legacy disabled ticket settings",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const customTk = join(fixture.external, "tk");
    writeValidTkLikeCommand(customTk);
    const { archivePath, checksum } = createTicketArchive(fixture);
    const preload = writeFetchPreload(fixture);
    const target = join(fixture.agent, "bin", "tk");
    writeFileSync(
      settings,
      `${JSON.stringify({ tlh: { tickets: { enabled: false, installPath: customTk } } })}\n`,
    );

    const configured = runTickets(
      [
        "--settings",
        settings,
        "--agent-dir",
        fixture.agent,
        ...unsafeTicketSourceArgs({ checksum }),
        "configure-install",
      ],
      {
        env: {
          HOME: fixture.home,
          PATH: "",
          TLH_TEST_ARCHIVE: archivePath,
          TLH_TEST_FETCH_SENTINEL: join(fixture.dir, "fetch-called"),
        },
        nodeArgs: ["--import", preload],
      },
    );

    assert.equal(configured.status, 0, configured.stderr);
    assert.match(configured.stdout, /enabled/);
    const written = JSON.parse(readFileSync(settings, "utf8"));
    assert.equal(written.tlh.tickets.enabled, true);
    assert.equal(written.tlh.tickets.installPath, target);

    const status = runTickets(["--settings", settings, "--agent-dir", fixture.agent, "status"], {
      env: { HOME: fixture.home },
    });

    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /setting: enabled/);
  },
);

test("configure-install fails when no valid tk is available and managed install fails", () => {
  const fixture = tempFixture();
  const settings = join(fixture.agent, "settings.json");
  const preload = join(fixture.dir, "fail-fetch.mjs");
  writeFileSync(
    preload,
    `globalThis.fetch = async () => { throw new Error("managed tk unavailable"); };\n`,
  );

  const result = runTickets(
    ["--settings", settings, "--agent-dir", fixture.agent, "configure-install"],
    {
      env: { HOME: fixture.home, PATH: "" },
      nodeArgs: ["--import", preload],
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /tk ticket integration is required/);
  assert.equal(existsSync(settings), false);
  assert.equal(existsSync(join(fixture.home, ".pi")), false);
});

test(
  "configure-install with fresh managed install records installedSha256 in settings",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const { archivePath, checksum } = createTicketArchive(fixture);
    const fetchSentinel = join(fixture.dir, "fetch-called");
    const preload = writeFetchPreload(fixture);
    const target = join(fixture.agent, "bin", "tk");

    const result = runTickets(
      [
        "--settings",
        settings,
        "--agent-dir",
        fixture.agent,
        "--target",
        target,
        ...unsafeTicketSourceArgs({ checksum }),
        "configure-install",
      ],
      {
        env: {
          HOME: fixture.home,
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          TLH_TEST_ARCHIVE: archivePath,
          TLH_TEST_FETCH_SENTINEL: fetchSentinel,
        },
        nodeArgs: ["--import", preload],
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(fetchSentinel, "utf8"), fixtureTicketSourceUrl);
    const written = JSON.parse(readFileSync(settings, "utf8"));
    assert.equal(written.tlh.tickets.enabled, true);
    assert.equal(written.tlh.tickets.installPath, target);
    assert.equal(written.tlh.tickets.installedSha256, checksum.toLowerCase());
  },
);

test(
  "configure-install reinstalls managed tk when installedSha256 does not match the canonical pin",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const { archivePath, checksum } = createTicketArchive(fixture);
    const fetchSentinel = join(fixture.dir, "fetch-called");
    const preload = writeFetchPreload(fixture);
    const target = join(fixture.agent, "bin", "tk");
    mkdirSync(dirname(target), { recursive: true });
    writeValidTkLikeCommand(target);
    const staleSha = "0".repeat(64);
    writeFileSync(
      settings,
      `${JSON.stringify({ tlh: { tickets: { enabled: true, installPath: target, installedSha256: staleSha } } })}\n`,
    );

    const result = runTickets(
      [
        "--settings",
        settings,
        "--agent-dir",
        fixture.agent,
        "--target",
        target,
        ...unsafeTicketSourceArgs({ checksum }),
        "configure-install",
      ],
      {
        env: {
          HOME: fixture.home,
          TLH_TEST_ARCHIVE: archivePath,
          TLH_TEST_FETCH_SENTINEL: fetchSentinel,
        },
        nodeArgs: ["--import", preload],
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(fetchSentinel, "utf8"),
      fixtureTicketSourceUrl,
      "expected reinstall to fetch the pinned archive",
    );
    const written = JSON.parse(readFileSync(settings, "utf8"));
    assert.equal(written.tlh.tickets.enabled, true);
    assert.equal(written.tlh.tickets.installPath, target);
    assert.equal(written.tlh.tickets.installedSha256, checksum.toLowerCase());
    assert.notEqual(written.tlh.tickets.installedSha256, staleSha);
  },
);

test(
  "configure-install clears stale managed installedSha256 when reinstall fails and old managed tk is reused",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const fetchSentinel = join(fixture.dir, "fetch-called");
    const preload = join(fixture.dir, "fail-fetch.mjs");
    const target = join(fixture.agent, "bin", "tk");
    mkdirSync(dirname(target), { recursive: true });
    writeValidTkLikeCommand(target);
    const staleSha = "0".repeat(64);
    const nextSha = "b".repeat(64);
    writeFileSync(
      settings,
      `${JSON.stringify({ tlh: { tickets: { enabled: true, installPath: target, installedSha256: staleSha } } })}\n`,
    );
    writeFileSync(
      preload,
      `import { writeFileSync } from "node:fs";
globalThis.fetch = async (url) => {
	writeFileSync(${JSON.stringify(fetchSentinel)}, String(url));
	throw new Error("managed tk unavailable");
};
`,
    );

    const result = runTickets(
      [
        "--settings",
        settings,
        "--agent-dir",
        fixture.agent,
        "--target",
        target,
        ...unsafeTicketSourceArgs({ checksum: nextSha }),
        "configure-install",
      ],
      {
        env: { HOME: fixture.home },
        nodeArgs: ["--import", preload],
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(fetchSentinel, "utf8"),
      fixtureTicketSourceUrl,
      "expected reinstall to be attempted before reusing the old managed tk",
    );
    assert.match(result.stderr, /managed tk install failed/);
    const written = JSON.parse(readFileSync(settings, "utf8"));
    assert.equal(written.tlh.tickets.enabled, true);
    assert.equal(written.tlh.tickets.installPath, target);
    assert.equal(Object.hasOwn(written.tlh.tickets, "installedSha256"), false);
  },
);

test(
  "configure-install reinstalls managed tk for legacy installs missing installedSha256",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const { archivePath, checksum } = createTicketArchive(fixture);
    const fetchSentinel = join(fixture.dir, "fetch-called");
    const preload = writeFetchPreload(fixture);
    const target = join(fixture.agent, "bin", "tk");
    mkdirSync(dirname(target), { recursive: true });
    writeValidTkLikeCommand(target);
    writeFileSync(
      settings,
      `${JSON.stringify({ tlh: { tickets: { enabled: true, installPath: target } } })}\n`,
    );

    const result = runTickets(
      [
        "--settings",
        settings,
        "--agent-dir",
        fixture.agent,
        "--target",
        target,
        ...unsafeTicketSourceArgs({ checksum }),
        "configure-install",
      ],
      {
        env: {
          HOME: fixture.home,
          TLH_TEST_ARCHIVE: archivePath,
          TLH_TEST_FETCH_SENTINEL: fetchSentinel,
        },
        nodeArgs: ["--import", preload],
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(fetchSentinel, "utf8"),
      fixtureTicketSourceUrl,
      "expected legacy install to be reinstalled once",
    );
    const written = JSON.parse(readFileSync(settings, "utf8"));
    assert.equal(written.tlh.tickets.enabled, true);
    assert.equal(written.tlh.tickets.installPath, target);
    assert.equal(written.tlh.tickets.installedSha256, checksum.toLowerCase());
  },
);

test(
  "configure-install replaces a non-managed installPath with the managed tk and leaves the user binary untouched",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const customTk = join(fixture.external, "tk");
    writeValidTkLikeCommand(customTk);
    const customBefore = readFileSync(customTk, "utf8");
    const { archivePath, checksum } = createTicketArchive(fixture);
    const fetchSentinel = join(fixture.dir, "fetch-called");
    const preload = writeFetchPreload(fixture);
    const target = join(fixture.agent, "bin", "tk");
    writeFileSync(
      settings,
      `${JSON.stringify({ tlh: { tickets: { installPath: customTk, installedSha256: "a".repeat(64) } } })}\n`,
    );

    const result = runTickets(
      [
        "--settings",
        settings,
        "--agent-dir",
        fixture.agent,
        ...unsafeTicketSourceArgs({ checksum }),
        "configure-install",
      ],
      {
        env: {
          HOME: fixture.home,
          TLH_TEST_ARCHIVE: archivePath,
          TLH_TEST_FETCH_SENTINEL: fetchSentinel,
        },
        nodeArgs: ["--import", preload],
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(fetchSentinel, "utf8"), fixtureTicketSourceUrl);
    assert.equal(readFileSync(customTk, "utf8"), customBefore);
    const written = JSON.parse(readFileSync(settings, "utf8"));
    assert.equal(written.tlh.tickets.installPath, target);
    assert.equal(written.tlh.tickets.installedSha256, checksum.toLowerCase());
  },
);

test(
  "configure-install installs managed tk instead of adopting a PATH tk",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const pathDir = join(fixture.external, "bin");
    mkdirSync(pathDir, { recursive: true });
    const pathTk = join(pathDir, "tk");
    writeValidTkLikeCommand(pathTk);
    const pathBefore = readFileSync(pathTk, "utf8");
    const { archivePath, checksum } = createTicketArchive(fixture);
    const preload = writeFetchPreload(fixture);
    const target = join(fixture.agent, "bin", "tk");

    const result = runTickets(
      [
        "--settings",
        settings,
        "--agent-dir",
        fixture.agent,
        ...unsafeTicketSourceArgs({ checksum }),
        "configure-install",
      ],
      {
        env: {
          HOME: fixture.home,
          PATH: `${pathDir}:/usr/bin:/bin`,
          TLH_TEST_ARCHIVE: archivePath,
          TLH_TEST_FETCH_SENTINEL: join(fixture.dir, "fetch-called"),
        },
        nodeArgs: ["--import", preload],
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(target), true);
    assert.equal(readFileSync(pathTk, "utf8"), pathBefore);
    const written = JSON.parse(readFileSync(settings, "utf8"));
    assert.equal(written.tlh.tickets.installPath, target);
    assert.equal(written.tlh.tickets.installedSha256, checksum.toLowerCase());
  },
);

test(
  "configure-install falls back to a PATH tk with a warning when managed install fails",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const pathDir = join(fixture.external, "bin");
    mkdirSync(pathDir, { recursive: true });
    const pathTk = join(pathDir, "tk");
    writeValidTkLikeCommand(pathTk);
    const preload = join(fixture.dir, "fail-fetch.mjs");
    writeFileSync(
      preload,
      `globalThis.fetch = async () => { throw new Error("managed tk unavailable"); };\n`,
    );

    const result = runTickets(
      ["--settings", settings, "--agent-dir", fixture.agent, "configure-install"],
      {
        env: { HOME: fixture.home, PATH: `${pathDir}:/usr/bin:/bin` },
        nodeArgs: ["--import", preload],
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /managed tk install failed/);
    const written = JSON.parse(readFileSync(settings, "utf8"));
    assert.equal(written.tlh.tickets.enabled, true);
    assert.equal(written.tlh.tickets.installPath, pathTk);
    assert.equal(Object.hasOwn(written.tlh.tickets, "installedSha256"), false);
  },
);

test(
  "configure-install --dry-run writes nothing and does not install managed tk",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const settings = join(fixture.agent, "settings.json");
    const { checksum } = createTicketArchive(fixture);
    const target = join(fixture.agent, "bin", "tk");

    const result = runTickets(
      [
        "--settings",
        settings,
        "--agent-dir",
        fixture.agent,
        "--dry-run",
        ...unsafeTicketSourceArgs({ checksum }),
        "configure-install",
      ],
      { env: { HOME: fixture.home, PATH: "/usr/bin:/bin" } },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(settings), false);
    assert.equal(existsSync(target), false);
  },
);

test("configure-install does not reinstall managed tk when installedSha256 already matches the canonical pin", () => {
  const fixture = tempFixture();
  const settings = join(fixture.agent, "settings.json");
  const { checksum } = createTicketArchive(fixture);
  const target = join(fixture.agent, "bin", "tk");
  mkdirSync(dirname(target), { recursive: true });
  writeValidTkLikeCommand(target);
  writeFileSync(
    settings,
    `${JSON.stringify({ tlh: { tickets: { enabled: true, installPath: target, installedSha256: checksum } } })}\n`,
  );

  const fetchSentinel = join(fixture.dir, "fetch-called");
  const preload = join(fixture.dir, "fail-fetch.mjs");
  writeFileSync(
    preload,
    `import { writeFileSync } from "node:fs";
globalThis.fetch = async () => {
	writeFileSync(${JSON.stringify(fetchSentinel)}, "called");
	throw new Error("fetch should not be called");
};
`,
  );

  const result = runTickets(
    [
      "--settings",
      settings,
      "--agent-dir",
      fixture.agent,
      "--target",
      target,
      ...unsafeTicketSourceArgs({ checksum }),
      "configure-install",
    ],
    {
      env: { HOME: fixture.home },
      nodeArgs: ["--import", preload],
    },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(fetchSentinel), false, "fresh pin must not trigger a reinstall");
  const written = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(written.tlh.tickets.installedSha256, checksum.toLowerCase());
});

function userTkFixture(settingsTickets, { validUser = true } = {}) {
  const fixture = tempFixture();
  const settings = join(fixture.agent, "settings.json");
  const userTk = join(fixture.external, "tk");
  if (validUser) writeValidTkLikeCommand(userTk);
  const archive = createTicketArchive(fixture);
  const preload = writeFetchPreload(fixture);
  const fetchSentinel = join(fixture.dir, "fetch-called");
  writeFileSync(
    settings,
    `${JSON.stringify({ tlh: { tickets: { enabled: true, installPath: userTk, ...settingsTickets } } })}\n`,
  );
  const run = () =>
    runTickets(
      [
        "--settings",
        settings,
        "--agent-dir",
        fixture.agent,
        ...unsafeTicketSourceArgs({ checksum: archive.checksum }),
        "configure-install",
      ],
      {
        env: {
          HOME: fixture.home,
          PATH: "",
          TLH_TEST_ARCHIVE: archive.archivePath,
          TLH_TEST_FETCH_SENTINEL: fetchSentinel,
        },
        nodeArgs: ["--import", preload],
      },
    );
  return { fixture, settings, userTk, fetchSentinel, run, checksum: archive.checksum };
}

test("enable --install-path records user source; enable without path keeps it", () => {
  const fixture = tempFixture();
  const settings = join(fixture.agent, "settings.json");
  const userTk = join(fixture.external, "tk");
  writeValidTkLikeCommand(userTk);
  const enabled = runTickets(
    ["--settings", settings, "--agent-dir", fixture.agent, "--install-path", userTk, "enable"],
    { env: { HOME: fixture.home, PATH: "" } },
  );
  assert.equal(enabled.status, 0, enabled.stderr);
  let written = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(written.tlh.tickets.installPath, userTk);
  assert.equal(written.tlh.tickets.installPathSource, "user");

  const repeated = runTickets(["--settings", settings, "--agent-dir", fixture.agent, "enable"], {
    env: { HOME: fixture.home, PATH: "" },
  });
  assert.equal(repeated.status, 0, repeated.stderr);
  written = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(written.tlh.tickets.installPath, userTk);
  assert.equal(written.tlh.tickets.installPathSource, "user");
});

function enableWithManagedCopy(userTkOptions, extraArgs = () => []) {
  const context = userTkFixture({ installPathSource: "user" }, userTkOptions);
  const { fixture, settings } = context;
  const target = join(fixture.agent, "bin", "tk");
  mkdirSync(dirname(target), { recursive: true });
  writeValidTkLikeCommand(target);
  const result = runTickets(
    ["--settings", settings, "--agent-dir", fixture.agent, ...extraArgs(target), "enable"],
    { env: { HOME: fixture.home, PATH: "" } },
  );
  assert.equal(result.status, 0, result.stderr);
  const written = JSON.parse(readFileSync(settings, "utf8"));
  return { target, written };
}

test("enable without path drops user source when the saved custom tk is invalid", () => {
  const { target, written } = enableWithManagedCopy({ validUser: false });
  assert.equal(written.tlh.tickets.installPath, target);
  assert.equal(written.tlh.tickets.installPathSource, undefined);
});

test("enable --install-path with the managed target drops user source", () => {
  const { target, written } = enableWithManagedCopy({}, (managed) => ["--install-path", managed]);
  assert.equal(written.tlh.tickets.installPath, target);
  assert.equal(written.tlh.tickets.installPathSource, undefined);
});

test("configure-install after a repeated enable keeps the custom tk", () => {
  const { fixture, settings, userTk, fetchSentinel, run } = userTkFixture({
    installPathSource: "user",
  });
  const enabled = runTickets(["--settings", settings, "--agent-dir", fixture.agent, "enable"], {
    env: { HOME: fixture.home, PATH: "" },
  });
  assert.equal(enabled.status, 0, enabled.stderr);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(fetchSentinel), false);
  assert.equal(existsSync(join(fixture.agent, "bin", "tk")), false);
  const written = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(written.tlh.tickets.installPath, userTk);
  assert.equal(written.tlh.tickets.installPathSource, "user");
});

test("configure-install keeps a valid user-chosen tk without installing", () => {
  const { fixture, settings, userTk, fetchSentinel, run } = userTkFixture({
    installPathSource: "user",
    installedSha256: "0".repeat(64),
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(fetchSentinel), false);
  assert.equal(existsSync(join(fixture.agent, "bin", "tk")), false);
  const written = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(written.tlh.tickets.installPath, userTk);
  assert.equal(written.tlh.tickets.installPathSource, "user");
  assert.equal(written.tlh.tickets.installedSha256, undefined);
});

test("configure-install replaces an invalid user-chosen tk with the managed copy", () => {
  const { fixture, settings, run, checksum } = userTkFixture(
    { installPathSource: "user" },
    { validUser: false },
  );
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /user-chosen tk is no longer valid/);
  const target = join(fixture.agent, "bin", "tk");
  assert.equal(existsSync(target), true);
  const written = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(written.tlh.tickets.installPath, target);
  assert.equal(written.tlh.tickets.installPathSource, undefined);
  assert.equal(written.tlh.tickets.installedSha256, checksum.toLowerCase());
});
