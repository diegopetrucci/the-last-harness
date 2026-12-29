import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import fs, {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { installManagedGitCheckout } from "../scripts/lib/tlh-install-git.mjs";
import { gitCheckoutIo, runCommand } from "./install-git-test-helpers.mjs";

const LOCKS = ["index.lock", "config.lock", "HEAD.lock"];
const options = { skip: process.platform === "win32" && "POSIX process groups", timeout: 60_000 };
const git = (dir, ...args) => runCommand("git", ["-C", dir, ...args]);

function initRepository(dir) {
  runCommand("git", ["init", "--quiet", "--template=", dir]);
  git(dir, "config", "user.email", "tests@example.com");
  git(dir, "config", "user.name", "TLH Tests");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "config", "tag.gpgsign", "false");
}

function commitVersion(dir, version) {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "test", version }));
  writeFileSync(join(dir, "tracked.txt"), `tracked ${version}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", version);
  git(dir, "tag", `v${version}`);
}

/** A checkout installed at v1.0.0, with v2.0.0 published. */
function createCheckout(t) {
  // A space and non-ASCII letters, which process tools may escape.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tlh stale läcks-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const originDir = join(root, "origin");
  const agentDir = join(root, "agent");
  const targetDir = join(agentDir, "git", "github.com", "owner", "repo");
  initRepository(originDir);
  commitVersion(originDir, "1.0.0");
  mkdirSync(agentDir);
  runCommand("git", ["clone", "--quiet", "--template=", originDir, targetDir]);
  git(targetDir, "config", "user.email", "tests@example.com");
  git(targetDir, "config", "user.name", "TLH Tests");
  git(targetDir, "config", "commit.gpgsign", "false");
  git(targetDir, "checkout", "--quiet", "--detach", "v1.0.0");

  const fixture = {
    root,
    originDir,
    targetDir,
    warnings: [],
    notices: [],
    piRuns: [],
    lock: (name) => join(targetDir, ".git", name),
    install(ref, io = {}) {
      installManagedGitCheckout(
        { agentDir },
        {
          targetDir,
          repo: originDir,
          label: "test checkout",
          missingMessage: "missing checkout",
          releaseRef: ref,
          mayReuse: true,
        },
        () => {
          fixture.piRuns.push(ref);
          git(targetDir, "fetch", "--quiet", "origin", ref);
          git(targetDir, "reset", "--quiet", "--hard", "FETCH_HEAD^{commit}");
        },
        {
          ...gitCheckoutIo(fixture.warnings),
          log: (_config, message) => fixture.notices.push(message),
          ...io,
        },
      );
    },
    assertUpdated() {
      assert.equal(readFileSync(join(targetDir, "tracked.txt"), "utf8"), "tracked 2.0.0\n");
      assert.equal(git(targetDir, "rev-parse", "HEAD"), git(originDir, "rev-parse", "v2.0.0"));
    },
  };
  fixture.install("v1.0.0");
  commitVersion(originDir, "2.0.0");
  fixture.piRuns.length = 0;
  return fixture;
}

async function waitFor(condition, description) {
  const deadline = Date.now() + 30_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await delay(20);
  }
}

/** A real `git commit -a` that holds index.lock while its editor stays open. */
async function startCommit(t, repository, { fromElsewhere, command = ["git"] } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "tlh-stale-lock-editor-"));
  const opened = join(scratch, "opened");
  const close = join(scratch, "close");
  const editor = join(scratch, "editor.sh");
  writeFileSync(
    editor,
    `: > '${opened}'
while [ ! -e '${close}' ] && [ -d '${scratch}' ]; do sleep 0.05; done
echo 'user commit' > "$1"
`,
  );
  writeFileSync(join(repository, "tracked.txt"), "the user's work\n");
  const location = fromElsewhere
    ? [`--git-dir=${join(repository, ".git")}`, `--work-tree=${repository}`]
    : [];
  const [file, ...prefix] = command;
  const child = spawn(file, [...prefix, ...location, "commit", "--quiet", "-a"], {
    cwd: fromElsewhere ? scratch : repository,
    env: { ...process.env, GIT_EDITOR: `sh '${editor}'` },
    stdio: "ignore",
    detached: true,
  });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  // Waits for git only: without an init process, its killed children can stay zombies for good.
  const kill = async () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    await exited;
  };
  t.after(async () => {
    await kill();
    rmSync(scratch, { recursive: true, force: true });
  });
  await waitFor(() => existsSync(opened), "the commit editor to open");
  assert.ok(existsSync(join(repository, ".git", "index.lock")), "git holds index.lock");
  return {
    pid: child.pid,
    kill,
    async finish() {
      writeFileSync(close, "");
      assert.equal(await exited, 0);
    },
  };
}

for (const name of LOCKS) {
  test(`a leftover ${name} is removed and the new version installs`, options, (t) => {
    const fixture = createCheckout(t);
    writeFileSync(fixture.lock(name), "");

    fixture.install("v2.0.0");

    fixture.assertUpdated();
    assert.equal(existsSync(fixture.lock(name)), false);
    assert.deepEqual(fixture.notices, [`Removed a leftover git lock: ${fixture.lock(name)}`]);
    assert.deepEqual(fixture.warnings, []);
  });
}

for (const fromElsewhere of [false, true]) {
  const how = fromElsewhere ? "started elsewhere with --git-dir/--work-tree" : "in the checkout";
  test(`a commit ${how} blocks the update until it ends`, options, async (t) => {
    const fixture = createCheckout(t);
    const { targetDir } = fixture;
    // An origin that the install would rewrite.
    const origin = `${fixture.originDir}/.`;
    git(targetDir, "remote", "set-url", "origin", origin);
    const commit = await startCommit(t, targetDir, { fromElsewhere });
    writeFileSync(join(targetDir, "untracked.txt"), "untracked work\n");
    // Age says nothing about whether a lock is in use.
    utimesSync(fixture.lock("index.lock"), new Date(0), new Date(0));
    writeFileSync(fixture.lock("HEAD.lock"), "");
    const snapshot = () => ({
      locks: [fixture.lock("index.lock"), fixture.lock("HEAD.lock")].map(
        (path) => lstatSync(path).ino,
      ),
      head: readFileSync(fixture.lock("HEAD"), "utf8"),
      origin: git(targetDir, "remote", "get-url", "origin"),
      index: readFileSync(fixture.lock("index")),
      tracked: readFileSync(join(targetDir, "tracked.txt"), "utf8"),
      untracked: readFileSync(join(targetDir, "untracked.txt"), "utf8"),
    });
    const before = snapshot();

    assert.throws(() => fixture.install("v2.0.0"), {
      message: `git is still working in test checkout: process ${commit.pid} (git), with ${fixture.lock("index.lock")}, ${fixture.lock("HEAD.lock")} in place. Let it finish, then rerun; no checkout changes were made`,
    });

    assert.deepEqual(snapshot(), before);
    assert.deepEqual(fixture.piRuns, []);
    unlinkSync(fixture.lock("HEAD.lock"));
    await commit.finish();
    fixture.install("v2.0.0");
    fixture.assertUpdated();
  });
}

test("git working in a subdirectory of the checkout blocks the update", options, async (t) => {
  const fixture = createCheckout(t);
  const sub = join(fixture.targetDir, "sub");
  mkdirSync(sub);
  // Waits for input without ever leaving the directory it was started in.
  const child = spawn("git", ["--git-dir=../.git", "cat-file", "--batch"], { cwd: sub });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  t.after(() => {
    child.kill();
    return exited;
  });
  await new Promise((resolve) => {
    child.stdout.once("data", resolve);
    child.stdin.write("HEAD\n");
  });
  writeFileSync(fixture.lock("index.lock"), "");

  assert.throws(() => fixture.install("v2.0.0"), /^Error: git is still working in test checkout/);
  assert.ok(existsSync(fixture.lock("index.lock")));
});

const linuxOnly = { ...options, skip: process.platform !== "linux" && "needs Linux /proc" };

test("git in another mount namespace blocks the update", linuxOnly, async (t) => {
  const fixture = createCheckout(t);
  const elsewhere = join(fixture.root, "elsewhere");
  mkdirSync(elsewhere);
  // A user namespace lets anyone but root create the mount namespace, where the system allows it.
  const unshare = ["unshare", ...(process.getuid() ? ["--map-root-user"] : []), "--mount"];
  const mount = `mount --bind '${fixture.targetDir}' '${elsewhere}'`;
  const probe = spawnSync(unshare[0], [...unshare.slice(1), "sh", "-c", mount]);
  if (probe.status !== 0) return t.skip("no privileges to create a mount namespace");
  const commit = await startCommit(t, fixture.targetDir, {
    command: [...unshare, "sh", "-c", `${mount} && cd '${elsewhere}' && exec git "$@"`, "sh"],
  });
  assert.equal(readlinkSync(`/proc/${commit.pid}/cwd`), elsewhere);

  assert.throws(() => fixture.install("v2.0.0"), new RegExp(`process ${commit.pid} \\(git\\)`));
  assert.ok(existsSync(fixture.lock("index.lock")));
});

test("git started through a symlink of another name blocks the update", linuxOnly, async (t) => {
  const fixture = createCheckout(t);
  const link = join(fixture.root, "vcs");
  symlinkSync(runCommand("sh", ["-c", "command -v git"]), link);
  const commit = await startCommit(t, fixture.targetDir, { command: [link] });

  assert.throws(() => fixture.install("v2.0.0"), new RegExp(`process ${commit.pid} \\(vcs\\)`));
  assert.ok(existsSync(fixture.lock("index.lock")));
});

for (const { title, path, code, linkGone, removed } of [
  { title: "an exiting git process", path: "cwd", code: "ENOENT", linkGone: true, removed: true },
  // FUSE can do this to a live process, after the directory it works in is deleted.
  { title: "only stat of a live git process", path: "cwd/..", code: "ENOENT" },
  { title: "stat of another user's git process", path: "cwd/..", code: "EACCES" },
]) {
  test(
    `${title} failing with ${code} ${removed ? "removes" : "keeps"} the lock`,
    linuxOnly,
    async (t) => {
      const fixture = createCheckout(t);
      const other = join(fixture.root, "other");
      initRepository(other);
      commitVersion(other, "1.0.0");
      const commit = await startCommit(t, other);
      writeFileSync(fixture.lock("index.lock"), "");
      const { statSync, readlinkSync: readLink } = fs;
      const fail = () => {
        throw Object.assign(new Error(code), { code });
      };
      fs.statSync = (file, fileOptions) =>
        file === `/proc/${commit.pid}/${path}` ? fail() : statSync(file, fileOptions);
      fs.readlinkSync = (file, fileOptions) =>
        linkGone && file === `/proc/${commit.pid}/cwd` ? fail() : readLink(file, fileOptions);
      syncBuiltinESMExports();
      t.after(() => {
        Object.assign(fs, { statSync, readlinkSync: readLink });
        syncBuiltinESMExports();
      });

      fixture.install("v1.0.0");

      assert.equal(existsSync(fixture.lock("index.lock")), !removed);
    },
  );
}

const macOnly = { ...options, skip: process.platform !== "darwin" && "needs lsof" };

test("a lock is kept when lsof does not finish", macOnly, async (t) => {
  const fixture = createCheckout(t);
  const commit = await startCommit(t, fixture.targetDir);
  const { spawnSync: original } = childProcess;
  let lsofOptions;
  childProcess.spawnSync = (file, args, spawnOptions) => {
    if (file !== "/usr/sbin/lsof") return original(file, args, spawnOptions);
    lsofOptions = spawnOptions;
    // Partial output, which would place git outside the checkout.
    return { error: new Error("ETIMEDOUT"), stdout: `p${commit.pid}\nfcwd\nn/\n` };
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  });

  fixture.install("v1.0.0");

  assert.ok(existsSync(fixture.lock("index.lock")));
  assert.match(fixture.warnings[0], /the working directory of process \d+ .* could not be read/);
  assert.equal(lsofOptions.timeout, 10_000);
  assert.equal(lsofOptions.killSignal, "SIGKILL");
});

test("git working in another repository does not block the update", options, async (t) => {
  const fixture = createCheckout(t);
  const other = join(fixture.root, "agent", "git", "github.com", "owner", "repo-other");
  initRepository(other);
  commitVersion(other, "1.0.0");
  await startCommit(t, other);
  writeFileSync(fixture.lock("index.lock"), "");

  fixture.install("v2.0.0");

  fixture.assertUpdated();
  assert.ok(existsSync(join(other, ".git", "index.lock")));
});

test("after git is force-killed, the next update installs", options, async (t) => {
  const fixture = createCheckout(t);
  const commit = await startCommit(t, fixture.targetDir);
  await commit.kill();
  assert.ok(existsSync(fixture.lock("index.lock")), "the killed commit left its lock behind");

  fixture.install("v2.0.0");

  fixture.assertUpdated();
  assert.equal(existsSync(fixture.lock("index.lock")), false);
});

test("a lock is kept when git's activity cannot be determined", options, (t) => {
  const fixture = createCheckout(t);
  const lock = fixture.lock("index.lock");
  writeFileSync(lock, "");

  fixture.install("v1.0.0", { findGitProcess: () => ({ unknown: "no process list" }) });

  assert.ok(existsSync(lock));
  assert.deepEqual(fixture.piRuns, []);
  assert.deepEqual(fixture.warnings, [
    `could not tell whether ${lock} is a leftover git lock (no process list); leaving it in place. To delete it safely, first make sure no git command is running in ${fixture.targetDir}`,
  ]);
});

test("a lock that changes or vanishes during the check is not deleted", options, (t) => {
  const fixture = createCheckout(t);
  const lock = fixture.lock("index.lock");
  writeFileSync(lock, "");

  fixture.install("v1.0.0", {
    findGitProcess() {
      utimesSync(lock, new Date(0), new Date(0));
      return {};
    },
  });

  assert.ok(existsSync(lock));
  assert.match(fixture.warnings[0], /\(it changed while being checked\)/);

  fixture.warnings.length = 0;
  fixture.install("v1.0.0", {
    findGitProcess() {
      unlinkSync(lock);
      return {};
    },
  });
  assert.deepEqual(fixture.warnings, []);
  assert.deepEqual(fixture.notices, []);
});

test("a symlinked lock is neither followed nor removed", options, (t) => {
  const fixture = createCheckout(t);
  const lock = fixture.lock("index.lock");
  const victim = join(fixture.root, "victim");
  writeFileSync(victim, "keep me\n");
  symlinkSync(victim, lock);

  fixture.install("v1.0.0");

  assert.equal(readlinkSync(lock), victim);
  assert.equal(readFileSync(victim, "utf8"), "keep me\n");
  assert.equal(fixture.warnings.length, 1);
  assert.match(fixture.warnings[0], /\(it is not a regular file\)/);
});
