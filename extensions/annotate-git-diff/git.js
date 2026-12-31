// Generated from extensions/annotate-git-diff/git.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { GIT_SYMBOLIC_REF_ARGS } from "../shared/git-refs.js";
import { lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, relative, resolve, sep } from "node:path";
const WORKING_TREE_COMMIT_SHA = "__tlh_working_tree__";
const WORKING_TREE_COMMIT_SHORT_SHA = "WT";
const WORKING_TREE_COMMIT_SUBJECT = "Uncommitted changes";
function isWorkingTreeCommitSha(sha) {
    return sha === WORKING_TREE_COMMIT_SHA;
}
function createWorkingTreeCommitInfo() {
    return {
        sha: WORKING_TREE_COMMIT_SHA,
        shortSha: WORKING_TREE_COMMIT_SHORT_SHA,
        subject: WORKING_TREE_COMMIT_SUBJECT,
        authorName: "",
        authorDate: "",
        kind: "working-tree",
    };
}
async function runGitAllowFailure(pi, repoRoot, args) {
    const result = await pi.exec("git", args, { cwd: repoRoot });
    if (result.code !== 0) {
        return "";
    }
    return result.stdout;
}
async function runBashAllowFailure(pi, repoRoot, script) {
    const result = await pi.exec("env", ["-u", "BASH_ENV", "bash", "--noprofile", "--norc", "-c", script], { cwd: repoRoot });
    if (result.code !== 0) {
        return null;
    }
    return result.stdout;
}
async function getRepoRoot(pi, cwd) {
    const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
    if (result.code !== 0) {
        throw new Error("Not inside a git repository.");
    }
    return result.stdout.trim();
}
async function hasHead(pi, repoRoot) {
    const result = await pi.exec("git", ["rev-parse", "--verify", "HEAD"], { cwd: repoRoot });
    return result.code === 0;
}
async function currentBranch(pi, repoRoot) {
    const result = await pi.exec("git", ["branch", "--show-current"], { cwd: repoRoot });
    return result.code === 0 ? result.stdout.trim() || "HEAD" : "HEAD";
}
async function getUpstreamRef(pi, repoRoot) {
    const output = await runGitAllowFailure(pi, repoRoot, [
        "rev-parse",
        "--abbrev-ref",
        "--symbolic-full-name",
        "@{upstream}",
    ]);
    const value = output.trim();
    return value.length > 0 ? value : null;
}
async function getOriginHeadRef(pi, repoRoot) {
    const output = await runGitAllowFailure(pi, repoRoot, [...GIT_SYMBOLIC_REF_ARGS]);
    const value = output.trim();
    return value.length > 0 ? value : null;
}
function isSameBranchRef(ref, branch) {
    if (!branch || branch === "HEAD")
        return false;
    return ref === branch || ref.endsWith(`/${branch}`);
}
async function findReviewBase(pi, repoRoot) {
    const [branch, upstreamRef, originHeadRef] = await Promise.all([
        currentBranch(pi, repoRoot),
        getUpstreamRef(pi, repoRoot),
        getOriginHeadRef(pi, repoRoot),
    ]);
    const candidates = [];
    if (upstreamRef && !isSameBranchRef(upstreamRef, branch)) {
        candidates.push(upstreamRef);
    }
    if (originHeadRef) {
        candidates.push(originHeadRef);
    }
    candidates.push("origin/main", "origin/master", "origin/develop", "main", "master", "develop");
    const seen = new Set();
    for (const candidate of candidates) {
        if (!candidate || seen.has(candidate))
            continue;
        seen.add(candidate);
        const mergeBase = (await runGitAllowFailure(pi, repoRoot, ["merge-base", "HEAD", candidate])).trim();
        if (mergeBase.length > 0) {
            return { mergeBase, baseRef: candidate };
        }
    }
    return null;
}
function parseNameStatus(output) {
    const tokens = output.split("\0");
    const changes = [];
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
            if (oldPath == null || newPath == null)
                break;
            if (code === "R")
                changes.push({ status: "renamed", oldPath, newPath });
            continue;
        }
        const path = tokens[i + 1];
        i += 2;
        if (path == null)
            break;
        if (code === "M" || code === "T") {
            changes.push({ status: "modified", oldPath: path, newPath: path });
        }
        else if (code === "A") {
            changes.push({ status: "added", oldPath: null, newPath: path });
        }
        else if (code === "D") {
            changes.push({ status: "deleted", oldPath: path, newPath: null });
        }
    }
    return changes;
}
function parseStatusPorcelainZ(output) {
    const info = {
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
        }
        else if (isReviewablePath) {
            if (isRenameOrCopy)
                info.hasRenames = true;
        }
        index += isRenameOrCopy ? 2 : 1;
    }
    return info;
}
async function getWorkingTreeStatusInfo(pi, repoRoot) {
    const output = await runGitAllowFailure(pi, repoRoot, [
        "status",
        "--porcelain=1",
        "--untracked-files=all",
        "-z",
    ]);
    return parseStatusPorcelainZ(output);
}
function toDisplayPath(change) {
    if (change.status === "renamed") {
        return `${change.oldPath ?? ""} -> ${change.newPath ?? ""}`;
    }
    return change.newPath ?? change.oldPath ?? "(unknown)";
}
function toComparison(change) {
    return {
        status: change.status,
        oldPath: change.oldPath,
        newPath: change.newPath,
        displayPath: toDisplayPath(change),
        hasOriginal: change.oldPath != null,
        hasModified: change.newPath != null,
    };
}
function buildBranchFileId(path, hasWorkingTreeFile, gitDiff) {
    return ["branch", path, hasWorkingTreeFile ? "working" : "gone", gitDiff.displayPath].join("::");
}
function buildSnapshotFileId(path, hasWorkingTreeFile) {
    return ["snapshot", path, hasWorkingTreeFile ? "working" : "head"].join("::");
}
function buildCommitFileId(sha, comparison) {
    return ["commit", sha, comparison.displayPath].join("::");
}
async function getRevisionContent(pi, repoRoot, revision, path) {
    const result = await pi.exec("git", ["show", `${revision}:${path}`], { cwd: repoRoot });
    if (result.code !== 0) {
        return "";
    }
    return result.stdout;
}
const WORKING_TREE_SYMLINK_CONTENT = "[working tree symlink omitted for safety]\n";
const WORKING_TREE_UNREADABLE_CONTENT = "[working tree file could not be read]\n";
function inspectWorkingTreePath(repoRoot, path) {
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
        }
        catch {
            return { kind: "missing" };
        }
        const isFinal = index === parts.length - 1;
        if (stat.isSymbolicLink()) {
            return isFinal ? { kind: "symlink" } : { kind: "unsafe" };
        }
        if (!isFinal) {
            if (!stat.isDirectory())
                return { kind: "unsafe" };
            continue;
        }
        if (stat.isFile())
            return { kind: "file", absolutePath: currentPath };
        return { kind: "other" };
    }
    return { kind: "unsafe" };
}
async function getWorkingTreeContent(repoRoot, path) {
    const entry = inspectWorkingTreePath(repoRoot, path);
    if (entry.kind === "symlink")
        return WORKING_TREE_SYMLINK_CONTENT;
    if (entry.kind !== "file")
        return "";
    try {
        return await readFile(entry.absolutePath, "utf8");
    }
    catch (error) {
        if (error.code === "ENOENT")
            return "";
        return WORKING_TREE_UNREADABLE_CONTENT;
    }
}
async function getWorkingTreeBytes(repoRoot, path) {
    const entry = inspectWorkingTreePath(repoRoot, path);
    if (entry.kind !== "file")
        return null;
    try {
        return await readFile(entry.absolutePath);
    }
    catch {
        return null;
    }
}
function shellQuote(value) {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}
async function getRevisionBytes(pi, repoRoot, revision, path) {
    const spec = shellQuote(`${revision}:${path}`);
    const output = await runBashAllowFailure(pi, repoRoot, `git show ${spec} | base64`);
    if (output == null)
        return null;
    const encoded = output.trim();
    try {
        return Buffer.from(encoded, "base64");
    }
    catch {
        return null;
    }
}
const imageMimeTypes = new Map([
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
function classifyFilePath(path) {
    const extension = extname(path.toLowerCase());
    const mimeType = imageMimeTypes.get(extension) ?? null;
    if (mimeType != null)
        return { kind: "image", mimeType };
    if (binaryExtensions.has(extension))
        return { kind: "binary", mimeType: null };
    return { kind: "text", mimeType: null };
}
function bufferToDataUrl(buffer, mimeType) {
    return `data:${mimeType};base64,${buffer.toString("base64")}`;
}
function toReviewFile(change, options) {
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
async function loadBinarySideFromWorkingTree(repoRoot, path, mimeType) {
    if (path == null)
        return { exists: false, previewUrl: null };
    const entry = inspectWorkingTreePath(repoRoot, path);
    if (entry.kind === "symlink")
        return { exists: true, previewUrl: null };
    if (entry.kind !== "file")
        return { exists: false, previewUrl: null };
    const bytes = await getWorkingTreeBytes(repoRoot, path);
    if (bytes == null)
        return { exists: false, previewUrl: null };
    return { exists: true, previewUrl: mimeType ? bufferToDataUrl(bytes, mimeType) : null };
}
async function loadBinarySideFromRevision(pi, repoRoot, revision, path, mimeType) {
    if (path == null)
        return { exists: false, previewUrl: null };
    const bytes = await getRevisionBytes(pi, repoRoot, revision, path);
    if (bytes == null)
        return { exists: false, previewUrl: null };
    return { exists: true, previewUrl: mimeType ? bufferToDataUrl(bytes, mimeType) : null };
}
function mergeChangedPaths(...groups) {
    const merged = new Map();
    for (const group of groups) {
        for (const change of group) {
            const key = change.newPath ?? change.oldPath ?? "";
            if (key.length === 0)
                continue;
            merged.set(key, change);
        }
    }
    return [...merged.values()];
}
function toUntrackedChangedPaths(paths) {
    return paths.map((path) => ({ status: "added", oldPath: null, newPath: path }));
}
function shouldNormalizeBranchChanges(trackedChanges, workingTreeStatus) {
    if (workingTreeStatus.hasRenames)
        return true;
    if (!workingTreeStatus.hasUntracked)
        return false;
    return trackedChanges.some((change) => change.status === "deleted");
}
async function getTrackedBranchReviewChanges(pi, repoRoot, branchComparisonBase) {
    return parseNameStatus(await runGitAllowFailure(pi, repoRoot, [
        "diff",
        "--find-renames",
        "-M",
        "--name-status",
        "-z",
        branchComparisonBase,
        "--",
    ]));
}
function buildStatCacheSnapshotScript(baseRevision) {
    const git = "git -c core.fsmonitor=false -c core.splitIndex=false";
    const base = baseRevision != null ? shellQuote(baseRevision) : '"$(git hash-object -t tree /dev/null)"';
    return [
        "set -euo pipefail",
        'tmp_dir=$(mktemp -d "/tmp/tlh-annotate-git-diff-index.XXXXXX")',
        "trap 'rm -rf \"$tmp_dir\"' EXIT",
        "{ read -r index; read -r objects; read -r sparse; } < <(git rev-parse --git-path index --git-path objects --git-path info/sparse-checkout)",
        'if [[ -e "$sparse" && "$(git config --bool core.sparseCheckout)" == true ]]; then exit 1; fi',
        'export GIT_INDEX_FILE="$tmp_dir/index"',
        'if [[ -e "$index" ]]; then cp -p "$index" "$GIT_INDEX_FILE"; fi',
        `${git} read-tree -i --reset ${base}`,
        `kinds=$(${git} ls-files -v -s | LC_ALL=C sed -n -e 's/^[a-zS] .*/flagged/p' -e 's/^. 160000 .*/submodule/p')`,
        'if [[ "$kinds" == *flagged* ]]; then exit 1; fi',
        'if [[ "$kinds" == *submodule* ]]; then',
        `  ${git} add -A -- .`,
        `  ${git} diff --cached --find-renames -M --name-status -z ${base} --`,
        "else",
        `  complaints=$(GIT_OBJECT_DIRECTORY="$tmp_dir" GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects" ${git} add -N --no-warn-embedded-repo -- . 2>&1)`,
        '  if [[ -n "$complaints" ]]; then exit 1; fi',
        `  ${git} -c diff.autoRefreshIndex=true diff --find-renames -M --name-status -z ${base} --`,
        "fi",
    ].join("\n");
}
function changesGitAttributes({ oldPath, newPath }) {
    return [oldPath, newPath].some((path) => path != null && /(^|\/)\.gitattributes$/i.test(path));
}
async function getWorkingTreeSnapshotChanges(pi, repoRoot, baseRevision) {
    const statCacheOutput = await runBashAllowFailure(pi, repoRoot, buildStatCacheSnapshotScript(baseRevision));
    if (statCacheOutput != null) {
        const changes = parseNameStatus(statCacheOutput);
        if (!changes.some(changesGitAttributes))
            return changes;
    }
    const scriptLines = [
        "set -euo pipefail",
        'tmp_index=$(mktemp "/tmp/tlh-annotate-git-diff-index.XXXXXX")',
        "trap 'rm -f \"$tmp_index\"' EXIT",
        'export GIT_INDEX_FILE="$tmp_index"',
    ];
    if (baseRevision != null) {
        scriptLines.push(`git read-tree ${shellQuote(baseRevision)}`);
    }
    else {
        scriptLines.push('rm -f "$tmp_index"');
    }
    scriptLines.push("git add -A -- .");
    scriptLines.push(baseRevision != null
        ? `git diff --cached --find-renames -M --name-status -z ${shellQuote(baseRevision)} --`
        : "git diff --cached --find-renames -M --name-status -z --root --");
    const output = await runBashAllowFailure(pi, repoRoot, scriptLines.join("\n"));
    return parseNameStatus(output ?? statCacheOutput ?? "");
}
async function restoreIgnoredTrackedChanges(pi, repoRoot, snapshotChanges, trackedChanges) {
    const output = await runGitAllowFailure(pi, repoRoot, [
        "ls-files",
        "-c",
        "-i",
        "--exclude-standard",
        "-z",
    ]);
    const ignoredPaths = new Set(output.split("\0").filter(Boolean));
    if (ignoredPaths.size === 0)
        return snapshotChanges;
    const snapshotPaths = new Set(snapshotChanges.map((change) => change.newPath));
    const missing = trackedChanges.filter(({ newPath }) => newPath != null && ignoredPaths.has(newPath) && !snapshotPaths.has(newPath));
    const renamedFrom = new Set(missing.filter((change) => change.status === "renamed").map((change) => change.oldPath));
    return [
        ...snapshotChanges.flatMap((change) => {
            if (!renamedFrom.has(change.oldPath))
                return change;
            if (change.status === "deleted")
                return [];
            if (change.status === "renamed") {
                return { status: "added", oldPath: null, newPath: change.newPath };
            }
            return change;
        }),
        ...missing,
    ];
}
async function getBranchReviewChanges(pi, repoRoot, branchComparisonBase, workingTreeStatus) {
    if (!branchComparisonBase)
        return [];
    const trackedChanges = await getTrackedBranchReviewChanges(pi, repoRoot, branchComparisonBase);
    if (shouldNormalizeBranchChanges(trackedChanges, workingTreeStatus)) {
        const snapshot = await getWorkingTreeSnapshotChanges(pi, repoRoot, branchComparisonBase);
        return restoreIgnoredTrackedChanges(pi, repoRoot, snapshot, trackedChanges);
    }
    return mergeChangedPaths(trackedChanges, toUntrackedChangedPaths(workingTreeStatus.untrackedPaths));
}
async function getWorkingTreeReviewChanges(pi, repoRoot, repositoryHasHead) {
    return getWorkingTreeSnapshotChanges(pi, repoRoot, repositoryHasHead ? "HEAD" : null);
}
async function listReviewableRepositoryPaths(pi, repoRoot) {
    const output = await runGitAllowFailure(pi, repoRoot, [
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
    ]);
    const seen = new Set();
    const paths = [];
    for (const path of output.split("\0")) {
        if (path.length === 0 || seen.has(path))
            continue;
        seen.add(path);
        paths.push(path);
    }
    return paths;
}
function hasWorkingTreeFile(repoRoot, path) {
    const entry = inspectWorkingTreePath(repoRoot, path);
    return entry.kind === "file" || entry.kind === "symlink";
}
const UNUSUAL_PATH = /\\|(?:^|\/)\.{0,2}(?:\/|$)/;
function createListingFileCheck(repoRoot) {
    const repoBase = resolve(repoRoot);
    const folders = new Map();
    const inspect = (path) => {
        try {
            return lstatSync(`${repoBase}/${path}`);
        }
        catch {
            return null;
        }
    };
    const isFolder = (path) => {
        let known = folders.get(path);
        if (known === undefined) {
            known = inspect(path)?.isDirectory() ?? false;
            folders.set(path, known);
        }
        return known;
    };
    return (path) => {
        if (UNUSUAL_PATH.test(path))
            return hasWorkingTreeFile(repoRoot, path);
        for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
            if (!isFolder(path.slice(0, end)))
                return false;
        }
        const stat = inspect(path);
        return stat != null && (stat.isFile() || stat.isSymbolicLink());
    };
}
function toSnapshotReviewFile(path, workingTreeFile) {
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
function getAllReviewFiles(repoRoot, branchChanges, repositoryPaths) {
    const branchFiles = branchChanges.map(toBranchReviewFile);
    const branchFilesByPath = new Map(branchFiles.map((file) => [file.path, file]));
    const seenPaths = new Set();
    const allFiles = [];
    const isOnDisk = createListingFileCheck(repoRoot);
    for (const path of repositoryPaths) {
        seenPaths.add(path);
        allFiles.push(branchFilesByPath.get(path) ?? toSnapshotReviewFile(path, isOnDisk(path)));
    }
    for (const file of branchFiles) {
        if (seenPaths.has(file.path))
            continue;
        allFiles.push(file);
    }
    allFiles.sort(compareReviewFiles);
    branchFiles.sort(compareReviewFiles);
    return { allFiles, branchFiles };
}
function compareReviewFiles(a, b) {
    return a.path.localeCompare(b.path);
}
function toBranchReviewFile(change) {
    const comparison = toComparison(change);
    const path = change.newPath ?? change.oldPath ?? comparison.displayPath;
    return toReviewFile(change, {
        id: buildBranchFileId(path, change.newPath != null, comparison),
        worktreeStatus: change.status,
        hasWorkingTreeFile: change.newPath != null,
    });
}
export async function getReviewWindowData(pi, cwd) {
    const repoRoot = await getRepoRoot(pi, cwd);
    const repositoryPathsPromise = listReviewableRepositoryPaths(pi, repoRoot);
    const workingTreeStatusPromise = getWorkingTreeStatusInfo(pi, repoRoot);
    const baseInfoPromise = (async () => {
        const repositoryHasHead = await hasHead(pi, repoRoot);
        const reviewBase = repositoryHasHead ? await findReviewBase(pi, repoRoot) : null;
        return { repositoryHasHead, reviewBase };
    })();
    const commitsPromise = baseInfoPromise.then(({ reviewBase }) => reviewBase ? listRangeCommits(pi, repoRoot, `${reviewBase.mergeBase}..HEAD`, 100) : []);
    const filesPromise = (async () => {
        const [{ repositoryHasHead, reviewBase }, workingTreeStatus, repositoryPaths] = await Promise.all([baseInfoPromise, workingTreeStatusPromise, repositoryPathsPromise]);
        const branchComparisonBase = reviewBase?.mergeBase ?? (repositoryHasHead ? "HEAD" : null);
        const branchChanges = repositoryHasHead
            ? await getBranchReviewChanges(pi, repoRoot, branchComparisonBase, workingTreeStatus)
            : await getWorkingTreeReviewChanges(pi, repoRoot, false);
        const reviewableBranchChanges = branchChanges.filter((change) => (change.newPath ?? change.oldPath ?? "").length > 0);
        const { allFiles, branchFiles } = getAllReviewFiles(repoRoot, reviewableBranchChanges, repositoryPaths);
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
    const { repositoryHasHead, reviewBase, workingTreeStatus, branchComparisonBase, files, branchFiles, } = filesResult;
    const workingTreeCommit = workingTreeStatus.hasReviewableChanges
        ? [createWorkingTreeCommitInfo()]
        : [];
    const fallbackCommits = repositoryHasHead &&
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
async function listRangeCommits(pi, repoRoot, range, limit) {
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
        };
    })
        .filter((commit) => commit.sha.length > 0);
}
export async function getCommitFiles(pi, repoRoot, sha) {
    if (isWorkingTreeCommitSha(sha)) {
        const repositoryHasHead = await hasHead(pi, repoRoot);
        const changes = (await getWorkingTreeReviewChanges(pi, repoRoot, repositoryHasHead)).filter((change) => (change.newPath ?? change.oldPath ?? "").length > 0);
        return changes
            .map((change) => {
            const comparison = toComparison(change);
            return toReviewFile(change, {
                id: buildCommitFileId(sha, comparison),
                worktreeStatus: change.status,
                hasWorkingTreeFile: change.newPath != null,
            });
        })
            .sort(compareReviewFiles);
    }
    const isMerge = (await pi.exec("git", ["rev-parse", "--verify", `${sha}^2`], { cwd: repoRoot })).code === 0;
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
    const changes = parseNameStatus(output).filter((change) => (change.newPath ?? change.oldPath ?? "").length > 0);
    return changes
        .map((change) => {
        const comparison = toComparison(change);
        return toReviewFile(change, {
            id: buildCommitFileId(sha, comparison),
            worktreeStatus: null,
            hasWorkingTreeFile: false,
        });
    })
        .sort(compareReviewFiles);
}
export async function loadReviewFileContents(pi, repoRoot, file, scope, commitSha = null, branchMergeBaseSha = null) {
    const emptyContents = {
        originalContent: "",
        modifiedContent: "",
        kind: file.kind,
        mimeType: file.mimeType,
        originalExists: false,
        modifiedExists: false,
        originalPreviewUrl: null,
        modifiedPreviewUrl: null,
    };
    let originalRevision = null;
    let originalPath = null;
    let modifiedRevision = file.hasWorkingTreeFile ? null : "HEAD";
    let modifiedPath = file.path;
    if (scope !== "all") {
        const comparison = file.gitDiff;
        if (comparison == null)
            return emptyContents;
        originalPath = comparison.oldPath;
        modifiedPath = comparison.newPath;
        if (scope === "commits") {
            if (!commitSha)
                return emptyContents;
            if (isWorkingTreeCommitSha(commitSha)) {
                originalRevision = (await hasHead(pi, repoRoot)) ? "HEAD" : null;
                modifiedRevision = null;
                if (!file.hasWorkingTreeFile)
                    modifiedPath = null;
            }
            else {
                originalRevision = `${commitSha}^`;
                modifiedRevision = commitSha;
            }
        }
        else {
            if (!branchMergeBaseSha)
                return emptyContents;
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
    const modifiedWorkingTreeExists = modifiedRevision == null && modifiedPath != null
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
    const modifiedExists = modifiedRevision == null || scope === "branch"
        ? modifiedWorkingTreeExists
        : modifiedPath != null &&
            (scope !== "all" || modifiedContent.length > 0 || modifiedPath.length > 0);
    return {
        ...emptyContents,
        originalContent: scope === "all" ? modifiedContent : originalContent,
        modifiedContent,
        originalExists: scope === "all" ? modifiedExists : originalRevision != null && originalPath != null,
        modifiedExists,
    };
}
export const __testing = {
    parseNameStatus,
    parseStatusPorcelainZ,
    shouldNormalizeBranchChanges,
};
