// Generated from extensions/shared/display-path.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { isAbsolute, relative, resolve, sep } from "node:path";
export function formatHomePath(path) {
    const home = process.env.HOME || process.env.USERPROFILE;
    if (home && (path === home || path.startsWith(home + sep))) {
        return `~${path.slice(home.length)}`;
    }
    return path;
}
export function formatPathFromCwd(cwd, filePath) {
    const absolutePath = resolve(filePath);
    const rel = relative(cwd, absolutePath);
    if (rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) {
        return rel;
    }
    return formatHomePath(absolutePath);
}
