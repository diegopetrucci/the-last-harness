import { isAbsolute, relative, resolve, sep } from "node:path";

export function formatHomePath(path: string): string {
  const home = process.env.HOME || process.env.USERPROFILE;
  if (home && (path === home || path.startsWith(home + sep))) {
    return `~${path.slice(home.length)}`;
  }
  return path;
}

export function formatPathFromCwd(cwd: string, filePath: string): string {
  const absolutePath = resolve(filePath);
  const rel = relative(cwd, absolutePath);
  if (rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) {
    return rel;
  }
  return formatHomePath(absolutePath);
}
