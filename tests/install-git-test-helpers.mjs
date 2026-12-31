import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeTempDir } from "./test-fixture-helpers.mjs";

export function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    ...options,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
  return result.stdout.trim();
}

export function gitCheckoutIo(warnings) {
  return {
    runCommand(_config, commandArgs, options = {}) {
      const [command, ...args] = commandArgs;
      runCommand(command, args, {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
      });
    },
    warn(message) {
      warnings.push(message);
    },
  };
}

export function listBackupRefs(targetDir) {
  const refs = runCommand("git", [
    "-C",
    targetDir,
    "for-each-ref",
    "refs/tlh-backup",
    "--format=%(refname)",
  ]);
  return refs === "" ? [] : refs.split("\n");
}

export function runGit(args, options = {}) {
  return runCommand("git", args, options);
}

function configureGitIdentity(targetDir) {
  runGit(["-C", targetDir, "config", "user.email", "tests@example.com"]);
  runGit(["-C", targetDir, "config", "user.name", "TLH Tests"]);
}

export function createManagedGitCheckout(t, { separateGitDir = false } = {}) {
  const root = makeTempDir("tlh-install-git-test-", t);
  const agentDir = join(root, "agent");
  const seedDir = join(root, "seed");
  const originDir = join(root, "origin.git");
  const targetDir = join(agentDir, "git", "github.com", "owner", "repo");

  mkdirSync(seedDir, { recursive: true });
  runGit(["init", seedDir]);
  runGit(["-C", seedDir, "checkout", "-b", "main"]);
  configureGitIdentity(seedDir);
  writeFileSync(join(seedDir, ".gitignore"), "build/\n");
  writeFileSync(join(seedDir, "tracked.txt"), "tracked v1\n");
  runGit(["-C", seedDir, "add", "."]);
  runGit(["-C", seedDir, "commit", "-m", "initial"]);
  runGit(["clone", "--bare", seedDir, originDir]);
  mkdirSync(dirname(targetDir), { recursive: true });
  const gitDir = separateGitDir
    ? join(agentDir, "git-metadata", "repo.git")
    : join(targetDir, ".git");
  if (separateGitDir) mkdirSync(dirname(gitDir), { recursive: true });
  runGit([
    "clone",
    ...(separateGitDir ? ["--separate-git-dir", gitDir] : []),
    originDir,
    targetDir,
  ]);
  configureGitIdentity(targetDir);

  return { root, agentDir, originDir, targetDir, gitDir };
}

export function addPackageJsonToCheckout(
  targetDir,
  originDir,
  { fields = {}, gitignore = "build/\nnode_modules/\n", message = "add package.json" } = {},
) {
  writeFileSync(join(targetDir, ".gitignore"), gitignore);
  writeFileSync(
    join(targetDir, "package.json"),
    JSON.stringify({ name: "test-pkg", version: "1.0.0", ...fields }) + "\n",
  );
  runGit(["-C", targetDir, "add", ".gitignore", "package.json"]);
  runGit(["-C", targetDir, "commit", "-m", message]);
  runGit(["-C", targetDir, "push", originDir, "HEAD:main"]);
}
