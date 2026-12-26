// Generated from extensions/annotate-git-diff/watch.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { watch } from "node:fs";
import { basename } from "node:path";
const DEFAULT_DEBOUNCE_MS = 2000;
const ignoredPathSegments = new Set([
    ".cache",
    ".git",
    ".hg",
    ".next",
    ".nuxt",
    ".svn",
    ".turbo",
    "build",
    "coverage",
    "dist",
    "node_modules",
    "out",
    "target",
    "tmp",
]);
const ignoredFileNames = new Set([".DS_Store"]);
function normalizeWatchPath(path) {
    return path.replace(/\\/g, "/").replace(/^\/+/, "");
}
function isIgnoredWatchPath(path) {
    if (path == null)
        return false;
    const normalized = normalizeWatchPath(path.toString());
    if (normalized.length === 0)
        return false;
    const segments = normalized.split("/").filter((segment) => segment.length > 0);
    if (segments.some((segment) => ignoredPathSegments.has(segment)))
        return true;
    const fileName = segments.at(-1) ?? normalized;
    if (ignoredFileNames.has(fileName))
        return true;
    if (fileName.endsWith("~") || fileName.endsWith(".swp") || fileName.endsWith(".tmp"))
        return true;
    return false;
}
function hasIgnoredSegment(path) {
    return path.split("/").some((segment) => ignoredPathSegments.has(segment));
}
export function createRepoChangeWatcher(repoRoot, onChange, options = {}) {
    const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    let disposed = false;
    let timer = null;
    let watcher = null;
    const clearPending = () => {
        if (timer == null)
            return;
        clearTimeout(timer);
        timer = null;
    };
    const scheduleChange = (path) => {
        if (disposed || isIgnoredWatchPath(path))
            return;
        clearPending();
        timer = setTimeout(() => {
            timer = null;
            if (!disposed)
                onChange();
        }, debounceMs);
    };
    try {
        const repoName = basename(repoRoot);
        const ignore = (path) => path !== repoName && hasIgnoredSegment(path);
        watcher = watch(repoRoot, { recursive: true, ignore }, (_eventType, fileName) => {
            scheduleChange(fileName);
        });
        watcher.on("error", (error) => {
            if (!disposed)
                options.onError?.(error);
        });
    }
    catch (error) {
        options.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
    return {
        dispose() {
            disposed = true;
            clearPending();
            try {
                watcher?.close();
            }
            catch {
            }
            watcher = null;
        },
    };
}
