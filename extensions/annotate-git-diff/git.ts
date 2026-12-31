import { GIT_SYMBOLIC_REF_ARGS } from "../shared/git-refs.js";
import { lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  ReviewCommitInfo,
  ReviewFile,
  ReviewFileComparison,
  ReviewFileContents,
  ReviewWindowData,
  ReviewScope,
} from "./types.js";

type ChangedPath = Pick<ReviewFileComparison, "status" | "oldPath" | "newPath">;

interface ReviewBaseInfo {
  mergeBase: string;
  baseRef: string;
}

interface WorkingTreeStatusInfo {
  hasReviewableChanges: boolean;
  hasUntracked: boolean;
  hasRenames: boolean;
  untrackedPaths: string[];
}

const WORKING_TREE_COMMIT_SHA = "__tlh_working_tree__";
const WORKING_TREE_COMMIT_SHORT_SHA = "WT";
const WORKING_TREE_COMMIT_SUBJECT = "Uncommitted changes";

function isWorkingTreeCommitSha(sha: string): boolean {
  return sha === WORKING_TREE_COMMIT_SHA;
}

function createWorkingTreeCommitInfo(): ReviewCommitInfo {
  return {
    sha: WORKING_TREE_COMMIT_SHA,
    shortSha: WORKING_TREE_COMMIT_SHORT_SHA,
    subject: WORKING_TREE_COMMIT_SUBJECT,
    authorName: "",
    authorDate: "",
    kind: "working-tree",
  };
}

async function runGitAllowFailure(
  pi: ExtensionAPI,
  repoRoot: string,
  args: string[],
): Promise<string> {
  const result = await pi.exec("git", args, { cwd: repoRoot });
  if (result.code !== 0) {
    return "";
  }
  return result.stdout;
}

async function runBashAllowFailure(
  pi: ExtensionAPI,
  repoRoot: string,
  script: string,
): Promise<string | null> {
  const result = await pi.exec(
    "env",
    ["-u", "BASH_ENV", "bash", "--noprofile", "--norc", "-c", script],
    { cwd: repoRoot },
  );
  if (result.code !== 0) {
    return null;
  }
  return result.stdout;
}

async function getRepoRoot(pi: ExtensionAPI, cwd: string): Promise<string> {
  const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
  if (result.code !== 0) {
    throw new Error("Not inside a git repository.");
  }
  return result.stdout.trim();
}

async function hasHead(pi: ExtensionAPI, repoRoot: string): Promise<boolean> {
  const result = await pi.exec("git", ["rev-parse", "--verify", "HEAD"], { cwd: repoRoot });
  return result.code === 0;
}

async function currentBranch(pi: ExtensionAPI, repoRoot: string): Promise<string> {
  const result = await pi.exec("git", ["branch", "--show-current"], { cwd: repoRoot });
  return result.code === 0 ? result.stdout.trim() || "HEAD" : "HEAD";
}

async function getUpstreamRef(pi: ExtensionAPI, repoRoot: string): Promise<string | null> {
  const output = await runGitAllowFailure(pi, repoRoot, [
    "rev-parse",
    "--abbrev-ref",
    "--symbolic-full-name",
    "@{upstream}",
  ]);
  const value = output.trim();
  return value.length > 0 ? value : null;
}

async function getOriginHeadRef(pi: ExtensionAPI, repoRoot: string): Promise<string | null> {
  const output = await runGitAllowFailure(pi, repoRoot, [...GIT_SYMBOLIC_REF_ARGS]);
  const value = output.trim();
  return value.length > 0 ? value : null;
}

function isSameBranchRef(ref: string, branch: string): boolean {
  if (!branch || branch === "HEAD") return false;
  return ref === branch || ref.endsWith(`/${branch}`);
}

async function findReviewBase(pi: ExtensionAPI, repoRoot: string): Promise<ReviewBaseInfo | null> {
  const [branch, upstreamRef, originHeadRef] = await Promise.all([
    currentBranch(pi, repoRoot),
    getUpstreamRef(pi, repoRoot),
    getOriginHeadRef(pi, repoRoot),
  ]);
  const candidates: string[] = [];
  if (upstreamRef && !isSameBranchRef(upstreamRef, branch)) {
    candidates.push(upstreamRef);
  }

  if (originHeadRef) {
    candidates.push(originHeadRef);
  }

  candidates.push("origin/main", "origin/master", "origin/develop", "main", "master", "develop");

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const mergeBase = (
      await runGitAllowFailure(pi, repoRoot, ["merge-base", "HEAD", candidate])
    ).trim();
    if (mergeBase.length > 0) {
      return { mergeBase, baseRef: candidate };
    }
  }

  return null;
}

function parseNameStatus(output: string): ChangedPath[] {
  // Output of `git ... --name-status -z`: `STATUS\0path\0` and, for R/C,
  // `STATUS\0old\0new\0`. Paths are kept verbatim (no trimming/unquoting).
  const tokens = output.split("\0");
  const changes: ChangedPath[] = [];
  for (let i = 0; i < tokens.length;) {
    const code = (tokens[i] ?? "")[0];
    if (code == null) {
      i += 1;
      continue;
    }
    if (code === "R" || code === "C") {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 3;
      if (oldPath == null || newPath == null) break;
      if (code === "R") changes.push({ status: "renamed", oldPath, newPath });
      continue;
    }
    const path = tokens[i + 1];
    i += 2;
    if (path == null) break;
    if (code === "M" || code === "T") {
      changes.push({ status: "modified", oldPath: path, newPath: path });
    } else if (code === "A") {
      changes.push({ status: "added", oldPath: null, newPath: path });
    } else if (code === "D") {
      changes.push({ status: "deleted", oldPath: path, newPath: null });
    }
  }
  return changes;
}

function parseStatusPorcelainZ(output: string): WorkingTreeStatusInfo {
  const info: WorkingTreeStatusInfo = {
    hasReviewableChanges: false,
    hasUntracked: false,
    hasRenames: false,
    untrackedPaths: [],
  };
  const tokens = output.split("\0");

  for (let index = 0; index < tokens.length;) {
    const token = tokens[index] ?? "";
    if (token.length === 0) {
      index += 1;
      continue;
    }

    const code = token.slice(0, 2);
    const path = token.slice(3);
    const isRenameOrCopy = code.includes("R") || code.includes("C");
    const isReviewablePath = code !== "!!" && path.length > 0;
    if (isReviewablePath) {
      info.hasReviewableChanges = true;
    }
    if (code === "??") {
      if (isReviewablePath) {
        info.hasUntracked = true;
        info.untrackedPaths.push(path);
      }
    } else if (isReviewablePath) {
      if (isRenameOrCopy) info.hasRenames = true;
    }

    index += isRenameOrCopy ? 2 : 1;
  }

  return info;
}

async function getWorkingTreeStatusInfo(
  pi: ExtensionAPI,
  repoRoot: string,
): Promise<WorkingTreeStatusInfo> {
  const output = await runGitAllowFailure(pi, repoRoot, [
    "status",
    "--porcelain=1",
    "--untracked-files=all",
    "-z",
  ]);
  return parseStatusPorcelainZ(output);
}

function toDisplayPath(change: ChangedPath): string {
  if (change.status === "renamed") {
    return `${change.oldPath ?? ""} -> ${change.newPath ?? ""}`;
  }
  return change.newPath ?? change.oldPath ?? "(unknown)";
}

function toComparison(change: ChangedPath): ReviewFileComparison {
  return {
    status: change.status,
    oldPath: change.oldPath,
    newPath: change.newPath,
    displayPath: toDisplayPath(change),
    hasOriginal: change.oldPath != null,
    hasModified: change.newPath != null,
  };
}

function buildBranchFileId(
  path: string,
  hasWorkingTreeFile: boolean,
  gitDiff: ReviewFileComparison,
): string {
  return ["branch", path, hasWorkingTreeFile ? "working" : "gone", gitDiff.displayPath].join("::");
}

function buildSnapshotFileId(path: string, hasWorkingTreeFile: boolean): string {
  return ["snapshot", path, hasWorkingTreeFile ? "working" : "head"].join("::");
}

function buildCommitFileId(sha: string, comparison: ReviewFileComparison): string {
  return ["commit", sha, comparison.displayPath].join("::");
}

async function getRevisionContent(
  pi: ExtensionAPI,
  repoRoot: string,
  revision: string,
  path: string,
): Promise<string> {
  const result = await pi.exec("git", ["show", `${revision}:${path}`], { cwd: repoRoot });
  if (result.code !== 0) {
    return "";
  }
  return result.stdout;
}

const WORKING_TREE_SYMLINK_CONTENT = "[working tree symlink omitted for safety]\n";
const WORKING_TREE_UNREADABLE_CONTENT = "[working tree file could not be read]\n";

type WorkingTreeEntry =
  | { kind: "file"; absolutePath: string }
  | { kind: "symlink" }
  | { kind: "missing" | "other" | "unsafe" };

function inspectWorkingTreePath(repoRoot: string, path: string): WorkingTreeEntry {
  const repoBase = resolve(repoRoot);
  const candidate = resolve(repoBase, path);
  const relativePath = relative(repoBase, candidate);
  if (relativePath.length === 0 || relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
    return { kind: "unsafe" };
  }

  const parts = relativePath.split(sep).filter(Boolean);
  let currentPath = repoBase;
  for (let index = 0; index < parts.length; index += 1) {
    currentPath = resolve(currentPath, parts[index]);
    let stat;
    try {
      stat = lstatSync(currentPath);
    } catch {
      return { kind: "missing" };
    }
    const isFinal = index === parts.length - 1;
    if (stat.isSymbolicLink()) {
      return isFinal ? { kind: "symlink" } : { kind: "unsafe" };
    }
    if (!isFinal) {
      if (!stat.isDirectory()) return { kind: "unsafe" };
      continue;
    }
    if (stat.isFile()) return { kind: "file", absolutePath: currentPath };
    return { kind: "other" };
  }

  return { kind: "unsafe" };
}

async function getWorkingTreeContent(repoRoot: string, path: string): Promise<string> {
  const entry = inspectWorkingTreePath(repoRoot, path);
  if (entry.kind === "symlink") return WORKING_TREE_SYMLINK_CONTENT;
  if (entry.kind !== "file") return "";
  try {
    return await readFile(entry.absolutePath, "utf8");
  } catch (error) {
    // ENOENT: the file vanished after it was inspected.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    return WORKING_TREE_UNREADABLE_CONTENT;
  }
}

async function getWorkingTreeBytes(repoRoot: string, path: string): Promise<Buffer | null> {
  const entry = inspectWorkingTreePath(repoRoot, path);
  if (entry.kind !== "file") return null;
  try {
    return await readFile(entry.absolutePath);
  } catch {
    return null;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function getRevisionBytes(
  pi: ExtensionAPI,
  repoRoot: string,
  revision: string,
  path: string,
): Promise<Buffer | null> {
  const spec = shellQuote(`${revision}:${path}`);
  const output = await runBashAllowFailure(pi, repoRoot, `git show ${spec} | base64`);
  if (output == null) return null;
  const encoded = output.trim();
  try {
    return Buffer.from(encoded, "base64");
  } catch {
    return null;
  }
}

const imageMimeTypes = new Map<string, string>([
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);

const binaryExtensions = new Set([
  ".7z",
  ".a",
  ".avi",
  ".bin",
  ".class",
  ".dll",
  ".dylib",
  ".eot",
  ".exe",
  ".gz",
  ".jar",
  ".lockb",
  ".map",
  ".mov",
  ".mp3",
  ".mp4",
  ".o",
  ".otf",
  ".pdf",
  ".pyc",
  ".so",
  ".svgz",
  ".tar",
  ".ttf",
  ".wasm",
  ".webm",
  ".woff",
  ".woff2",
  ".zip",
]);

function classifyFilePath(path: string): Pick<ReviewFile, "kind" | "mimeType"> {
  const extension = extname(path.toLowerCase());
  const mimeType = imageMimeTypes.get(extension) ?? null;
  if (mimeType != null) return { kind: "image", mimeType };
  if (binaryExtensions.has(extension)) return { kind: "binary", mimeType: null };
  return { kind: "text", mimeType: null };
}

interface BinarySide {
  exists: boolean;
  previewUrl: string | null;
}

function bufferToDataUrl(buffer: Buffer, mimeType: string): string {
  return `data:${mimeType};base64,${buffer.toString("base64")}`;
}

function toReviewFile(
  change: ChangedPath,
  options: Pick<ReviewFile, "id" | "worktreeStatus" | "hasWorkingTreeFile">,
): ReviewFile {
  const comparison = toComparison(change);
  const path = change.newPath ?? change.oldPath ?? comparison.displayPath;
  const meta = classifyFilePath(path);
  return {
    id: options.id,
    path,
    worktreeStatus: options.worktreeStatus,
    hasWorkingTreeFile: options.hasWorkingTreeFile,
    inGitDiff: true,
    gitDiff: comparison,
    kind: meta.kind,
    mimeType: meta.mimeType,
  };
}

async function loadBinarySideFromWorkingTree(
  repoRoot: string,
  path: string | null,
  mimeType: string | null,
): Promise<BinarySide> {
  if (path == null) return { exists: false, previewUrl: null };
  const entry = inspectWorkingTreePath(repoRoot, path);
  if (entry.kind === "symlink") return { exists: true, previewUrl: null };
  if (entry.kind !== "file") return { exists: false, previewUrl: null };
  const bytes = await getWorkingTreeBytes(repoRoot, path);
  if (bytes == null) return { exists: false, previewUrl: null };
  return { exists: true, previewUrl: mimeType ? bufferToDataUrl(bytes, mimeType) : null };
}

async function loadBinarySideFromRevision(
  pi: ExtensionAPI,
  repoRoot: string,
  revision: string,
  path: string | null,
  mimeType: string | null,
): Promise<BinarySide> {
  if (path == null) return { exists: false, previewUrl: null };
  const bytes = await getRevisionBytes(pi, repoRoot, revision, path);
  if (bytes == null) return { exists: false, previewUrl: null };
  return { exists: true, previewUrl: mimeType ? bufferToDataUrl(bytes, mimeType) : null };
}

function mergeChangedPaths(...groups: ChangedPath[][]): ChangedPath[] {
  const merged = new Map<string, ChangedPath>();
  for (const group of groups) {
    for (const change of group) {
      const key = change.newPath ?? change.oldPath ?? "";
      if (key.length === 0) continue;
      merged.set(key, change);
    }
  }
  return [...merged.values()];
}

function toUntrackedChangedPaths(paths: string[]): ChangedPath[] {
  return paths.map(
    (path) => ({ status: "added", oldPath: null, newPath: path }) satisfies ChangedPath,
  );
}

function shouldNormalizeBranchChanges(
  trackedChanges: ChangedPath[],
  workingTreeStatus: WorkingTreeStatusInfo,
): boolean {
  if (workingTreeStatus.hasRenames) return true;
  if (!workingTreeStatus.hasUntracked) return false;
  return trackedChanges.some((change) => change.status === "deleted");
}

async function getTrackedBranchReviewChanges(
  pi: ExtensionAPI,
  repoRoot: string,
  branchComparisonBase: string,
): Promise<ChangedPath[]> {
  return parseNameStatus(
    await runGitAllowFailure(pi, repoRoot, [
      "diff",
      "--find-renames",
      "-M",
      "--name-status",
      "-z",
      branchComparisonBase,
      "--",
    ]),
  );
}

// Same comparison as the full snapshot below, but it starts from a copy of the real index, so git can
// trust its stat cache instead of re-hashing every file, and untracked files are registered without
// being stored. Exits non-zero when it cannot vouch for the result. Like git status, it can miss a
// same-size edit whose old timestamp was put back (when core.trustctime is off, or within the same
// second as the file's previous change).
function buildStatCacheSnapshotScript(baseRevision: string | null): string {
  // A stale file-system monitor would hide edits; a split index would add files to the repository.
  const git = "git -c core.fsmonitor=false -c core.splitIndex=false";
  const base =
    baseRevision != null ? shellQuote(baseRevision) : '"$(git hash-object -t tree /dev/null)"';
  return [
    "set -euo pipefail",
    'tmp_dir=$(mktemp -d "/tmp/tlh-annotate-git-diff-index.XXXXXX")',
    "trap 'rm -rf \"$tmp_dir\"' EXIT",
    "{ read -r index; read -r objects; read -r sparse; } < <(git rev-parse --git-path index --git-path objects --git-path info/sparse-checkout)",
    // Files outside a sparse checkout are missing on purpose; a worktree diff can report them deleted.
    'if [[ -e "$sparse" && "$(git config --bool core.sparseCheckout)" == true ]]; then exit 1; fi',
    'export GIT_INDEX_FILE="$tmp_dir/index"',
    // -p keeps the mtime, which git compares with file mtimes to catch edits made in the same second
    // as the last index write. The reset then leaves exactly the entries of the base revision.
    'if [[ -e "$index" ]]; then cp -p "$index" "$GIT_INDEX_FILE"; fi',
    `${git} read-tree -i --reset ${base}`,
    `kinds=$(${git} ls-files -v -s | LC_ALL=C sed -n -e 's/^[a-zS] .*/flagged/p' -e 's/^. 160000 .*/submodule/p')`,
    // Assume-unchanged and skip-worktree flags would hide edits.
    'if [[ "$kinds" == *flagged* ]]; then exit 1; fi',
    // A worktree diff also lists submodules that are merely dirty, and misses their renames.
    'if [[ "$kinds" == *submodule* ]]; then',
    `  ${git} add -A -- .`,
    `  ${git} diff --cached --find-renames -M --name-status -z ${base} --`,
    "else",
    // Even `add -N` stores an empty blob; keep it out of the repository. It complains about files it
    // cannot reach, such as those in a directory without permissions; the diff would list them deleted.
    `  complaints=$(GIT_OBJECT_DIRECTORY="$tmp_dir" GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects" ${git} add -N --no-warn-embedded-repo -- . 2>&1)`,
    '  if [[ -n "$complaints" ]]; then exit 1; fi',
    `  ${git} -c diff.autoRefreshIndex=true diff --find-renames -M --name-status -z ${base} --`,
    "fi",
  ].join("\n");
}

function changesGitAttributes({ oldPath, newPath }: ChangedPath): boolean {
  return [oldPath, newPath].some((path) => path != null && /(^|\/)\.gitattributes$/i.test(path));
}

async function getWorkingTreeSnapshotChanges(
  pi: ExtensionAPI,
  repoRoot: string,
  baseRevision: string | null,
): Promise<ChangedPath[]> {
  const statCacheOutput = await runBashAllowFailure(
    pi,
    repoRoot,
    buildStatCacheSnapshotScript(baseRevision),
  );
  if (statCacheOutput != null) {
    const changes = parseNameStatus(statCacheOutput);
    // New conversion rules can change what an untouched file normalizes to, which stats cannot show.
    if (!changes.some(changesGitAttributes)) return changes;
  }

  const scriptLines = [
    "set -euo pipefail",
    'tmp_index=$(mktemp "/tmp/tlh-annotate-git-diff-index.XXXXXX")',
    "trap 'rm -f \"$tmp_index\"' EXIT",
    'export GIT_INDEX_FILE="$tmp_index"',
  ];
  if (baseRevision != null) {
    scriptLines.push(`git read-tree ${shellQuote(baseRevision)}`);
  } else {
    scriptLines.push('rm -f "$tmp_index"');
  }
  scriptLines.push("git add -A -- .");
  scriptLines.push(
    baseRevision != null
      ? `git diff --cached --find-renames -M --name-status -z ${shellQuote(baseRevision)} --`
      : "git diff --cached --find-renames -M --name-status -z --root --",
  );
  const output = await runBashAllowFailure(pi, repoRoot, scriptLines.join("\n"));
  return parseNameStatus(output ?? statCacheOutput ?? "");
}

// The snapshot's reset index loses files that are tracked but match an ignore rule, so take their
// entries from the tracked diff.
async function restoreIgnoredTrackedChanges(
  pi: ExtensionAPI,
  repoRoot: string,
  snapshotChanges: ChangedPath[],
  trackedChanges: ChangedPath[],
): Promise<ChangedPath[]> {
  const output = await runGitAllowFailure(pi, repoRoot, [
    "ls-files",
    "-c",
    "-i",
    "--exclude-standard",
    "-z",
  ]);
  const ignoredPaths = new Set(output.split("\0").filter(Boolean));
  if (ignoredPaths.size === 0) return snapshotChanges;
  const snapshotPaths = new Set(snapshotChanges.map((change) => change.newPath));
  const missing = trackedChanges.filter(
    ({ newPath }) => newPath != null && ignoredPaths.has(newPath) && !snapshotPaths.has(newPath),
  );
  // Without the ignored destination, Git can pair the source with a copy or report it deleted.
  const renamedFrom = new Set(
    missing.filter((change) => change.status === "renamed").map((change) => change.oldPath),
  );
  return [
    ...snapshotChanges.flatMap<ChangedPath>((change) => {
      if (!renamedFrom.has(change.oldPath)) return change;
      if (change.status === "deleted") return [];
      if (change.status === "renamed") {
        return { status: "added", oldPath: null, newPath: change.newPath };
      }
      return change;
    }),
    ...missing,
  ];
}

async function getBranchReviewChanges(
  pi: ExtensionAPI,
  repoRoot: string,
  branchComparisonBase: string | null,
  workingTreeStatus: WorkingTreeStatusInfo,
): Promise<ChangedPath[]> {
  if (!branchComparisonBase) return [];
  const trackedChanges = await getTrackedBranchReviewChanges(pi, repoRoot, branchComparisonBase);
  if (shouldNormalizeBranchChanges(trackedChanges, workingTreeStatus)) {
    const snapshot = await getWorkingTreeSnapshotChanges(pi, repoRoot, branchComparisonBase);
    return restoreIgnoredTrackedChanges(pi, repoRoot, snapshot, trackedChanges);
  }
  return mergeChangedPaths(
    trackedChanges,
    toUntrackedChangedPaths(workingTreeStatus.untrackedPaths),
  );
}

async function getWorkingTreeReviewChanges(
  pi: ExtensionAPI,
  repoRoot: string,
  repositoryHasHead: boolean,
): Promise<ChangedPath[]> {
  return getWorkingTreeSnapshotChanges(pi, repoRoot, repositoryHasHead ? "HEAD" : null);
}

async function listReviewableRepositoryPaths(
  pi: ExtensionAPI,
  repoRoot: string,
): Promise<string[]> {
  const output = await runGitAllowFailure(pi, repoRoot, [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
  ]);
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const path of output.split("\0")) {
    if (path.length === 0 || seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  return paths;
}

function hasWorkingTreeFile(repoRoot: string, path: string): boolean {
  const entry = inspectWorkingTreePath(repoRoot, path);
  return entry.kind === "file" || entry.kind === "symlink";
}

// An empty, "." or ".." part can lead out of the folders a path names, and so can a backslash on
// Windows. These paths get the full check.
const UNUSUAL_PATH = /\\|(?:^|\/)\.{0,2}(?:\/|$)/;

// hasWorkingTreeFile for a whole listing: it looks at each folder once, not once per file. Folders
// can change afterwards, so create one per listing and never use it to decide what may be read.
function createListingFileCheck(repoRoot: string): (path: string) => boolean {
  const repoBase = resolve(repoRoot);
  const folders = new Map<string, boolean>();
  const inspect = (path: string) => {
    try {
      return lstatSync(`${repoBase}/${path}`);
    } catch {
      return null;
    }
  };
  const isFolder = (path: string): boolean => {
    let known = folders.get(path);
    if (known === undefined) {
      known = inspect(path)?.isDirectory() ?? false;
      folders.set(path, known);
    }
    return known;
  };
  return (path) => {
    if (UNUSUAL_PATH.test(path)) return hasWorkingTreeFile(repoRoot, path);
    for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
      if (!isFolder(path.slice(0, end))) return false;
    }
    const stat = inspect(path);
    return stat != null && (stat.isFile() || stat.isSymbolicLink());
  };
}

function toSnapshotReviewFile(path: string, workingTreeFile: boolean): ReviewFile {
  const meta = classifyFilePath(path);
  return {
    id: buildSnapshotFileId(path, workingTreeFile),
    path,
    worktreeStatus: null,
    hasWorkingTreeFile: workingTreeFile,
    inGitDiff: false,
    gitDiff: null,
    kind: meta.kind,
    mimeType: meta.mimeType,
  };
}

function getAllReviewFiles(
  repoRoot: string,
  branchChanges: ChangedPath[],
  repositoryPaths: string[],
): { allFiles: ReviewFile[]; branchFiles: ReviewFile[] } {
  const branchFiles = branchChanges.map(toBranchReviewFile);
  const branchFilesByPath = new Map(branchFiles.map((file) => [file.path, file]));
  const seenPaths = new Set<string>();
  const allFiles: ReviewFile[] = [];
  const isOnDisk = createListingFileCheck(repoRoot);

  for (const path of repositoryPaths) {
    seenPaths.add(path);
    allFiles.push(branchFilesByPath.get(path) ?? toSnapshotReviewFile(path, isOnDisk(path)));
  }

  for (const file of branchFiles) {
    if (seenPaths.has(file.path)) continue;
    allFiles.push(file);
  }

  allFiles.sort(compareReviewFiles);
  branchFiles.sort(compareReviewFiles);
  return { allFiles, branchFiles };
}

function compareReviewFiles(a: ReviewFile, b: ReviewFile): number {
  return a.path.localeCompare(b.path);
}

function toBranchReviewFile(change: ChangedPath): ReviewFile {
  const comparison = toComparison(change);
  const path = change.newPath ?? change.oldPath ?? comparison.displayPath;
  return toReviewFile(change, {
    id: buildBranchFileId(path, change.newPath != null, comparison),
    worktreeStatus: change.status,
    hasWorkingTreeFile: change.newPath != null,
  });
}

export async function getReviewWindowData(
  pi: ExtensionAPI,
  cwd: string,
): Promise<ReviewWindowData> {
  const repoRoot = await getRepoRoot(pi, cwd);
  // Start independent git calls together. Every started promise is joined by
  // the Promise.all calls below so no rejection goes unhandled.
  const repositoryPathsPromise = listReviewableRepositoryPaths(pi, repoRoot);
  const workingTreeStatusPromise = getWorkingTreeStatusInfo(pi, repoRoot);
  const baseInfoPromise = (async () => {
    const repositoryHasHead = await hasHead(pi, repoRoot);
    const reviewBase = repositoryHasHead ? await findReviewBase(pi, repoRoot) : null;
    return { repositoryHasHead, reviewBase };
  })();
  const commitsPromise = baseInfoPromise.then(({ reviewBase }) =>
    reviewBase ? listRangeCommits(pi, repoRoot, `${reviewBase.mergeBase}..HEAD`, 100) : [],
  );
  const filesPromise = (async () => {
    const [{ repositoryHasHead, reviewBase }, workingTreeStatus, repositoryPaths] =
      await Promise.all([baseInfoPromise, workingTreeStatusPromise, repositoryPathsPromise]);
    const branchComparisonBase = reviewBase?.mergeBase ?? (repositoryHasHead ? "HEAD" : null);
    const branchChanges = repositoryHasHead
      ? await getBranchReviewChanges(pi, repoRoot, branchComparisonBase, workingTreeStatus)
      : await getWorkingTreeReviewChanges(pi, repoRoot, false);
    const reviewableBranchChanges = branchChanges.filter(
      (change) => (change.newPath ?? change.oldPath ?? "").length > 0,
    );
    const { allFiles, branchFiles } = getAllReviewFiles(
      repoRoot,
      reviewableBranchChanges,
      repositoryPaths,
    );
    return {
      repositoryHasHead,
      reviewBase,
      workingTreeStatus,
      branchComparisonBase,
      files: allFiles,
      branchFiles,
    };
  })();
  const [commits, filesResult] = await Promise.all([commitsPromise, filesPromise]);
  const {
    repositoryHasHead,
    reviewBase,
    workingTreeStatus,
    branchComparisonBase,
    files,
    branchFiles,
  } = filesResult;
  const workingTreeCommit = workingTreeStatus.hasReviewableChanges
    ? [createWorkingTreeCommitInfo()]
    : [];
  const fallbackCommits =
    repositoryHasHead &&
    branchFiles.length === 0 &&
    commits.length === 0 &&
    !workingTreeStatus.hasReviewableChanges
      ? await listRangeCommits(pi, repoRoot, "HEAD", 20)
      : commits;

  return {
    repoRoot,
    files,
    commits: [...workingTreeCommit, ...fallbackCommits],
    branchBaseRef: reviewBase?.baseRef ?? null,
    branchMergeBaseSha: branchComparisonBase,
    repositoryHasHead,
  };
}

async function listRangeCommits(
  pi: ExtensionAPI,
  repoRoot: string,
  range: string,
  limit: number,
): Promise<ReviewCommitInfo[]> {
  const sep = "\x1f";
  const format = ["%H", "%h", "%s", "%an", "%aI"].join(sep);
  const output = await runGitAllowFailure(pi, repoRoot, [
    "log",
    `-${limit}`,
    `--format=${format}`,
    range,
  ]);
  return output
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .map((line) => {
      const [sha, shortSha, subject, authorName, authorDate] = line.split(sep);
      return {
        sha: sha ?? "",
        shortSha: shortSha ?? (sha ?? "").slice(0, 7),
        subject: subject ?? "",
        authorName: authorName ?? "",
        authorDate: authorDate ?? "",
        kind: "commit",
      } satisfies ReviewCommitInfo;
    })
    .filter((commit) => commit.sha.length > 0);
}

export async function getCommitFiles(
  pi: ExtensionAPI,
  repoRoot: string,
  sha: string,
): Promise<ReviewFile[]> {
  if (isWorkingTreeCommitSha(sha)) {
    const repositoryHasHead = await hasHead(pi, repoRoot);
    const changes = (await getWorkingTreeReviewChanges(pi, repoRoot, repositoryHasHead)).filter(
      (change) => (change.newPath ?? change.oldPath ?? "").length > 0,
    );
    return changes
      .map((change): ReviewFile => {
        const comparison = toComparison(change);
        return toReviewFile(change, {
          id: buildCommitFileId(sha, comparison),
          worktreeStatus: change.status,
          hasWorkingTreeFile: change.newPath != null,
        });
      })
      .sort(compareReviewFiles);
  }

  // Merge commits need an explicit first-parent comparison. Without it,
  // diff-tree's default combined-diff mode omits files whose resolution is
  // reviewable against the first parent.
  const isMerge =
    (await pi.exec("git", ["rev-parse", "--verify", `${sha}^2`], { cwd: repoRoot })).code === 0;
  const output = isMerge
    ? await runGitAllowFailure(pi, repoRoot, [
        "diff-tree",
        "--find-renames",
        "-M",
        "--name-status",
        "-z",
        "--no-commit-id",
        "-r",
        `${sha}^1`,
        sha,
      ])
    : await runGitAllowFailure(pi, repoRoot, [
        "diff-tree",
        "--root",
        "--find-renames",
        "-M",
        "--name-status",
        "-z",
        "--no-commit-id",
        "-r",
        sha,
      ]);
  const changes = parseNameStatus(output).filter(
    (change) => (change.newPath ?? change.oldPath ?? "").length > 0,
  );
  return changes
    .map((change): ReviewFile => {
      const comparison = toComparison(change);
      return toReviewFile(change, {
        id: buildCommitFileId(sha, comparison),
        worktreeStatus: null,
        hasWorkingTreeFile: false,
      });
    })
    .sort(compareReviewFiles);
}

export async function loadReviewFileContents(
  pi: ExtensionAPI,
  repoRoot: string,
  file: ReviewFile,
  scope: ReviewScope,
  commitSha: string | null = null,
  branchMergeBaseSha: string | null = null,
): Promise<ReviewFileContents> {
  const emptyContents: ReviewFileContents = {
    originalContent: "",
    modifiedContent: "",
    kind: file.kind,
    mimeType: file.mimeType,
    originalExists: false,
    modifiedExists: false,
    originalPreviewUrl: null,
    modifiedPreviewUrl: null,
  };

  let originalRevision: string | null = null;
  let originalPath: string | null = null;
  let modifiedRevision: string | null = file.hasWorkingTreeFile ? null : "HEAD";
  let modifiedPath: string | null = file.path;

  if (scope !== "all") {
    const comparison = file.gitDiff;
    if (comparison == null) return emptyContents;
    originalPath = comparison.oldPath;
    modifiedPath = comparison.newPath;

    if (scope === "commits") {
      if (!commitSha) return emptyContents;
      if (isWorkingTreeCommitSha(commitSha)) {
        originalRevision = (await hasHead(pi, repoRoot)) ? "HEAD" : null;
        modifiedRevision = null;
        if (!file.hasWorkingTreeFile) modifiedPath = null;
      } else {
        originalRevision = `${commitSha}^`;
        modifiedRevision = commitSha;
      }
    } else {
      if (!branchMergeBaseSha) return emptyContents;
      originalRevision = branchMergeBaseSha;
    }
  }

  if (file.kind !== "text") {
    const [originalSide, modifiedSide] = await Promise.all([
      originalRevision == null
        ? Promise.resolve({ exists: false, previewUrl: null })
        : loadBinarySideFromRevision(pi, repoRoot, originalRevision, originalPath, file.mimeType),
      modifiedRevision == null
        ? loadBinarySideFromWorkingTree(repoRoot, modifiedPath, file.mimeType)
        : loadBinarySideFromRevision(pi, repoRoot, modifiedRevision, modifiedPath, file.mimeType),
    ]);
    return {
      ...emptyContents,
      originalExists: originalSide.exists,
      modifiedExists: modifiedSide.exists,
      originalPreviewUrl: originalSide.previewUrl,
      modifiedPreviewUrl: modifiedSide.previewUrl,
    };
  }

  const modifiedWorkingTreeExists =
    modifiedRevision == null && modifiedPath != null
      ? hasWorkingTreeFile(repoRoot, modifiedPath)
      : false;
  const [originalContent, modifiedContent] = await Promise.all([
    originalRevision == null || originalPath == null
      ? Promise.resolve("")
      : getRevisionContent(pi, repoRoot, originalRevision, originalPath),
    modifiedPath == null
      ? Promise.resolve("")
      : modifiedRevision == null
        ? getWorkingTreeContent(repoRoot, modifiedPath)
        : getRevisionContent(pi, repoRoot, modifiedRevision, modifiedPath),
  ]);
  const modifiedExists =
    modifiedRevision == null || scope === "branch"
      ? modifiedWorkingTreeExists
      : modifiedPath != null &&
        (scope !== "all" || modifiedContent.length > 0 || modifiedPath.length > 0);
  return {
    ...emptyContents,
    originalContent: scope === "all" ? modifiedContent : originalContent,
    modifiedContent,
    originalExists:
      scope === "all" ? modifiedExists : originalRevision != null && originalPath != null,
    modifiedExists,
  };
}

export const __testing = {
  parseNameStatus,
  parseStatusPorcelainZ,
  shouldNormalizeBranchChanges,
};
