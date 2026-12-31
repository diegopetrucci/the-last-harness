import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { __testing, getCommitFiles, getReviewWindowData, loadReviewFileContents } =
  await jiti.import("../extensions/annotate-git-diff/git.ts");
const { parseStatusPorcelainZ, shouldNormalizeBranchChanges } = __testing;

function tempFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "tlh-annotate-git-diff-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCommand(command, args, cwd, options = {}) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", ...options });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  return result;
}

function initRepo(dir, quotePath) {
  runCommand("git", ["init", "-b", "main"], dir);
  runCommand("git", ["config", "user.name", "TLH Test"], dir);
  runCommand("git", ["config", "user.email", "tlh@example.com"], dir);
  runCommand("git", ["config", "commit.gpgsign", "false"], dir);
  if (quotePath !== undefined)
    runCommand("git", ["config", "core.quotePath", String(quotePath)], dir);
}

function createExecApi(env = {}) {
  return {
    exec: async (command, args, options = {}) => {
      const result = spawnSync(command, args, {
        cwd: options.cwd,
        encoding: "utf8",
        env: { ...process.env, ...env },
      });
      return {
        code: result.status ?? 1,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? result.error?.message ?? "",
      };
    },
  };
}

function createNoisyShellEnvironment(t) {
  const home = mkdtempSync(join(tmpdir(), "tlh-annotate-git-diff-home-"));
  const bashEnv = join(home, "bash-env.sh");
  writeFileSync(join(home, ".bash_profile"), "printf '%s\\n' 'TLH_LOGIN_STARTUP_NOISE'\\n");
  writeFileSync(bashEnv, "printf '%s\\n' 'TLH_BASH_ENV_STARTUP_NOISE'\\n");
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const env = { ...process.env, HOME: home, BASH_ENV: bashEnv };
  const loginProbe = spawnSync("bash", ["-lc", "printf '%s\\n' probe"], {
    env,
    encoding: "utf8",
  });
  assert.match(loginProbe.stdout ?? "", /TLH_LOGIN_STARTUP_NOISE/u);
  const envProbe = spawnSync("bash", ["-c", "printf '%s\\n' probe"], {
    env,
    encoding: "utf8",
  });
  assert.match(envProbe.stdout ?? "", /TLH_BASH_ENV_STARTUP_NOISE/u);
  return env;
}

function createSyntheticHead(repoRoot) {
  runCommand("git", ["add", "--", "."], repoRoot);
  const tree = runCommand("git", ["write-tree"], repoRoot).stdout.trim();
  const commit = runCommand("git", ["hash-object", "-t", "commit", "-w", "--stdin"], repoRoot, {
    input: [
      `tree ${tree}`,
      "author TLH Test <tlh@example.com> 1700000000 +0000",
      "committer TLH Test <tlh@example.com> 1700000000 +0000",
      "",
      "synthetic test head",
      "",
    ].join("\n"),
  }).stdout.trim();
  runCommand("git", ["update-ref", "refs/heads/main", commit], repoRoot);
  runCommand("git", ["symbolic-ref", "HEAD", "refs/heads/main"], repoRoot);
  return commit;
}

test("parseStatusPorcelainZ tracks reviewable changes and ignores ignored files", () => {
  assert.deepEqual(
    parseStatusPorcelainZ(
      [
        "?? scratch/new-file.txt",
        "D  tracked.txt",
        "R  renamed.txt",
        "old-name.txt",
        "!! ignored.log",
        "",
      ].join("\0"),
    ),
    {
      hasReviewableChanges: true,
      hasUntracked: true,
      hasRenames: true,
      untrackedPaths: ["scratch/new-file.txt"],
    },
  );
});

test("shouldNormalizeBranchChanges only enables snapshot normalization when needed", () => {
  const modifiedChange = [{ status: "modified", oldPath: "tracked.txt", newPath: "tracked.txt" }];
  const deletedChange = [{ status: "deleted", oldPath: "tracked.txt", newPath: null }];

  assert.equal(
    shouldNormalizeBranchChanges(modifiedChange, {
      hasReviewableChanges: true,
      hasUntracked: false,
      hasRenames: true,
      untrackedPaths: [],
    }),
    true,
  );
  assert.equal(
    shouldNormalizeBranchChanges(deletedChange, {
      hasReviewableChanges: true,
      hasUntracked: true,
      hasRenames: false,
      untrackedPaths: ["scratch/new-file.txt"],
    }),
    true,
  );
  assert.equal(
    shouldNormalizeBranchChanges(modifiedChange, {
      hasReviewableChanges: true,
      hasUntracked: true,
      hasRenames: false,
      untrackedPaths: ["scratch/new-file.txt"],
    }),
    false,
  );
});

test("getReviewWindowData includes tracked and untracked minified files in all-files scope", async (t) => {
  const repoRoot = tempFixture(t);
  initRepo(repoRoot);

  mkdirSync(join(repoRoot, "assets"), { recursive: true });
  mkdirSync(join(repoRoot, "styles"), { recursive: true });
  mkdirSync(join(repoRoot, "images"), { recursive: true });
  writeFileSync(join(repoRoot, "assets", "app.min.js"), "console.log('tracked');\n");
  writeFileSync(join(repoRoot, "styles", "site.min.css"), "body{color:black}\n");
  writeFileSync(join(repoRoot, "images", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  runCommand("git", ["add", "."], repoRoot);
  runCommand("git", ["commit", "-m", "seed repo"], repoRoot);

  mkdirSync(join(repoRoot, "scratch"), { recursive: true });
  writeFileSync(join(repoRoot, "scratch", "vendor.min.js"), "console.log('untracked');\n");
  writeFileSync(join(repoRoot, "scratch", "theme.min.css"), ".app{display:block}\n");

  const reviewData = await getReviewWindowData(createExecApi(), repoRoot);
  const filesByPath = new Map(reviewData.files.map((file) => [file.path, file]));

  for (const path of [
    "assets/app.min.js",
    "styles/site.min.css",
    "scratch/vendor.min.js",
    "scratch/theme.min.css",
  ]) {
    assert.ok(filesByPath.has(path), `expected all-files scope to include ${path}`);
    assert.equal(filesByPath.get(path)?.kind, "text");
  }

  assert.equal(filesByPath.get("images/logo.png")?.kind, "image");
  assert.ok(reviewData.commits.some((commit) => commit.kind === "working-tree"));
});

test("getReviewWindowData surfaces working tree files in repositories without HEAD", async (t) => {
  const repoRoot = tempFixture(t);
  runCommand("git", ["init"], repoRoot);
  writeFileSync(join(repoRoot, "notes.txt"), "draft review\n");

  const reviewData = await getReviewWindowData(createExecApi(), repoRoot);
  assert.equal(reviewData.repositoryHasHead, false);
  assert.equal(reviewData.branchBaseRef, null);
  assert.equal(reviewData.branchMergeBaseSha, null);
  assert.deepEqual(
    reviewData.files.map((file) => file.path),
    ["notes.txt"],
  );
  assert.equal(reviewData.files[0]?.kind, "text");
  assert.equal(reviewData.files[0]?.worktreeStatus, "added");
  assert.deepEqual(
    reviewData.commits.map((commit) => commit.kind),
    ["working-tree"],
  );
});

test("getReviewWindowData returns no files or commits for an empty repository without HEAD", async (t) => {
  const repoRoot = tempFixture(t);
  runCommand("git", ["init"], repoRoot);

  const reviewData = await getReviewWindowData(createExecApi(), repoRoot);
  assert.equal(reviewData.repositoryHasHead, false);
  assert.deepEqual(reviewData.files, []);
  assert.deepEqual(reviewData.commits, []);
});

test(
  "machine-readable diff snapshots ignore noisy login and BASH_ENV startup output",
  { skip: process.platform === "win32" },
  async (t) => {
    const repoRoot = tempFixture(t);
    const noisyEnv = createNoisyShellEnvironment(t);
    const revisionImage = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x80]);

    runCommand("git", ["init"], repoRoot);
    writeFileSync(join(repoRoot, "old-name.txt"), "rename me\n");
    writeFileSync(join(repoRoot, "deleted.txt"), "delete me\n");
    writeFileSync(join(repoRoot, "deleted-image.png"), revisionImage);
    const baseRevision = createSyntheticHead(repoRoot);

    renameSync(join(repoRoot, "old-name.txt"), join(repoRoot, "renamed.txt"));
    rmSync(join(repoRoot, "deleted.txt"));
    rmSync(join(repoRoot, "deleted-image.png"));
    writeFileSync(join(repoRoot, "added.txt"), "added file\n");

    const pi = createExecApi(noisyEnv);
    const reviewData = await getReviewWindowData(pi, repoRoot);
    assert.equal(reviewData.branchMergeBaseSha, baseRevision);
    const filesByPath = new Map(reviewData.files.map((file) => [file.path, file]));
    const addedFile = filesByPath.get("added.txt");
    const renamedFile = filesByPath.get("renamed.txt");
    const deletedFile = filesByPath.get("deleted.txt");
    const deletedImageFile = filesByPath.get("deleted-image.png");

    assert.ok(addedFile, "expected added file in review data");
    assert.equal(addedFile.worktreeStatus, "added");
    assert.equal(addedFile.gitDiff?.status, "added");
    assert.ok(renamedFile, "expected renamed file in review data");
    assert.equal(renamedFile.worktreeStatus, "renamed");
    assert.equal(renamedFile.gitDiff?.status, "renamed");
    assert.equal(renamedFile.gitDiff?.oldPath, "old-name.txt");
    assert.equal(renamedFile.gitDiff?.newPath, "renamed.txt");
    assert.ok(deletedFile, "expected deleted file in review data");
    assert.equal(deletedFile.worktreeStatus, "deleted");
    assert.equal(deletedFile.gitDiff?.status, "deleted");
    assert.ok(deletedImageFile, "expected deleted image in review data");

    const imageContents = await loadReviewFileContents(
      pi,
      repoRoot,
      deletedImageFile,
      "branch",
      null,
      reviewData.branchMergeBaseSha,
    );
    assert.equal(imageContents.originalExists, true);
    assert.equal(imageContents.modifiedExists, false);
    assert.equal(
      imageContents.originalPreviewUrl,
      `data:image/png;base64,${revisionImage.toString("base64")}`,
    );
  },
);

test("getCommitFiles returns an empty list for an invalid commit sha", async (t) => {
  const repoRoot = tempFixture(t);
  initRepo(repoRoot);
  writeFileSync(join(repoRoot, "tracked.txt"), "seed\n");
  runCommand("git", ["add", "tracked.txt"], repoRoot);
  runCommand("git", ["commit", "-m", "seed repo"], repoRoot);

  assert.deepEqual(await getCommitFiles(createExecApi(), repoRoot, "not-a-real-sha"), []);
});

test("loadReviewFileContents returns empty contents when commit or branch context is missing", async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "tlh-annotate-git-diff-contents-"));
  try {
    const file = {
      id: "file-1",
      path: "notes.txt",
      worktreeStatus: "modified",
      hasWorkingTreeFile: true,
      inGitDiff: true,
      gitDiff: {
        status: "modified",
        oldPath: "notes.txt",
        newPath: "notes.txt",
        displayPath: "notes.txt",
        hasOriginal: true,
        hasModified: true,
      },
      kind: "text",
      mimeType: null,
    };

    assert.deepEqual(await loadReviewFileContents(createExecApi(), repoRoot, file, "commits"), {
      originalContent: "",
      modifiedContent: "",
      kind: "text",
      mimeType: null,
      originalExists: false,
      modifiedExists: false,
      originalPreviewUrl: null,
      modifiedPreviewUrl: null,
    });
    assert.deepEqual(await loadReviewFileContents(createExecApi(), repoRoot, file, "branch"), {
      originalContent: "",
      modifiedContent: "",
      kind: "text",
      mimeType: null,
      originalExists: false,
      modifiedExists: false,
      originalPreviewUrl: null,
      modifiedPreviewUrl: null,
    });
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test(
  "loadReviewFileContents keeps POSIX backslash filenames inside the repository",
  { skip: process.platform === "win32" },
  async (t) => {
    const repoRoot = tempFixture(t);
    const secretRoot = tempFixture(t);
    const secretRootName = basename(secretRoot);
    const externalText = "external text sentinel\n";
    const externalImage = Buffer.from("external image sentinel");
    const actualText = "repository text\n";
    const actualImage = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
    const traversalTextPath = `dir\\..\\..\\${secretRootName}\\outside.txt`;
    const traversalImagePath = `images\\..\\..\\${secretRootName}\\outside.png`;
    const ordinaryBackslashPath = "ordinary\\backslash.txt";

    runCommand("git", ["init"], repoRoot);
    mkdirSync(join(repoRoot, "dir"), { recursive: true });
    mkdirSync(join(repoRoot, "images"), { recursive: true });
    writeFileSync(join(secretRoot, "outside.txt"), externalText);
    writeFileSync(join(secretRoot, "outside.png"), externalImage);
    writeFileSync(join(repoRoot, traversalTextPath), actualText);
    writeFileSync(join(repoRoot, traversalImagePath), actualImage);
    writeFileSync(join(repoRoot, ordinaryBackslashPath), "ordinary backslash content\n");

    const reviewData = await getReviewWindowData(createExecApi(), repoRoot);
    const filesByPath = new Map(reviewData.files.map((file) => [file.path, file]));
    const traversalTextFile = filesByPath.get(traversalTextPath);
    const traversalImageFile = filesByPath.get(traversalImagePath);
    const ordinaryBackslashFile = filesByPath.get(ordinaryBackslashPath);
    assert.ok(traversalTextFile, "expected traversal-like text filename in review data");
    assert.ok(traversalImageFile, "expected traversal-like image filename in review data");
    assert.ok(ordinaryBackslashFile, "expected ordinary backslash filename in review data");

    const textContents = await loadReviewFileContents(
      createExecApi(),
      repoRoot,
      traversalTextFile,
      "all",
    );
    assert.equal(textContents.modifiedExists, true);
    assert.equal(textContents.modifiedContent, actualText);
    assert.notEqual(textContents.modifiedContent, externalText);

    const imageContents = await loadReviewFileContents(
      createExecApi(),
      repoRoot,
      traversalImageFile,
      "all",
    );
    assert.equal(imageContents.modifiedExists, true);
    assert.equal(
      imageContents.modifiedPreviewUrl,
      `data:image/png;base64,${actualImage.toString("base64")}`,
    );
    assert.notEqual(
      imageContents.modifiedPreviewUrl,
      `data:image/png;base64,${externalImage.toString("base64")}`,
    );

    const ordinaryBackslashContents = await loadReviewFileContents(
      createExecApi(),
      repoRoot,
      ordinaryBackslashFile,
      "all",
    );
    assert.equal(ordinaryBackslashContents.modifiedContent, "ordinary backslash content\n");
  },
);

test("loadReviewFileContents does not follow tracked working-tree symlinks for text files", async (t) => {
  const repoRoot = tempFixture(t);
  const secretRoot = tempFixture(t);
  const secretContent = "do-not-read-this-secret\n";
  const secretPath = join(secretRoot, "secret.txt");

  initRepo(repoRoot);
  writeFileSync(secretPath, secretContent);
  symlinkSync(secretPath, join(repoRoot, "tracked.txt"));
  runCommand("git", ["add", "tracked.txt"], repoRoot);
  runCommand("git", ["commit", "-m", "seed repo"], repoRoot);

  const reviewData = await getReviewWindowData(createExecApi(), repoRoot);
  const trackedFile = reviewData.files.find((file) => file.path === "tracked.txt");
  assert.ok(trackedFile, "expected tracked.txt in review data");
  assert.equal(trackedFile.hasWorkingTreeFile, true);

  const contents = await loadReviewFileContents(createExecApi(), repoRoot, trackedFile, "all");
  assert.equal(contents.originalExists, true);
  assert.equal(contents.modifiedExists, true);
  assert.notEqual(contents.originalContent, secretContent);
  assert.notEqual(contents.modifiedContent, secretContent);
  assert.match(contents.originalContent, /symlink/i);
  assert.match(contents.modifiedContent, /symlink/i);
});

test("loadReviewFileContents does not follow untracked working-tree symlinks for image files", async (t) => {
  const repoRoot = tempFixture(t);
  const secretRoot = tempFixture(t);
  const secretPath = join(secretRoot, "secret.png");

  initRepo(repoRoot);
  writeFileSync(join(repoRoot, "README.md"), "seed\n");
  runCommand("git", ["add", "README.md"], repoRoot);
  runCommand("git", ["commit", "-m", "seed repo"], repoRoot);

  mkdirSync(join(repoRoot, "images"), { recursive: true });
  writeFileSync(secretPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  symlinkSync(secretPath, join(repoRoot, "images", "leak.png"));

  const reviewData = await getReviewWindowData(createExecApi(), repoRoot);
  const imageFile = reviewData.files.find((file) => file.path === "images/leak.png");
  assert.ok(imageFile, "expected images/leak.png in review data");
  assert.equal(imageFile.kind, "image");
  assert.equal(imageFile.hasWorkingTreeFile, true);

  const allContents = await loadReviewFileContents(createExecApi(), repoRoot, imageFile, "all");
  assert.equal(allContents.kind, "image");
  assert.equal(allContents.modifiedExists, true);
  assert.equal(allContents.modifiedPreviewUrl, null);

  const branchContents = await loadReviewFileContents(
    createExecApi(),
    repoRoot,
    imageFile,
    "branch",
    null,
    reviewData.branchMergeBaseSha,
  );
  assert.equal(branchContents.originalExists, false);
  assert.equal(branchContents.modifiedExists, true);
  assert.equal(branchContents.modifiedPreviewUrl, null);

  const workingTreeCommitSha = reviewData.commits.find(
    (commit) => commit.kind === "working-tree",
  )?.sha;
  assert.ok(workingTreeCommitSha, "expected working tree commit in review data");
  const commitFiles = await getCommitFiles(createExecApi(), repoRoot, workingTreeCommitSha);
  const commitFile = commitFiles.find((file) => file.path === "images/leak.png");
  assert.ok(commitFile, "expected images/leak.png in working tree commit files");

  const commitContents = await loadReviewFileContents(
    createExecApi(),
    repoRoot,
    commitFile,
    "commits",
    workingTreeCommitSha,
  );
  assert.equal(commitContents.originalExists, false);
  assert.equal(commitContents.modifiedExists, true);
  assert.equal(commitContents.modifiedPreviewUrl, null);
});

test("getReviewWindowData issues branch, upstream, and origin HEAD lookups concurrently", async (t) => {
  const repoRoot = tempFixture(t);
  initRepo(repoRoot);
  writeFileSync(join(repoRoot, "a.txt"), "a\n");
  runCommand("git", ["add", "."], repoRoot);
  runCommand("git", ["commit", "-m", "seed"], repoRoot);

  const baseline = await getReviewWindowData(createExecApi(), repoRoot);

  const real = createExecApi();
  const isLookup = (args) =>
    args.join(" ") === "branch --show-current" ||
    args.join(" ") === "rev-parse --abbrev-ref --symbolic-full-name @{upstream}" ||
    args.join(" ") === "symbolic-ref --short refs/remotes/origin/HEAD";
  let inFlight = 0;
  let maxInFlight = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const pi = {
    exec: async (command, args, options) => {
      if (command !== "git" || !isLookup(args)) return real.exec(command, args, options);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (inFlight === 3) release();
      // Only resolves once all three lookups are in flight; a sequential
      // implementation would stall here and trip the timeout.
      await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, 2000))]);
      const result = await real.exec(command, args, options);
      inFlight -= 1;
      return result;
    },
  };

  const reviewData = await getReviewWindowData(pi, repoRoot);
  assert.equal(maxInFlight, 3);
  assert.deepEqual(reviewData, baseline);
});

function createGatedShowApi() {
  let inFlight = 0;
  let maxInFlight = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  return {
    get maxInFlight() {
      return maxInFlight;
    },
    exec: async (_command, args) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (inFlight === 2) release();
      // Resolves once both sides are in flight; a sequential loader trips the timeout.
      await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, 2000))]);
      inFlight -= 1;
      return { code: 0, stdout: `content:${args[1]}`, stderr: "" };
    },
  };
}

test("loadReviewFileContents loads original and modified sides concurrently for commit and branch text", async () => {
  const file = {
    path: "a.txt",
    kind: "text",
    mimeType: "text/plain",
    hasWorkingTreeFile: false,
    gitDiff: { oldPath: "a.txt", newPath: "b.txt" },
  };

  const commitApi = createGatedShowApi();
  const commitContents = await loadReviewFileContents(commitApi, "/repo", file, "commits", "abc");
  assert.equal(commitApi.maxInFlight, 2);
  assert.equal(commitContents.originalContent, "content:abc^:a.txt");
  assert.equal(commitContents.modifiedContent, "content:abc:b.txt");
  assert.equal(commitContents.originalExists, true);
  assert.equal(commitContents.modifiedExists, true);

  const branchApi = createGatedShowApi();
  const branchContents = await loadReviewFileContents(
    branchApi,
    "/repo",
    file,
    "branch",
    null,
    "base",
  );
  assert.equal(branchApi.maxInFlight, 2);
  assert.equal(branchContents.originalContent, "content:base:a.txt");
  assert.equal(branchContents.modifiedContent, "content:HEAD:b.txt");
});

// BUG-01 regression: name-status paths must round-trip independently of core.quotePath.

function commitAll(repoRoot, message) {
  runCommand("git", ["add", "."], repoRoot);
  runCommand("git", ["commit", "-m", message], repoRoot);
}

function latestCommitSha(repoRoot) {
  return runCommand("git", ["rev-parse", "HEAD"], repoRoot).stdout.trim();
}

function tryCreateFilename(t, repoRoot, filename, contents, label) {
  try {
    writeFileSync(join(repoRoot, filename), contents);
  } catch {
    t.skip(`OS cannot create ${label} filenames`);
    return false;
  }
  return true;
}

for (const quotePath of [true, false]) {
  test(`getReviewWindowData resolves café.txt in branch scope (core.quotePath=${quotePath})`, async (t) => {
    const repoRoot = tempFixture(t);
    initRepo(repoRoot, quotePath);
    writeFileSync(join(repoRoot, "café.txt"), "before\n");
    commitAll(repoRoot, "seed café");
    writeFileSync(join(repoRoot, "café.txt"), "after\n");

    const reviewData = await getReviewWindowData(createExecApi(), repoRoot);
    const changedFiles = reviewData.files.filter((file) => file.inGitDiff);
    assert.equal(changedFiles.length, 1, "expected exactly one changed row");
    assert.equal(changedFiles[0].path, "café.txt");
    assert.equal(changedFiles[0].gitDiff?.oldPath, "café.txt");
    assert.equal(changedFiles[0].gitDiff?.newPath, "café.txt");

    const contents = await loadReviewFileContents(
      createExecApi(),
      repoRoot,
      changedFiles[0],
      "branch",
      null,
      reviewData.branchMergeBaseSha,
    );
    assert.equal(contents.originalContent, "before\n");
    assert.equal(contents.modifiedContent, "after\n");
  });

  test(`getCommitFiles resolves café.txt in working-tree scope (core.quotePath=${quotePath})`, async (t) => {
    const repoRoot = tempFixture(t);
    initRepo(repoRoot, quotePath);
    writeFileSync(join(repoRoot, "café.txt"), "before\n");
    commitAll(repoRoot, "seed café");
    writeFileSync(join(repoRoot, "café.txt"), "after\n");

    const reviewData = await getReviewWindowData(createExecApi(), repoRoot);
    const workingTreeCommit = reviewData.commits.find((commit) => commit.kind === "working-tree");
    assert.ok(workingTreeCommit, "expected working-tree commit in review data");

    const commitFiles = await getCommitFiles(createExecApi(), repoRoot, workingTreeCommit.sha);
    assert.equal(commitFiles.length, 1, "expected exactly one working-tree changed row");
    assert.equal(commitFiles[0].path, "café.txt");
    assert.equal(commitFiles[0].gitDiff?.oldPath, "café.txt");
    assert.equal(commitFiles[0].gitDiff?.newPath, "café.txt");

    const contents = await loadReviewFileContents(
      createExecApi(),
      repoRoot,
      commitFiles[0],
      "commits",
      workingTreeCommit.sha,
    );
    assert.equal(contents.originalContent, "before\n");
    assert.equal(contents.modifiedContent, "after\n");
  });

  test(`getCommitFiles resolves café.txt in historical commit scope (core.quotePath=${quotePath})`, async (t) => {
    const repoRoot = tempFixture(t);
    initRepo(repoRoot, quotePath);
    writeFileSync(join(repoRoot, "café.txt"), "before\n");
    commitAll(repoRoot, "seed café");
    writeFileSync(join(repoRoot, "café.txt"), "after\n");
    commitAll(repoRoot, "modify café");

    const commitFiles = await getCommitFiles(createExecApi(), repoRoot, latestCommitSha(repoRoot));
    assert.equal(commitFiles.length, 1, "expected exactly one historical changed row");
    assert.equal(commitFiles[0].path, "café.txt");
    assert.equal(commitFiles[0].gitDiff?.oldPath, "café.txt");
    assert.equal(commitFiles[0].gitDiff?.newPath, "café.txt");

    const contents = await loadReviewFileContents(
      createExecApi(),
      repoRoot,
      commitFiles[0],
      "commits",
      latestCommitSha(repoRoot),
    );
    assert.equal(contents.originalContent, "before\n");
    assert.equal(contents.modifiedContent, "after\n");
  });
}

test("getCommitFiles preserves exact rename source and destination paths", async (t) => {
  const repoRoot = tempFixture(t);
  initRepo(repoRoot, true);
  writeFileSync(join(repoRoot, "old café.txt"), "rename me\n");
  commitAll(repoRoot, "seed rename");
  runCommand("git", ["mv", "old café.txt", "new café.txt"], repoRoot);
  commitAll(repoRoot, "rename file");

  const commitFiles = await getCommitFiles(createExecApi(), repoRoot, latestCommitSha(repoRoot));
  assert.equal(commitFiles.length, 1, "expected exactly one renamed row");
  assert.equal(commitFiles[0].path, "new café.txt");
  assert.equal(commitFiles[0].gitDiff?.status, "renamed");
  assert.equal(commitFiles[0].gitDiff?.oldPath, "old café.txt");
  assert.equal(commitFiles[0].gitDiff?.newPath, "new café.txt");
});

for (const { label, filename, before, after, workingTree } of [
  {
    label: "tab",
    filename: "file\twith\ttab.txt",
    before: "tab-before\n",
    after: "tab-after\n",
    workingTree: false,
  },
  {
    label: "double quote",
    filename: 'file"with"quotes.txt',
    before: "quote-before\n",
    after: "quote-after\n",
    workingTree: false,
  },
  {
    label: "backslash",
    filename: "file\\with\\backslash.txt",
    before: "backslash-before\n",
    after: "backslash-after\n",
    workingTree: false,
  },
  {
    label: "newline",
    filename: "file\nwith\nnewline.txt",
    before: "newline-before\n",
    after: "newline-after\n",
    workingTree: true,
  },
  {
    label: "trailing-space",
    filename: "trailing-space ",
    before: "trailing-before\n",
    after: "trailing-after\n",
    workingTree: false,
  },
]) {
  test(`name-status round-trips ${label} filenames`, async (t) => {
    const repoRoot = tempFixture(t);
    initRepo(repoRoot, true);
    if (!tryCreateFilename(t, repoRoot, filename, before, label)) return;
    commitAll(repoRoot, `seed ${label}`);

    let commitSha;
    if (workingTree) {
      // Keep this case in the working-tree scope to exercise the bash -z path.
      writeFileSync(join(repoRoot, filename), after);
      const reviewData = await getReviewWindowData(createExecApi(), repoRoot);
      const workingTreeCommit = reviewData.commits.find((commit) => commit.kind === "working-tree");
      assert.ok(workingTreeCommit, "expected working-tree commit in review data");
      commitSha = workingTreeCommit.sha;
    } else {
      writeFileSync(join(repoRoot, filename), after);
      commitAll(repoRoot, `modify ${label}`);
      commitSha = latestCommitSha(repoRoot);
    }

    const commitFiles = await getCommitFiles(createExecApi(), repoRoot, commitSha);
    assert.equal(commitFiles.length, 1, `expected exactly one ${label} changed row`);
    assert.equal(commitFiles[0].path, filename);
    assert.equal(commitFiles[0].gitDiff?.oldPath, filename);
    assert.equal(commitFiles[0].gitDiff?.newPath, filename);

    const contents = await loadReviewFileContents(
      createExecApi(),
      repoRoot,
      commitFiles[0],
      "commits",
      commitSha,
    );
    assert.equal(contents.originalContent, before);
    assert.equal(contents.modifiedContent, after);
  });
}

test("getCommitFiles compares merge commits with their first parent", async (t) => {
  const repoRoot = tempFixture(t);
  initRepo(repoRoot);

  writeFileSync(join(repoRoot, "config.txt"), "base\\n");
  runCommand("git", ["add", "."], repoRoot);
  runCommand("git", ["commit", "-m", "root"], repoRoot);
  const rootSha = latestCommitSha(repoRoot);
  runCommand("git", ["checkout", "-b", "topic"], repoRoot);
  writeFileSync(join(repoRoot, "config.txt"), "topic\\n");
  runCommand("git", ["add", "."], repoRoot);
  runCommand("git", ["commit", "-m", "topic"], repoRoot);
  const topicSha = latestCommitSha(repoRoot);
  runCommand("git", ["checkout", "main"], repoRoot);
  writeFileSync(join(repoRoot, "config.txt"), "main\\n");
  runCommand("git", ["add", "."], repoRoot);
  runCommand("git", ["commit", "-m", "main"], repoRoot);
  spawnSync("git", ["merge", "--no-ff", "--no-commit", "topic"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  writeFileSync(join(repoRoot, "config.txt"), "resolved\\n");
  runCommand("git", ["add", "config.txt"], repoRoot);
  runCommand("git", ["commit", "-m", "merge"], repoRoot);
  const mergeSha = latestCommitSha(repoRoot);
  assert.equal(runCommand("git", ["rev-parse", "HEAD^2"], repoRoot).stdout.trim(), topicSha);

  const pi = createExecApi();

  const rootFiles = await getCommitFiles(pi, repoRoot, rootSha);
  assert.equal(rootFiles.length, 1, "expected exactly one root commit file");
  assert.equal(rootFiles[0].gitDiff?.status, "added");
  assert.equal(rootFiles[0].path, "config.txt");

  const topicFiles = await getCommitFiles(pi, repoRoot, topicSha);
  assert.equal(topicFiles.length, 1, "expected exactly one topic commit file");
  assert.equal(topicFiles[0].gitDiff?.status, "modified");
  assert.equal(topicFiles[0].path, "config.txt");

  const files = await getCommitFiles(pi, repoRoot, mergeSha);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "config.txt");
  const contents = await loadReviewFileContents(pi, repoRoot, files[0], "commits", mergeSha);
  assert.equal(contents.originalContent, "main\\n");
  assert.equal(contents.modifiedContent, "resolved\\n");
});

// Working-tree snapshot: it must match a full re-hash without doing one, and leave .git alone.

const WORKING_TREE_SHA = "__tlh_working_tree__";
const SNAPSHOT_SCRIPT_MARKER = "/tmp/tlh-annotate-git-diff-index";
const BASE_MTIME = 1_600_000_000;
const EDIT_MTIME = 1_650_000_000;
const isolatedGitConfig = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

function createSnapshotRepo(t, files = {}) {
  const root = tempFixture(t);
  const git = (...args) =>
    runCommand("git", args, root, { env: { ...process.env, ...isolatedGitConfig } }).stdout;
  // Fixed mtimes keep entries out of git's same-second re-check, so hashing counts are exact.
  const write = (path, contents, mtime = BASE_MTIME) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
    utimesSync(join(root, path), mtime, mtime);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "TLH Test");
  git("config", "user.email", "tlh@example.com");
  git("config", "gc.auto", "0");
  for (const [path, contents] of Object.entries(files)) write(path, contents);
  if (Object.keys(files).length > 0) {
    git("add", "-A");
    git("commit", "-qm", "base");
  }
  const edit = (path, contents) => write(path, contents, EDIT_MTIME);
  return { root, git, write, edit, path: (name) => join(root, name) };
}

function createSnapshotApi(t, { forceFullSnapshot = false, env = {} } = {}) {
  const real = createExecApi({ ...isolatedGitConfig, ...env });
  const tempRoot = tempFixture(t);
  const api = {
    snapshotRuns: 0,
    tempLeftovers: () => readdirSync(tempRoot),
    exec: async (command, args, options) => {
      const script = args.at(-1);
      if (!script.includes(SNAPSHOT_SCRIPT_MARKER)) return real.exec(command, args, options);
      api.snapshotRuns += 1;
      if (forceFullSnapshot && api.snapshotRuns === 1) return { code: 1, stdout: "", stderr: "" };
      const redirected = script.replaceAll(
        SNAPSHOT_SCRIPT_MARKER,
        join(tempRoot, basename(SNAPSHOT_SCRIPT_MARKER)),
      );
      return real.exec(command, [...args.slice(0, -1), redirected], options);
    },
  };
  return api;
}

function describeChanges(files) {
  return files
    .filter((file) => file.inGitDiff)
    .map((file) => `${file.gitDiff.status} ${file.gitDiff.displayPath}`);
}

function listFilesBelow(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return `${path} ${statSync(path).size} ${statSync(path).mtimeMs}`;
    })
    .sort();
}

async function assertUncommittedChanges(t, repo, expected, { snapshotRuns = 1 } = {}) {
  const indexPath = join(repo.root, repo.git("rev-parse", "--git-path", "index").trim());
  const readIndex = () => (existsSync(indexPath) ? readFileSync(indexPath) : null);
  const indexBefore = readIndex();
  const api = createSnapshotApi(t);
  const files = await getCommitFiles(api, repo.root, WORKING_TREE_SHA);
  assert.deepEqual(describeChanges(files), expected);
  assert.equal(api.snapshotRuns, snapshotRuns, "snapshot scripts run");
  assert.deepEqual(readIndex(), indexBefore, "the real index must not change");
  assert.deepEqual(api.tempLeftovers(), []);

  const fullApi = createSnapshotApi(t, { forceFullSnapshot: true });
  assert.deepEqual(files, await getCommitFiles(fullApi, repo.root, WORKING_TREE_SHA));
}

test(
  "uncommitted changes are listed without hashing untouched files or writing to .git",
  { skip: process.platform === "win32" },
  async (t) => {
    const untouched = Array.from({ length: 30 }, (_, index) => `src/untouched-${index}.txt`);
    const repo = createSnapshotRepo(t);
    const filterLog = join(tempFixture(t), "filtered.log");
    repo.git("config", "filter.log.clean", `echo %f >> '${filterLog}'; cat`);
    repo.write(".git/info/attributes", "*.txt filter=log\n");
    for (const path of [...untouched, "edited.txt", "deleted.txt", "old-name.txt"]) {
      repo.write(path, `${path}\n`.repeat(20));
    }
    repo.git("add", "-A");
    repo.git("commit", "-qm", "base");
    repo.edit("edited.txt", "edited\n");
    rmSync(repo.path("deleted.txt"));
    renameSync(repo.path("old-name.txt"), repo.path("new-name.txt"));
    repo.edit("untracked.txt", "untracked\n");
    repo.write(".git/index.lock", "another git command is running\n");
    rmSync(filterLog);

    const gitDirBefore = listFilesBelow(repo.path(".git"));
    const api = createSnapshotApi(t);
    const files = await getCommitFiles(api, repo.root, WORKING_TREE_SHA);
    assert.deepEqual(describeChanges(files), [
      "deleted deleted.txt",
      "modified edited.txt",
      "renamed old-name.txt -> new-name.txt",
      "added untracked.txt",
    ]);
    const hashed = new Set(readFileSync(filterLog, "utf8").trim().split("\n"));
    assert.deepEqual([...hashed].sort(), ["edited.txt", "new-name.txt", "untracked.txt"]);
    assert.deepEqual(listFilesBelow(repo.path(".git")), gitDirBefore);
    assert.equal(api.snapshotRuns, 1);
  },
);

test(
  "a repository without commits is listed without writing to .git",
  { skip: process.platform === "win32" },
  async (t) => {
    const repo = createSnapshotRepo(t);
    repo.write("staged.txt", "staged\n");
    repo.git("add", "staged.txt");
    repo.write("untracked.txt", "untracked\n");
    const gitDirBefore = listFilesBelow(repo.path(".git"));
    const files = await getCommitFiles(createSnapshotApi(t), repo.root, WORKING_TREE_SHA);
    assert.deepEqual(describeChanges(files), ["added staged.txt", "added untracked.txt"]);
    assert.deepEqual(listFilesBelow(repo.path(".git")), gitDirBefore);
  },
);

test(
  "an edit in the same second as the last index write is found even when size and mtime match",
  { skip: process.platform === "win32" },
  async (t) => {
    const second = 1_700_000_000;
    const repo = createSnapshotRepo(t);
    repo.git("config", "core.trustctime", "false");
    repo.write("same-second.txt", "aaaa\n", second);
    repo.git("add", "-A");
    repo.git("commit", "-qm", "base");
    utimesSync(repo.path(".git/index"), second, second);
    repo.write("same-second.txt", "bbbb\n", second);
    await assertUncommittedChanges(t, repo, ["modified same-second.txt"]);
  },
);

test(
  "staged, conflicted, removed, ignored, and merely touched entries do not leak into the list",
  { skip: process.platform === "win32" },
  async (t) => {
    const repo = createSnapshotRepo(t, {
      "conflict.txt": "base\n",
      "ignored-since.txt": "base\n",
      "removed-from-index.txt": "base\n",
      "staged-then-reverted.txt": "base\n",
      "touched.txt": "base\n",
    });
    repo.git("config", "core.autocrlf", "true");
    repo.write("touched-crlf.txt", "a\r\nb\r\n");
    repo.git("add", "-A");
    repo.git("commit", "-qm", "crlf");
    repo.git("checkout", "-qb", "other");
    repo.edit("conflict.txt", "other\n");
    repo.git("commit", "-qam", "other");
    repo.git("checkout", "-q", "main");
    repo.edit("conflict.txt", "main\n");
    repo.git("commit", "-qam", "main");
    assert.throws(() => repo.git("merge", "-q", "other"));
    assert.match(repo.git("status", "--porcelain"), /^UU conflict\.txt$/mu);

    repo.edit("staged-then-reverted.txt", "staged\n");
    repo.git("add", "staged-then-reverted.txt");
    repo.write("staged-then-reverted.txt", "base\n");
    repo.git("rm", "-q", "--cached", "removed-from-index.txt", "ignored-since.txt");
    repo.write(".git/info/exclude", "ignored-*.txt\n");
    repo.write("ignored-but-forced.txt", "forced\n");
    repo.git("add", "-f", "ignored-but-forced.txt");
    repo.write("staged-then-deleted.txt", "staged\n");
    repo.git("add", "staged-then-deleted.txt");
    rmSync(repo.path("staged-then-deleted.txt"));
    repo.write("intent-to-add.txt", "new\n");
    repo.git("add", "-N", "intent-to-add.txt");
    repo.git("config", "diff.autoRefreshIndex", "false");
    repo.edit("touched.txt", "base\n");
    repo.edit("touched-crlf.txt", "a\r\nb\r\n");

    await assertUncommittedChanges(t, repo, ["modified conflict.txt", "added intent-to-add.txt"]);
    rmSync(repo.path(".git/index"));
    await assertUncommittedChanges(t, repo, ["modified conflict.txt", "added intent-to-add.txt"]);
  },
);

test(
  "mode, type, nested-repository, and unusually named changes match a full snapshot",
  { skip: process.platform === "win32" },
  async (t) => {
    const oddNames = [
      ":(top)magic",
      "-dash",
      "back\\slash",
      "new\nline",
      'quo"te',
      "sp ace ",
      "ünï",
    ];
    const repo = createSnapshotRepo(t, {
      "directory-to-file/inner.txt": "base\n",
      "file-to-directory": "base\n",
      "file-to-link": "base\n",
      "mode.sh": "base\n",
      "untouched.txt": "base\n",
      ...Object.fromEntries(oddNames.map((name) => [`odd/${name}`, "base\n"])),
    });
    rmSync(repo.path("directory-to-file"), { recursive: true });
    repo.write("directory-to-file", "now a file\n");
    rmSync(repo.path("file-to-directory"));
    repo.write("file-to-directory/inner.txt", "now below a directory\n");
    rmSync(repo.path("file-to-link"));
    symlinkSync("untouched.txt", repo.path("file-to-link"));
    chmodSync(repo.path("mode.sh"), 0o755);
    for (const name of oddNames) repo.edit(`odd/${name}`, "edit\n");
    mkdirSync(repo.path("nested"));
    runCommand("git", ["init", "-q"], repo.path("nested"));
    createSyntheticHead(repo.path("nested"));

    const files = await getCommitFiles(createSnapshotApi(t), repo.root, WORKING_TREE_SHA);
    assert.deepEqual(
      describeChanges(files).sort(),
      [
        "added directory-to-file",
        "added file-to-directory/inner.txt",
        "added nested",
        "deleted directory-to-file/inner.txt",
        "deleted file-to-directory",
        "modified file-to-link",
        "modified mode.sh",
        ...oddNames.map((name) => `modified odd/${name}`),
      ].sort(),
    );
    await assertUncommittedChanges(t, repo, describeChanges(files));
  },
);

test(
  "edits hidden by assume-unchanged or skip-worktree flags are still listed",
  { skip: process.platform === "win32" },
  async (t) => {
    const repo = createSnapshotRepo(t, {
      "assumed.txt": "base\n",
      "skipped-deleted.txt": "base\n",
      "skipped.txt": "base\n",
    });
    repo.git("update-index", "--assume-unchanged", "assumed.txt");
    repo.git("update-index", "--skip-worktree", "skipped.txt", "skipped-deleted.txt");
    repo.edit("assumed.txt", "edit\n");
    repo.edit("skipped.txt", "edit\n");
    rmSync(repo.path("skipped-deleted.txt"));
    await assertUncommittedChanges(
      t,
      repo,
      ["modified assumed.txt", "deleted skipped-deleted.txt", "modified skipped.txt"],
      { snapshotRuns: 2 },
    );
  },
);

test(
  "a changed .gitattributes re-checks files whose stat data still looks clean",
  { skip: process.platform === "win32" },
  async (t) => {
    const repo = createSnapshotRepo(t, { "crlf.txt": "a\r\nb\r\n", "lf.txt": "a\nb\n" });
    repo.write(".gitattributes", "*.txt text\n");
    await assertUncommittedChanges(t, repo, ["added .gitattributes", "modified crlf.txt"], {
      snapshotRuns: 2,
    });
  },
);

test(
  "submodules are listed for new commits and renames but not for dirty content",
  { skip: process.platform === "win32" },
  async (t) => {
    const repo = createSnapshotRepo(t, { "top.txt": "base\n" });
    for (const name of ["ahead", "dirty", "moved"]) {
      repo.write(`${name}/inner.txt`, `${name}\n`);
      runCommand("git", ["init", "-q"], repo.path(name));
      createSyntheticHead(repo.path(name));
    }
    repo.git("add", "-A");
    repo.git("commit", "-qm", "submodules");
    repo.edit("ahead/inner.txt", "new commit\n");
    createSyntheticHead(repo.path("ahead"));
    repo.edit("dirty/inner.txt", "edit!\n");
    renameSync(repo.path("moved"), repo.path("renamed"));
    await assertUncommittedChanges(t, repo, ["modified ahead", "renamed moved -> renamed"]);
  },
);

test(
  "the branch view of a linked worktree compares the working tree with an older base",
  { skip: process.platform === "win32" },
  async (t) => {
    const repo = createSnapshotRepo(t, {
      "committed.txt": "base\n",
      "old-name.txt": "rename me\n",
      "untouched.txt": "base\n",
    });
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    const worktree = join(tempFixture(t), "linked");
    repo.git("worktree", "add", "-q", "-b", "feature", worktree);
    writeFileSync(join(worktree, "committed.txt"), "on the branch\n");
    repo.git("-C", worktree, "commit", "-qam", "branch");
    renameSync(join(worktree, "old-name.txt"), join(worktree, "new-name.txt"));

    const api = createSnapshotApi(t);
    const { files } = await getReviewWindowData(api, worktree);
    assert.deepEqual(describeChanges(files), [
      "modified committed.txt",
      "renamed old-name.txt -> new-name.txt",
    ]);
    assert.equal(api.snapshotRuns, 1);
    const fullApi = createSnapshotApi(t, { forceFullSnapshot: true });
    assert.deepEqual(files, (await getReviewWindowData(fullApi, worktree)).files);
  },
);

test(
  "files outside a sparse checkout are not listed as deleted",
  { skip: process.platform === "win32" },
  async (t) => {
    const repo = createSnapshotRepo(t, {
      "inside/old-name.txt": "rename me\n",
      "outside/moved-on-branch.txt": "not checked out\n",
    });
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    repo.git("checkout", "-qb", "feature");
    repo.git("mv", "outside/moved-on-branch.txt", "outside/new-place.txt");
    repo.git("commit", "-qm", "branch");
    repo.git("sparse-checkout", "set", "inside");
    assert.equal(existsSync(repo.path("outside")), false);
    renameSync(repo.path("inside/old-name.txt"), repo.path("inside/new-name.txt"));

    const { files } = await getReviewWindowData(createSnapshotApi(t), repo.root);
    assert.deepEqual(describeChanges(files), [
      "renamed inside/old-name.txt -> inside/new-name.txt",
    ]);
    const fullApi = createSnapshotApi(t, { forceFullSnapshot: true });
    assert.deepEqual(files, (await getReviewWindowData(fullApi, repo.root)).files);
  },
);

test(
  "a split index is read without adding shared index files to .git",
  { skip: process.platform === "win32" },
  async (t) => {
    const repo = createSnapshotRepo(t, { "edited.txt": "base\n", "untouched.txt": "base\n" });
    repo.git("config", "core.splitIndex", "true");
    repo.git("update-index", "--split-index");
    repo.edit("edited.txt", "edit\n");
    repo.edit("untracked.txt", "untracked\n");
    const gitDirBefore = listFilesBelow(repo.path(".git")).map((line) => line.split(" ")[0]);
    assert.ok(gitDirBefore.some((path) => path.includes("sharedindex.")));
    const files = await getCommitFiles(createSnapshotApi(t), repo.root, WORKING_TREE_SHA);
    assert.deepEqual(describeChanges(files), ["modified edited.txt", "added untracked.txt"]);
    assert.deepEqual(
      listFilesBelow(repo.path(".git")).map((line) => line.split(" ")[0]),
      gitDirBefore,
    );
  },
);

test(
  "an edit that a file-system monitor missed is still listed",
  { skip: process.platform === "win32" },
  async (t) => {
    const repo = createSnapshotRepo(t, { "edited.txt": "base\n", "untouched.txt": "base\n" });
    const monitor = join(tempFixture(t), "monitor");
    writeFileSync(monitor, "#!/bin/sh\nprintf 'token\\0'\n", { mode: 0o755 });
    repo.git("config", "core.fsmonitor", monitor);
    repo.git("update-index", "--fsmonitor");
    repo.git("status");
    repo.edit("edited.txt", "edit\n");
    assert.equal(repo.git("status", "--porcelain"), "");
    await assertUncommittedChanges(t, repo, ["modified edited.txt"]);
  },
);

test(
  "an unreadable file does not empty the list",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async (t) => {
    const repo = createSnapshotRepo(t, { "edited.txt": "base\n" });
    repo.edit("edited.txt", "edit\n");
    repo.write("unreadable.txt", "secret\n");
    chmodSync(repo.path("unreadable.txt"), 0o000);
    const files = await getCommitFiles(createSnapshotApi(t), repo.root, WORKING_TREE_SHA);
    assert.deepEqual(describeChanges(files), ["modified edited.txt", "added unreadable.txt"]);
  },
);

test(
  "unreadable working-tree files show a placeholder instead of empty contents",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async (t) => {
    const repo = createSnapshotRepo(t, { "edited.txt": "base\n" });
    repo.edit("edited.txt", "edit\n");
    repo.write("unreadable.txt", "secret\n");
    chmodSync(repo.path("edited.txt"), 0o000);
    chmodSync(repo.path("unreadable.txt"), 0o000);
    const api = createSnapshotApi(t);
    const files = await getCommitFiles(api, repo.root, WORKING_TREE_SHA);
    assert.deepEqual(describeChanges(files), ["modified edited.txt", "added unreadable.txt"]);

    const [tracked, untracked] = await Promise.all(
      files.map((file) =>
        loadReviewFileContents(api, repo.root, file, "commits", WORKING_TREE_SHA),
      ),
    );
    for (const contents of [tracked, untracked]) {
      assert.equal(contents.modifiedContent, "[working tree file could not be read]\n");
      assert.equal(contents.modifiedExists, true);
    }
    assert.equal(tracked.originalContent, "base\n");
  },
);

test(
  "files in a directory without permissions are not listed as deleted",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async (t) => {
    const repo = createSnapshotRepo(t, { "edited.txt": "base\n", "locked/inner.txt": "base\n" });
    repo.edit("edited.txt", "edit\n");
    chmodSync(repo.path("locked"), 0o000);
    try {
      await assertUncommittedChanges(t, repo, ["modified edited.txt"], { snapshotRuns: 2 });
    } finally {
      chmodSync(repo.path("locked"), 0o755);
    }
  },
);

test(
  "a failing or killed snapshot step cleans up and falls back to the full snapshot",
  { skip: process.platform === "win32" },
  async (t) => {
    const repo = createSnapshotRepo(t, { "edited.txt": "base\n", "untouched.txt": "base\n" });
    repo.edit("edited.txt", "edit\n");
    const bin = tempFixture(t);
    const realGit = runCommand("bash", ["-c", "command -v git"], repo.root).stdout.trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
case " $* " in *" $TLH_TEST_STEP "*)
  [ "$TLH_TEST_FAILURE" = kill ] && kill -TERM "$PPID"
  exit 1 ;;
esac
exec '${realGit}' "$@"
`,
      { mode: 0o755 },
    );
    const steps = [
      "--git-path index",
      "read-tree -i",
      "ls-files -v",
      "add -N",
      "diff.autoRefreshIndex=true diff",
    ];
    for (const failure of ["exit", "kill"]) {
      for (const step of steps) {
        const api = createSnapshotApi(t, {
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            TLH_TEST_FAILURE: failure,
            TLH_TEST_STEP: step,
          },
        });
        const files = await getCommitFiles(api, repo.root, WORKING_TREE_SHA);
        assert.deepEqual(describeChanges(files), ["modified edited.txt"], `${failure} ${step}`);
        assert.equal(api.snapshotRuns, 2, `${failure} ${step}`);
        assert.deepEqual(api.tempLeftovers(), [], `${failure} ${step}`);
      }
    }
  },
);

for (const forceFullSnapshot of [false, true]) {
  const snapshot = forceFullSnapshot ? "full" : "stat-cache";
  test(
    `a tracked rename to an ignored path leaves the copy as an addition (${snapshot} snapshot)`,
    { skip: process.platform === "win32" },
    async (t) => {
      const repo = createSnapshotRepo(t, {
        ".gitignore": "ignored/\n",
        "source.txt": "same contents\n",
      });
      mkdirSync(repo.path("ignored"));
      renameSync(repo.path("source.txt"), repo.path("ignored/dest.txt"));
      repo.git("add", "-f", "source.txt", "ignored/dest.txt");
      repo.write("copy.txt", "same contents\n");
      const indexBefore = readFileSync(repo.path(".git/index"));

      const api = createSnapshotApi(t, { forceFullSnapshot });
      const { files } = await getReviewWindowData(api, repo.root);
      assert.deepEqual(describeChanges(files), [
        "added copy.txt",
        "renamed source.txt -> ignored/dest.txt",
      ]);
      assert.equal(files.find((file) => file.path === "copy.txt").gitDiff.oldPath, null);
      assert.equal(api.snapshotRuns, forceFullSnapshot ? 2 : 1);
      assert.deepEqual(readFileSync(repo.path(".git/index")), indexBefore);
    },
  );
}

const ignoredNames = ["plain.txt", "sp ace.txt", "new\nline.txt", "glob*[1]?.txt"];

test(
  "ignored but tracked files stay in the branch view after an unrelated rename",
  { skip: process.platform === "win32" },
  async (t) => {
    const repo = createSnapshotRepo(t, {
      ".gitignore": "ignored/\n",
      "old-name.txt": "rename me\n",
      "moved.txt": "move me into the ignored folder\n",
    });
    // The base already tracks ignored files too, so they can be modified or deleted on the branch.
    for (const name of ["modified.txt", "deleted.txt"]) repo.write(`ignored/${name}`, `${name}\n`);
    repo.git("add", "-f", "ignored");
    repo.git("commit", "-qm", "ignored base");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    repo.git("checkout", "-qb", "feature");
    for (const name of ignoredNames) repo.write(`ignored/${name}`, `added ${name}\n`);
    repo.git("add", "-f", "ignored");
    repo.git("mv", "moved.txt", "ignored/moved.txt");
    repo.git("commit", "-qm", "branch");
    repo.edit("ignored/modified.txt", "changed\n");
    rmSync(repo.path("ignored/deleted.txt"));
    // Ignored and untracked: must stay hidden.
    repo.write("ignored/untracked.txt", "secret\n");
    renameSync(repo.path("old-name.txt"), repo.path("new-name.txt"));
    const indexBefore = readFileSync(repo.path(".git/index"));

    for (const forceFullSnapshot of [false, true]) {
      const api = createSnapshotApi(t, { forceFullSnapshot });
      const { files } = await getReviewWindowData(api, repo.root);
      assert.deepEqual(
        describeChanges(files).sort(),
        [
          ...ignoredNames.map((name) => `added ignored/${name}`),
          "deleted ignored/deleted.txt",
          "modified ignored/modified.txt",
          "renamed moved.txt -> ignored/moved.txt",
          "renamed old-name.txt -> new-name.txt",
        ].sort(),
      );
      assert.equal(api.snapshotRuns, forceFullSnapshot ? 2 : 1);
      assert.deepEqual(readFileSync(repo.path(".git/index")), indexBefore);
    }
  },
);
