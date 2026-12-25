import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { makeTempDir } from "./test-fixture-helpers.mjs";

const jiti = createJiti(import.meta.url);
const { getReviewWindowData, loadReviewFileContents } = await jiti.import(
  "../extensions/annotate-git-diff/git.ts",
);

const posixOnly = { skip: process.platform === "win32" };
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const pi = {
  exec: async (command, args, { cwd } = {}) => {
    const { status, stdout } = spawnSync(command, args, { cwd, env, encoding: "utf8" });
    return { code: status ?? 1, stdout: stdout ?? "", stderr: "" };
  },
};

function createRepo(t, paths) {
  const root = join(realpathSync(makeTempDir("tlh-annotate-git-diff-paths-", t)), "repo");
  const path = (name) => join(root, name);
  const git = (args, input) => {
    const result = spawnSync("git", args, { cwd: root, env, encoding: "utf8", input });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const write = (name) => {
    mkdirSync(dirname(path(name)), { recursive: true });
    writeFileSync(path(name), `${name}\n`);
  };
  const commit = () => {
    git(["add", "-A"]);
    git(["-c", "user.name=TLH Test", "-c", "user.email=tlh@example.com", "commit", "-qm", "seed"]);
  };
  mkdirSync(root);
  git(["init", "-q", "-b", "main"]);
  for (const name of paths) write(name);
  commit();
  // Git then reports no changes for these files, so the list has to look at the disk itself.
  const hideChangesFromGit = () => {
    git(["update-index", "--skip-worktree", "-z", "--stdin"], git(["ls-files", "-z"]));
    writeFileSync(path(".git/info/exclude"), "*\n");
  };
  return { root, path, write, commit, hideChangesFromGit };
}

function recordLookups(t, root) {
  const real = fs.lstatSync;
  const lookups = [];
  fs.lstatSync = (path, ...rest) => {
    if (String(path).startsWith(`${root}/`)) lookups.push(String(path).slice(root.length + 1));
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.lstatSync = real;
    syncBuiltinESMExports();
  });
  return lookups;
}

function whatIsOnDisk(files) {
  return Object.fromEntries(files.map((file) => [file.path, file.hasWorkingTreeFile]));
}

test("every listing looks at each folder and file once", posixOnly, async (t) => {
  const folders = ["packages", "packages/app", "packages/app/src", "packages/app/test"];
  const paths = folders.flatMap((folder) =>
    Array.from({ length: 25 }, (_, index) => `${folder}/file-${index}.txt`),
  );
  const repo = createRepo(t, paths);
  const lookups = recordLookups(t, repo.root);

  for (const listing of ["first", "second"]) {
    lookups.length = 0;
    const { files } = await getReviewWindowData(pi, repo.root);
    assert.deepEqual(whatIsOnDisk(files), Object.fromEntries(paths.map((path) => [path, true])));
    assert.equal(
      lookups.length,
      folders.length + paths.length,
      `lookups in the ${listing} listing`,
    );
    assert.deepEqual(lookups.sort(), [...folders, ...paths].sort());
  }
});

test("missing, replaced, and linked files are told apart", posixOnly, async (t) => {
  const onDisk = {
    "..hidden/...": true,
    "Case/File.txt": true,
    "back\\slash/file.txt": true,
    "deep/er/file.txt": true,
    "deleted-folder/er/file.txt": false,
    "deleted-folder/file.txt": false,
    "deleted.txt": false,
    "file-now-folder": false,
    "file-now-link": true,
    "file10.txt": true,
    "file9.txt": true,
    "folder-now-file/er/file.txt": false,
    "folder-now-file/file.txt": false,
    "folder-now-link/er/file.txt": false,
    "folder-now-link/file.txt": false,
    "folder-now-link.txt": true,
    "link-to-file": true,
    "link-to-folder": true,
    "link-to-nothing": true,
    "new\nline/tab\t.txt": true,
    submodule: false,
    "trailing space /x ": true,
    "ünï/日本.txt": true,
  };
  const special = ["link-to-file", "link-to-folder", "link-to-nothing", "submodule"];
  const repo = createRepo(
    t,
    Object.keys(onDisk).filter((path) => !special.includes(path)),
  );
  symlinkSync("file9.txt", repo.path("link-to-file"));
  symlinkSync("deep", repo.path("link-to-folder"));
  symlinkSync("nowhere", repo.path("link-to-nothing"));
  const submodule = createRepo(t, ["file.txt"]);
  renameSync(submodule.root, repo.path("submodule"));
  repo.commit();
  repo.hideChangesFromGit();

  for (const path of [
    "deleted-folder",
    "deleted.txt",
    "file-now-folder",
    "file-now-link",
    "folder-now-file",
  ]) {
    rmSync(repo.path(path), { recursive: true });
  }
  repo.write("file-now-folder/file.txt");
  symlinkSync("file9.txt", repo.path("file-now-link"));
  repo.write("folder-now-file");
  renameSync(repo.path("folder-now-link"), repo.path("moved"));
  symlinkSync("moved", repo.path("folder-now-link"));
  assert.ok(existsSync(repo.path("folder-now-link/file.txt")));
  renameSync(repo.path("Case"), repo.path("temporary"));
  renameSync(repo.path("temporary"), repo.path("case"));
  onDisk["Case/File.txt"] = existsSync(repo.path("Case/File.txt"));

  const lookups = recordLookups(t, repo.root);
  const { files } = await getReviewWindowData(pi, repo.root);
  assert.deepEqual(whatIsOnDisk(files), onDisk);
  assert.deepEqual(
    files.map((file) => file.path),
    Object.keys(onDisk).sort((a, b) => a.localeCompare(b)),
  );
  assert.equal(new Set(lookups).size, lookups.length, "no path is looked at twice");
  assert.deepEqual(
    lookups.filter((path) => path.startsWith("folder-now-link/")),
    [],
    "nothing behind a linked folder is looked at",
  );

  for (const file of files) {
    const request = { ...file, kind: "text", hasWorkingTreeFile: true };
    const contents = await loadReviewFileContents(pi, repo.root, request, "all");
    assert.equal(contents.modifiedExists, file.hasWorkingTreeFile, `reading ${file.path}`);
  }
});

test("paths with empty or dotted parts cannot lead out of the repository", posixOnly, async (t) => {
  const repo = createRepo(t, ["folder/file.txt", "top.txt"]);
  writeFileSync(join(repo.root, "..", "outside.txt"), "outside\n");
  const onDisk = {
    "../outside.txt": false,
    "folder/../../outside.txt": false,
    [join(repo.root, "..", "outside.txt")]: false,
    ".": false,
    "..": false,
    "folder/": false,
    "folder/..": false,
    "./top.txt": true,
    "folder/../top.txt": true,
    "missing/../top.txt": true,
    "folder//file.txt": true,
    "folder/./file.txt": true,
    "top.txt/": true,
    [`${"deep/".repeat(20_000)}file.txt`]: false,
  };
  const listing = {
    exec: async (command, args, options) =>
      args[0] === "ls-files"
        ? { code: 0, stdout: Object.keys(onDisk).join("\0"), stderr: "" }
        : pi.exec(command, args, options),
  };

  const { files } = await getReviewWindowData(listing, repo.root);
  assert.deepEqual(whatIsOnDisk(files), onDisk);
});

test("a folder swapped for a symlink after listing is not read", posixOnly, async (t) => {
  const repo = createRepo(t, ["folder/notes.txt", "folder/logo.png"]);
  repo.hideChangesFromGit();
  const outside = createRepo(t, ["notes.txt", "logo.png"]);

  const { files } = await getReviewWindowData(pi, repo.root);
  assert.deepEqual(whatIsOnDisk(files), { "folder/logo.png": true, "folder/notes.txt": true });

  rmSync(repo.path("folder"), { recursive: true });
  symlinkSync(outside.root, repo.path("folder"));
  for (const file of files) {
    const contents = await loadReviewFileContents(pi, repo.root, file, "all");
    assert.equal(contents.modifiedExists, false, file.path);
    assert.equal(contents.modifiedContent, "", file.path);
    assert.equal(contents.modifiedPreviewUrl, null, file.path);
  }

  const next = await getReviewWindowData(pi, repo.root);
  assert.deepEqual(whatIsOnDisk(next.files), {
    "folder/logo.png": false,
    "folder/notes.txt": false,
  });
});
