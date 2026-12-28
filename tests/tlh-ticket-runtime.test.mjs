import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import { createJiti } from "jiti";

import { withEnv } from "./test-fixture-helpers.mjs";
import {
  createToolCallContext,
  registerRuntimeHarness,
} from "./the-last-harness-primary-agent-runtime-test-helpers.mjs";

const jiti = createJiti(import.meta.url);
const { activateTlhTicketRuntime, activateTlhTicketSessionScope, findValidTlhTicketCommand } =
  await jiti.import("../extensions/the-last-harness/tickets.ts");

function resetTicketRuntimeTestState() {
  delete process.env.TICKETS_DIR;
  delete process.env.TLH_TICKETS_DIR_AUTO;
}

const _tmpDirs = [];
after(() => {
  for (const d of _tmpDirs) rmSync(d, { recursive: true, force: true });
});

test.beforeEach(resetTicketRuntimeTestState);
test.afterEach(resetTicketRuntimeTestState);

function tempFixture() {
  const dir = mkdtempSync(join(tmpdir(), "tlh-ticket-runtime-test-"));
  _tmpDirs.push(dir);
  const agent = join(dir, "agent");
  const external = join(dir, "external");
  mkdirSync(agent, { recursive: true });
  mkdirSync(external, { recursive: true });
  return { dir, agent, external };
}

function writeFakeTk(path, label) {
  writeFileSync(
    path,
    `#!/bin/sh
case "\${1:-}" in
  help|--help|-h)
    echo "tk - ${label} ticket system"
    echo "Usage: tk <command> [args]"
    echo "Tickets stored as markdown files in .tickets/"
    exit 0
    ;;
  *)
    echo "${label}:\${1:-}"
    exit 0
    ;;
esac
`,
  );
  chmodSync(path, 0o755);
}

function countedTkSource(log, exitCode = 0) {
  return `#!/bin/sh
echo run >> ${JSON.stringify(log)}
echo "Usage: tk <command> [args]"
echo "ticket system"
exit ${exitCode}
`;
}

// Renamed into place so each version has its own inode, whatever the timestamp resolution.
function writeCountedTk(path, log, exitCode = 0) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.new`, countedTkSource(log, exitCode));
  chmodSync(`${path}.new`, 0o755);
  renameSync(`${path}.new`, path);
  return path;
}

function tkRuns(log) {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0;
}

function writeFakeGit(path, logPath, repoRoots) {
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\n' "$PWD" >> ${JSON.stringify(logPath)}
if [ "\${1:-}" = "rev-parse" ] && [ "\${2:-}" = "--show-toplevel" ]; then
  case "$PWD" in
${repoRoots.map(({ repoRoot, nestedCwd }) => `    ${JSON.stringify(nestedCwd)}|${JSON.stringify(repoRoot)}) printf '%s\\n' ${JSON.stringify(repoRoot)}; exit 0 ;;`).join("\n")}
  esac
fi
exit 1
`,
  );
  chmodSync(path, 0o755);
}

function withPath(path, fn) {
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = path;
    return fn();
  } finally {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  }
}

function pathEntries() {
  return (process.env.PATH || "").split(delimiter).filter(Boolean);
}

function withTicketsDir(value, fn) {
  const previous = process.env.TICKETS_DIR;
  try {
    if (value === undefined) {
      delete process.env.TICKETS_DIR;
    } else {
      process.env.TICKETS_DIR = value;
    }
    return fn();
  } finally {
    if (previous === undefined) {
      delete process.env.TICKETS_DIR;
    } else {
      process.env.TICKETS_DIR = previous;
    }
  }
}

function runGit(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
}

test(
  "ticket session scope resolves nested git worktrees to repo .tickets and ignores ancestor stores",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const repoRoot = join(fixture.dir, "repo");
    const nestedCwd = join(repoRoot, "packages", "app");
    mkdirSync(join(fixture.dir, ".tickets"), { recursive: true });
    mkdirSync(nestedCwd, { recursive: true });
    writeFileSync(join(fixture.dir, ".tickets", "ignored.md"), "ignore\n");
    runGit(repoRoot, "init");

    withTicketsDir(undefined, () => {
      const expected = join(realpathSync(repoRoot), ".tickets");
      const scoped = activateTlhTicketSessionScope(nestedCwd);
      assert.equal(scoped, expected);
      assert.equal(process.env.TICKETS_DIR, expected);
    });
  },
);

test(
  "ticket session scope falls back to cwd outside git and preserves explicit TICKETS_DIR",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const outsideGit = join(fixture.dir, "scratch");
    mkdirSync(outsideGit, { recursive: true });

    withTicketsDir(undefined, () => {
      assert.equal(activateTlhTicketSessionScope(outsideGit), join(outsideGit, ".tickets"));
      assert.equal(process.env.TICKETS_DIR, join(outsideGit, ".tickets"));
    });

    withTicketsDir(join(fixture.dir, "custom-tickets"), () => {
      assert.equal(activateTlhTicketSessionScope(outsideGit), join(fixture.dir, "custom-tickets"));
      assert.equal(process.env.TICKETS_DIR, join(fixture.dir, "custom-tickets"));
    });
  },
);

test(
  "ticket session scope memoizes auto-scoped dirs for an unchanged cwd and updates for a different cwd",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const firstRepo = join(fixture.dir, "repo-one");
    const secondRepo = join(fixture.dir, "repo-two");
    const firstNestedCwd = join(firstRepo, "packages", "app");
    const secondNestedCwd = join(secondRepo, "packages", "app");
    const fakeBin = join(fixture.dir, "fake-bin");
    const gitLog = join(fixture.dir, "git.log");
    mkdirSync(firstNestedCwd, { recursive: true });
    mkdirSync(secondNestedCwd, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    runGit(firstRepo, "init");
    runGit(secondRepo, "init");
    writeFakeGit(join(fakeBin, "git"), gitLog, [
      { repoRoot: realpathSync(firstRepo), nestedCwd: realpathSync(firstNestedCwd) },
      { repoRoot: realpathSync(secondRepo), nestedCwd: realpathSync(secondNestedCwd) },
    ]);

    withTicketsDir(undefined, () => {
      const firstExpected = join(realpathSync(firstRepo), ".tickets");
      const secondExpected = join(realpathSync(secondRepo), ".tickets");
      withPath([fakeBin, process.env.PATH || ""].filter(Boolean).join(delimiter), () => {
        const firstRealNestedCwd = realpathSync(firstNestedCwd);
        const secondRealNestedCwd = realpathSync(secondNestedCwd);
        assert.equal(activateTlhTicketSessionScope(firstNestedCwd), firstExpected);
        assert.equal(activateTlhTicketSessionScope(firstNestedCwd), firstExpected);
        assert.deepEqual(readFileSync(gitLog, "utf8").trim().split(/\r?\n/).filter(Boolean), [
          firstRealNestedCwd,
        ]);

        assert.equal(activateTlhTicketSessionScope(secondNestedCwd), secondExpected);
        assert.deepEqual(readFileSync(gitLog, "utf8").trim().split(/\r?\n/).filter(Boolean), [
          firstRealNestedCwd,
          secondRealNestedCwd,
        ]);
      });
    });
  },
);

test(
  "ticket session scope updates prior auto-scoped dirs but preserves explicit TICKETS_DIR",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const firstRepo = join(fixture.dir, "repo-one");
    const secondRepo = join(fixture.dir, "repo-two");
    const firstNestedCwd = join(firstRepo, "packages", "app");
    const secondNestedCwd = join(secondRepo, "packages", "app");
    mkdirSync(firstNestedCwd, { recursive: true });
    mkdirSync(secondNestedCwd, { recursive: true });
    const explicitTicketsDir = join(fixture.dir, "custom-tickets");
    mkdirSync(explicitTicketsDir, { recursive: true });
    mkdirSync(join(fixture.dir, ".tickets"), { recursive: true });
    writeFileSync(join(fixture.dir, ".tickets", "ignored.md"), "ignore\n");
    writeFileSync(join(explicitTicketsDir, "keep.md"), "keep\n");
    writeFileSync(join(firstRepo, "README.md"), "first\n");
    writeFileSync(join(secondRepo, "README.md"), "second\n");
    runGit(firstRepo, "init");
    runGit(secondRepo, "init");

    withTicketsDir(undefined, () => {
      const firstExpected = join(realpathSync(firstRepo), ".tickets");
      const secondExpected = join(realpathSync(secondRepo), ".tickets");
      assert.equal(activateTlhTicketSessionScope(firstNestedCwd), firstExpected);
      assert.equal(process.env.TICKETS_DIR, firstExpected);

      assert.equal(activateTlhTicketSessionScope(secondNestedCwd), secondExpected);
      assert.equal(process.env.TICKETS_DIR, secondExpected);
    });

    withTicketsDir(explicitTicketsDir, () => {
      assert.equal(activateTlhTicketSessionScope(firstNestedCwd), explicitTicketsDir);
      assert.equal(process.env.TICKETS_DIR, explicitTicketsDir);
    });
  },
);

test(
  "ticket runtime prepends an external configured tk path outside PATH",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const externalTk = join(fixture.external, "tk");
    writeFakeTk(externalTk, "external-configured");

    withPath("", () => {
      const command = activateTlhTicketRuntime(
        { tlh: { tickets: { installPath: externalTk } } },
        fixture.agent,
      );

      assert.equal(command, externalTk);
      assert.deepEqual(pathEntries(), [fixture.external]);

      const result = spawnSync("tk", ["status"], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr || String(result.error));
      assert.match(result.stdout, /external-configured:status/);
    });
  },
);

test(
  "ticket runtime treats legacy disabled settings as enabled",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const externalTk = join(fixture.external, "tk");
    writeFakeTk(externalTk, "legacy-disabled-configured");

    withPath("", () => {
      const command = activateTlhTicketRuntime(
        { tlh: { tickets: { enabled: false, installPath: externalTk } } },
        fixture.agent,
      );

      assert.equal(command, externalTk);
      assert.deepEqual(pathEntries(), [fixture.external]);

      const result = spawnSync("tk", ["status"], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr || String(result.error));
      assert.match(result.stdout, /legacy-disabled-configured:status/);
    });
  },
);

test(
  "ticket runtime prepends managed agent bin tk when no external path is configured",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const managedBin = join(fixture.agent, "bin");
    mkdirSync(managedBin, { recursive: true });
    writeFakeTk(join(managedBin, "tk"), "managed-agent-bin");

    withPath("", () => {
      const command = activateTlhTicketRuntime({}, fixture.agent);

      assert.equal(command, join(managedBin, "tk"));
      assert.deepEqual(pathEntries(), [managedBin]);

      const result = spawnSync("tk", ["ready"], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr || String(result.error));
      assert.match(result.stdout, /managed-agent-bin:ready/);
    });
  },
);

test(
  "spawned tk commands inherit the session ticket scope",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const repoRoot = join(fixture.dir, "repo");
    const nestedCwd = join(repoRoot, "nested");
    const managedBin = join(fixture.agent, "bin");
    mkdirSync(nestedCwd, { recursive: true });
    mkdirSync(managedBin, { recursive: true });
    runGit(repoRoot, "init");
    writeFileSync(
      join(managedBin, "tk"),
      `#!/bin/sh
case "\${1:-}" in
  help|--help|-h)
    echo "tk - inherited ticket system"
    echo "Usage: tk <command> [args]"
    echo "Tickets stored as markdown files in .tickets/"
    exit 0
    ;;
  *)
    printf '%s\n' "\${TICKETS_DIR:-unset}"
    exit 0
    ;;
esac
`,
    );
    chmodSync(join(managedBin, "tk"), 0o755);

    withTicketsDir(undefined, () => {
      const expected = join(realpathSync(repoRoot), ".tickets");
      activateTlhTicketSessionScope(nestedCwd);
      withPath("", () => {
        const command = activateTlhTicketRuntime({}, fixture.agent);
        assert.equal(command, join(managedBin, "tk"));
        assert.equal(process.env.TICKETS_DIR, expected);

        const result = spawnSync("tk", ["status"], { cwd: nestedCwd, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr || String(result.error));
        assert.equal(result.stdout.trim(), expected);
      });
    });
  },
);

test(
  "ticket runtime ignores configured commands whose basename is not tk",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const externalTicket = join(fixture.external, "ticket");
    const sentinel = join(fixture.dir, "non-tk-called");
    writeFileSync(
      externalTicket,
      `#!/bin/sh
printf called > ${JSON.stringify(sentinel)}
echo "Usage: tk <command> [args]"
echo "ticket system"
exit 0
`,
    );
    chmodSync(externalTicket, 0o755);

    withPath("", () => {
      const command = activateTlhTicketRuntime(
        { tlh: { tickets: { installPath: externalTicket } } },
        fixture.agent,
      );

      assert.equal(command, undefined);
      assert.equal(process.env.PATH, "");
      assert.equal(existsSync(sentinel), false);
    });
  },
);

test(
  "ticket session scope re-scopes inherited marked TICKETS_DIR, preserves unmarked or mismatched values",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const otherRepo = join(fixture.dir, "other");
    const repo = join(fixture.dir, "repo");
    const nested = join(repo, "packages", "app");
    mkdirSync(otherRepo, { recursive: true });
    mkdirSync(nested, { recursive: true });
    runGit(otherRepo, "init");
    runGit(repo, "init");
    const otherStore = join(realpathSync(otherRepo), ".tickets");
    const expected = join(realpathSync(repo), ".tickets");

    // (1) inherited marked value from another worktree is re-scoped.
    process.env.TICKETS_DIR = otherStore;
    process.env.TLH_TICKETS_DIR_AUTO = otherStore;
    assert.equal(activateTlhTicketSessionScope(repo), expected);
    assert.equal(process.env.TICKETS_DIR, expected);
    assert.equal(process.env.TLH_TICKETS_DIR_AUTO, expected);

    // (4) subdirectory of the same repo resolves to the same store.
    assert.equal(activateTlhTicketSessionScope(nested), expected);
    assert.equal(process.env.TLH_TICKETS_DIR_AUTO, expected);

    // (2) inherited unmarked value is preserved.
    delete process.env.TLH_TICKETS_DIR_AUTO;
    process.env.TICKETS_DIR = otherStore;
    assert.equal(activateTlhTicketSessionScope(repo), otherStore);
    assert.equal(process.env.TICKETS_DIR, otherStore);
    assert.equal(process.env.TLH_TICKETS_DIR_AUTO, undefined);

    // (3) marker differing from TICKETS_DIR: preserve value, remove marker.
    process.env.TICKETS_DIR = otherStore;
    process.env.TLH_TICKETS_DIR_AUTO = expected;
    assert.equal(activateTlhTicketSessionScope(repo), otherStore);
    assert.equal(process.env.TICKETS_DIR, otherStore);
    assert.equal(process.env.TLH_TICKETS_DIR_AUTO, undefined);
  },
);

test(
  "ticket session scope skips git for repeat calls with the same cwd but rescopes on cwd change",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = tempFixture();
    const repoA = join(fixture.dir, "a");
    const repoB = join(fixture.dir, "b");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    runGit(repoA, "init");
    runGit(repoB, "init");
    const expectedA = join(realpathSync(repoA), ".tickets");
    const expectedB = join(realpathSync(repoB), ".tickets");
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const shimDir = join(fixture.dir, "shim");
    const countFile = join(fixture.dir, "git-count");
    mkdirSync(shimDir);
    writeFileSync(
      join(shimDir, "git"),
      `#!/bin/sh\necho x >> "${countFile}"\nexec "${realGit}" "$@"\n`,
      {
        mode: 0o755,
      },
    );
    const count = () =>
      existsSync(countFile)
        ? readFileSync(countFile, "utf8").split("\n").filter(Boolean).length
        : 0;
    const originalPath = process.env.PATH;
    process.env.PATH = `${shimDir}${delimiter}${originalPath}`;
    try {
      delete process.env.TICKETS_DIR;
      delete process.env.TLH_TICKETS_DIR_AUTO;
      assert.equal(activateTlhTicketSessionScope(repoA), expectedA);
      assert.equal(count(), 1);
      assert.equal(activateTlhTicketSessionScope(repoA), expectedA);
      assert.equal(count(), 1);
      assert.equal(activateTlhTicketSessionScope(repoB), expectedB);
      assert.equal(count(), 2);
    } finally {
      process.env.PATH = originalPath;
    }
  },
);

test(
  "ticket runtime runs an unchanged tk once and keeps moving its directory to the front of PATH",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const log = join(fixture.dir, "tk.log");
    const managedTk = writeCountedTk(join(fixture.agent, "bin", "tk"), log);
    const managedFirst = [dirname(managedTk), fixture.external].join(delimiter);
    const managedLast = [fixture.external, dirname(managedTk)].join(delimiter);

    withPath(managedFirst, () => {
      for (let prompt = 0; prompt < 5; prompt += 1) {
        assert.equal(activateTlhTicketRuntime({}, fixture.agent), managedTk);
        assert.equal(process.env.PATH, managedFirst);
      }
      assert.equal(tkRuns(log), 1);

      for (let prompt = 0; prompt < 3; prompt += 1) {
        process.env.PATH = managedLast;
        assert.equal(activateTlhTicketRuntime({}, fixture.agent), managedTk);
        assert.equal(process.env.PATH, managedFirst);
      }
      assert.equal(tkRuns(log), 2);
    });
  },
);

test(
  "before_agent_start does not run an unchanged tk again on later prompts",
  { skip: process.platform === "win32" },
  async () => {
    const fixture = tempFixture();
    const log = join(fixture.dir, "tk.log");
    const managedTk = writeCountedTk(join(fixture.agent, "bin", "tk"), log);
    const env = {
      HOME: fixture.dir,
      PI_CODING_AGENT_DIR: fixture.agent,
      PATH: [dirname(managedTk), process.env.PATH].join(delimiter),
    };

    await withEnv(env, async () => {
      const { beforeAgentStart } = registerRuntimeHarness();
      const ctx = createToolCallContext([], undefined, { cwd: fixture.external });
      for (let prompt = 0; prompt < 3; prompt += 1) {
        await beforeAgentStart({ systemPrompt: "base prompt" }, ctx);
      }
      assert.equal(tkRuns(log), 1);
    });
  },
);

test(
  "ticket runtime notices every change to a tk file it already accepted",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const log = join(fixture.dir, "tk.log");
    const tk = join(fixture.agent, "bin", "tk");
    const broken = writeCountedTk(join(fixture.dir, "broken", "tk"), log, 1);
    const working = writeCountedTk(join(fixture.dir, "working", "tk"), log);
    const mtime = new Date(1_700_000_000_000);
    const install = () => {
      writeCountedTk(tk, log);
      utimesSync(tk, mtime, mtime);
    };
    const changes = [
      [
        "rewritten in place with the same size and mtime",
        install,
        () => {
          const before = statSync(tk, { bigint: true });
          let after;
          do {
            writeFileSync(tk, countedTkSource(log, 1));
            utimesSync(tk, mtime, mtime);
            after = statSync(tk, { bigint: true });
          } while (after.ctimeNs === before.ctimeNs);
          for (const field of ["ino", "size", "mode", "mtimeNs"]) {
            assert.equal(after[field], before[field], field);
          }
        },
      ],
      ["replaced by a rename", install, () => writeCountedTk(tk, log, 1)],
      ["no longer executable", install, () => chmodSync(tk, 0o644)],
      ["deleted", install, () => rmSync(tk)],
      [
        "symlink retargeted",
        () => symlinkSync(working, tk),
        () => {
          rmSync(tk);
          symlinkSync(broken, tk);
        },
      ],
    ];

    withPath("", () => {
      for (const [change, setUp, apply] of changes) {
        rmSync(tk, { force: true });
        setUp();
        assert.equal(activateTlhTicketRuntime({}, fixture.agent), tk, `before: ${change}`);
        assert.equal(activateTlhTicketRuntime({}, fixture.agent), tk, `unchanged: ${change}`);
        apply();
        assert.equal(activateTlhTicketRuntime({}, fixture.agent), undefined, change);
      }
      rmSync(tk);
      install();
      assert.equal(activateTlhTicketRuntime({}, fixture.agent), tk, "reinstalled");
    });
  },
);

test(
  "ticket runtime notices a tk replaced while it was being checked",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const log = join(fixture.dir, "tk.log");
    const tk = writeCountedTk(join(fixture.agent, "bin", "tk"), log);
    const next = writeCountedTk(join(fixture.dir, "next", "tk"), log, 1);
    writeFileSync(
      tk,
      countedTkSource(log).replace("exit 0", `/bin/mv ${JSON.stringify(next)} "$0"\nexit 0`),
    );

    withPath(dirname(tk), () => {
      assert.equal(activateTlhTicketRuntime({}, fixture.agent), tk);
      assert.equal(activateTlhTicketRuntime({}, fixture.agent), undefined);
    });
  },
);

test(
  "ticket runtime follows installPath and agent dir changes",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const log = join(fixture.dir, "tk.log");
    const [first, second, managed, otherManaged] = [
      join(fixture.dir, "first", "tk"),
      join(fixture.dir, "second", "tk"),
      join(fixture.agent, "bin", "tk"),
      join(fixture.dir, "other-agent", "bin", "tk"),
    ].map((path) => writeCountedTk(path, log));
    const activate = (installPath, agentDir = fixture.agent) =>
      activateTlhTicketRuntime({ tlh: { tickets: { installPath } } }, agentDir);

    withPath("", () => {
      assert.equal(activate(first), first);
      assert.equal(activate(first), first);
      assert.equal(activate(second), second);
      assert.equal(activate(undefined), managed);
      assert.equal(activate(undefined, dirname(dirname(otherManaged))), otherManaged);
      assert.deepEqual(pathEntries().slice(0, 4), [
        dirname(otherManaged),
        dirname(managed),
        dirname(second),
        dirname(first),
      ]);
    });
  },
);

test(
  "ticket runtime rechecks a PATH tk when PATH or an earlier directory changes",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const log = join(fixture.dir, "tk.log");
    const early = join(fixture.dir, "early", "tk");
    const late = writeCountedTk(join(fixture.dir, "late", "tk"), log);
    mkdirSync(dirname(early));
    const activate = () => activateTlhTicketRuntime({}, fixture.agent);

    withPath([dirname(early), dirname(late)].join(delimiter), () => {
      for (let prompt = 0; prompt < 3; prompt += 1) assert.equal(activate(), "tk");
      assert.equal(tkRuns(log), 1);

      for (const block of [() => writeCountedTk(early, log, 1), () => symlinkSync(early, early)]) {
        block();
        assert.equal(activate(), undefined, "a failing tk now comes first");
        rmSync(early);
        assert.equal(activate(), "tk", "the first one is gone again");
      }

      process.env.PATH = dirname(early);
      assert.equal(activate(), undefined, "PATH no longer has a tk");
      process.env.PATH = dirname(late);
      assert.equal(activate(), "tk", "PATH has one again");

      rmSync(late);
      assert.equal(activate(), undefined, "tk was deleted");
    });
  },
);

test(
  "ticket runtime tracks the PATH tk that runs, not an earlier one that cannot start",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const log = join(fixture.dir, "tk.log");
    const managedTk = join(fixture.agent, "bin", "tk");
    const pathTk = join(fixture.external, "tk");
    const cannotStart = {
      "missing interpreter"() {
        writeCountedTk(managedTk, log);
        writeFileSync(managedTk, countedTkSource(log).replace("/bin/sh", "/nonexistent/sh"));
      },
      "not executable"() {
        chmodSync(writeCountedTk(managedTk, log), 0o644);
      },
      directory() {
        mkdirSync(managedTk, { recursive: true });
      },
    };
    const path = [fixture.dir, dirname(managedTk), fixture.external].join(delimiter);

    withPath(path, () => {
      for (const [reason, block] of Object.entries(cannotStart)) {
        rmSync(managedTk, { recursive: true, force: true });
        block();
        writeCountedTk(pathTk, log);
        for (let prompt = 0; prompt < 2; prompt += 1) {
          assert.equal(activateTlhTicketRuntime({}, fixture.agent), "tk", reason);
          assert.equal(process.env.PATH, path, reason);
        }
        writeCountedTk(pathTk, log, 1);
        assert.equal(activateTlhTicketRuntime({}, fixture.agent), undefined, reason);
      }
    });
  },
);

test(
  "ticket runtime rechecks tk when PATH stops providing its interpreter",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const log = join(fixture.dir, "tk.log");
    const managedTk = writeCountedTk(join(fixture.agent, "bin", "tk"), log);
    writeFileSync(managedTk, countedTkSource(log).replace("/bin/sh", "/usr/bin/env tlh-test-sh"));
    symlinkSync("/bin/sh", join(fixture.external, "tlh-test-sh"));

    withPath(fixture.external, () => {
      assert.equal(activateTlhTicketRuntime({}, fixture.agent), managedTk);
      process.env.PATH = fixture.dir;
      assert.equal(activateTlhTicketRuntime({}, fixture.agent), undefined);
    });
  },
);

test(
  "ticket runtime never remembers a failed check",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const brokenLog = join(fixture.dir, "broken.log");
    const pathLog = join(fixture.dir, "path.log");
    const managedTk = join(fixture.agent, "bin", "tk");

    withPath(fixture.external, () => {
      assert.equal(activateTlhTicketRuntime({}, fixture.agent), undefined, "nothing installed");
      writeCountedTk(join(fixture.external, "tk"), pathLog);
      assert.equal(activateTlhTicketRuntime({}, fixture.agent), "tk", "installed mid-session");

      writeCountedTk(managedTk, brokenLog, 1);
      for (let prompt = 0; prompt < 3; prompt += 1) {
        assert.equal(activateTlhTicketRuntime({}, fixture.agent), "tk");
        assert.equal(process.env.PATH, fixture.external);
      }
      assert.equal(tkRuns(brokenLog), 3);
      assert.equal(tkRuns(pathLog), 1);

      writeCountedTk(managedTk, brokenLog);
      assert.equal(activateTlhTicketRuntime({}, fixture.agent), managedTk, "repaired");
    });
  },
);

test(
  "finding a tk outside the prompt path always runs it",
  { skip: process.platform === "win32" },
  () => {
    const fixture = tempFixture();
    const log = join(fixture.dir, "tk.log");
    const managedTk = writeCountedTk(join(fixture.agent, "bin", "tk"), log);

    withPath("", () => {
      activateTlhTicketRuntime({}, fixture.agent);
      const runs = tkRuns(log);
      const path = process.env.PATH;
      for (let call = 1; call <= 3; call += 1) {
        assert.equal(findValidTlhTicketCommand({}, fixture.agent), managedTk);
        assert.equal(tkRuns(log), runs + call);
      }
      assert.equal(process.env.PATH, path);
    });
  },
);

test("auto ticket scope discovers a new parent worktree at the same cwd", () => {
  const { dir, agent } = tempFixture();
  assert.equal(activateTlhTicketSessionScope(agent), join(agent, ".tickets"));
  runGit(dir, "init");
  assert.equal(activateTlhTicketSessionScope(agent), join(realpathSync(dir), ".tickets"));
});

test("failed Git probes preserve the current ticket store until a successful retry", async () => {
  const { dir, agent, external } = tempFixture();
  runGit(dir, "init");
  const parent = join(realpathSync(dir), ".tickets");
  assert.equal(activateTlhTicketSessionScope(agent), parent);
  runGit(agent, "init");

  const assertPreserved = () => {
    assert.equal(activateTlhTicketSessionScope(agent), parent);
    assert.equal(process.env.TICKETS_DIR, parent);
    assert.equal(process.env.TLH_TICKETS_DIR_AUTO, parent);
  };
  withPath(external, assertPreserved);
  // An invalid GIT_DIR also exits 128, even though the worktree still exists.
  await withEnv({ GIT_DIR: join(dir, "missing") }, assertPreserved);
  assert.equal(activateTlhTicketSessionScope(agent), join(realpathSync(agent), ".tickets"));
});

test("confirmed worktree removal releases the previous ticket store", () => {
  const { dir, agent } = tempFixture();
  runGit(dir, "init");
  assert.equal(activateTlhTicketSessionScope(agent), join(realpathSync(dir), ".tickets"));
  renameSync(join(dir, ".git"), join(dir, "saved-git"));
  assert.equal(activateTlhTicketSessionScope(agent), join(agent, ".tickets"));
});

test("moving within the cached worktree keeps its store while Git is unavailable", () => {
  const { dir, agent, external } = tempFixture();
  runGit(dir, "init");
  const parent = join(realpathSync(dir), ".tickets");
  assert.equal(activateTlhTicketSessionScope(agent), parent);
  withPath(agent, () => {
    assert.equal(activateTlhTicketSessionScope(external), parent);
    assert.equal(process.env.TICKETS_DIR, parent);
    assert.equal(process.env.TLH_TICKETS_DIR_AUTO, parent);
  });

  runGit(external, "init");
  withPath(agent, () => assert.equal(activateTlhTicketSessionScope(external), parent));
  assert.equal(activateTlhTicketSessionScope(external), join(realpathSync(external), ".tickets"));
});

test("moving into a nested bare repository releases the parent ticket store", () => {
  const { dir, agent, external } = tempFixture();
  runGit(dir, "init");
  runGit(external, "init", "--bare");
  assert.equal(activateTlhTicketSessionScope(agent), join(realpathSync(dir), ".tickets"));
  withPath(agent, () =>
    assert.equal(activateTlhTicketSessionScope(external), join(external, ".tickets")),
  );
  assert.equal(activateTlhTicketSessionScope(agent), join(realpathSync(dir), ".tickets"));
  assert.equal(activateTlhTicketSessionScope(external), join(external, ".tickets"));
});

test("moving below Git's discovery ceiling releases the parent ticket store", async () => {
  const { dir, agent, external } = tempFixture();
  runGit(dir, "init");
  const nested = join(external, "nested");
  mkdirSync(nested);
  await withEnv({ GIT_CEILING_DIRECTORIES: realpathSync(external) }, () => {
    assert.equal(activateTlhTicketSessionScope(agent), join(realpathSync(dir), ".tickets"));
    withPath(agent, () =>
      assert.equal(activateTlhTicketSessionScope(nested), join(nested, ".tickets")),
    );
    assert.equal(activateTlhTicketSessionScope(agent), join(realpathSync(dir), ".tickets"));
    assert.equal(activateTlhTicketSessionScope(nested), join(nested, ".tickets"));
  });
});

test("an inferred ticket store is rechecked when Git returns at the same cwd", async () => {
  const { dir, agent, external } = tempFixture();
  runGit(dir, "init");
  const parent = join(realpathSync(dir), ".tickets");
  const nested = join(external, "nested");
  mkdirSync(nested);
  assert.equal(activateTlhTicketSessionScope(agent), parent);
  withPath(agent, () => assert.equal(activateTlhTicketSessionScope(nested), parent));
  await withEnv({ GIT_CEILING_DIRECTORIES: realpathSync(external) }, () => {
    assert.equal(activateTlhTicketSessionScope(nested), join(nested, ".tickets"));
  });
});
