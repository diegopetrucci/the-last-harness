import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";

import { expandHomePath } from "./common.js";
import type { TlhSettings, TlhTicketsConfig } from "./types.js";

const TK_VALIDATION_TIMEOUT_MS = 5000;

const TICKETS_DIR_AUTO_MARKER = "TLH_TICKETS_DIR_AUTO";

function configuredTicketInstallPath(config: TlhTicketsConfig | undefined): string | undefined {
  const installPath = config?.installPath;
  if (typeof installPath !== "string" || !installPath.trim()) {
    return undefined;
  }
  return resolve(expandHomePath(installPath.trim()));
}

function uniqueTicketCandidates(candidates: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = candidate === "tk" ? candidate : resolve(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

function ticketCommandCandidates(settings: TlhSettings, agentDir: string): string[] {
  const agentRoot = resolve(expandHomePath(agentDir));
  return uniqueTicketCandidates([
    configuredTicketInstallPath(settings.tlh?.tickets),
    join(agentRoot, "bin", "tk"),
    "tk",
  ]);
}

function hasTkCommandName(candidate: string): boolean {
  return candidate === "tk" || basename(candidate) === "tk";
}

function validateTlhTicketCommand(command: string): boolean {
  const result = spawnSync(command, ["help"], {
    encoding: "utf8",
    timeout: TK_VALIDATION_TIMEOUT_MS,
  });
  if (result.error || result.status !== 0) return false;
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  return /Usage:\s+tk\b/.test(output) && /ticket/i.test(output);
}

function ticketFileState(file: string): string | undefined {
  try {
    const stats = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stats) return undefined;
    const { dev, ino, mode, size, mtimeNs, ctimeNs } = stats;
    return [dev, ino, mode, size, mtimeNs, ctimeNs].join(":");
  } catch (error) {
    return String(error);
  }
}

// Changes whenever a new or modified file could answer to `command`. A bare `tk` covers every PATH
// entry because exec skips files it cannot start. PATH also selects the script's interpreter.
function ticketCommandIdentity(command: string): string | undefined {
  const path = process.env.PATH;
  if (path === undefined) return undefined;
  const files =
    command === "tk" ? path.split(delimiter).map((dir) => join(dir, command)) : [command];
  return [command, path, ...files.map(ticketFileState)].join("\0");
}

let lastValidTicketIdentity: string | undefined;

function validateTlhTicketCommandIfChanged(command: string): boolean {
  // Taken before the run, so a tk replaced while it runs is checked again next time.
  const identity = ticketCommandIdentity(command);
  if (identity !== undefined && identity === lastValidTicketIdentity) return true;
  const valid = validateTlhTicketCommand(command);
  if (valid) lastValidTicketIdentity = identity;
  return valid;
}

function prependProcessPath(dir: string): void {
  const currentPath = process.env.PATH || "";
  const entries = currentPath
    .split(delimiter)
    .filter(Boolean)
    .filter((entry) => entry !== dir);
  process.env.PATH = [dir, ...entries].join(delimiter);
}

// null means Git confirmed there is no worktree. An inconclusive probe returns undefined.
function resolveGitWorktreeRoot(cwd: string): string | null | undefined {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    env: { ...process.env, LC_ALL: "C" },
    encoding: "utf8",
    timeout: TK_VALIDATION_TIMEOUT_MS,
  });
  if (result.error) return undefined;
  if (
    result.status === 128 &&
    (result.stderr?.startsWith("fatal: not a git repository (or any ") ||
      result.stderr?.startsWith("fatal: this operation must be run in a work tree"))
  ) {
    return null;
  }
  if (result.status !== 0) return undefined;
  const root = (result.stdout || "").trim();
  return root ? resolve(root) : undefined;
}

// Only reuse a successful Git probe while the closest worktree is unchanged.
let lastAutoScope: { cwd: string; root: string; needsProbe?: boolean } | undefined;
function stillInWorktree(cwd: string, root: string): boolean {
  try {
    const ceilings = process.env.GIT_CEILING_DIRECTORIES?.split(delimiter);
    let dir = realpathSync(cwd);
    while (!existsSync(join(dir, ".git"))) {
      if (dir === root || dirname(dir) === dir) return false;
      // A bare repository has no .git entry. Don't cross it when Git is unavailable.
      if (
        existsSync(join(dir, "HEAD")) &&
        existsSync(join(dir, "objects")) &&
        existsSync(join(dir, "refs"))
      )
        return false;
      dir = dirname(dir);
      if (ceilings?.includes(dir)) return false;
    }
    return dir === root;
  } catch {
    return false;
  }
}

export function activateTlhTicketSessionScope(cwd: string): string {
  const current = process.env.TICKETS_DIR?.trim();
  const marker = process.env[TICKETS_DIR_AUTO_MARKER]?.trim();
  if (current && current !== marker) {
    // Explicit user value: preserve it and drop any stale provenance marker.
    delete process.env[TICKETS_DIR_AUTO_MARKER];
    return current;
  }
  const resolvedCwd = resolve(cwd);
  const previous = lastAutoScope;
  const sameStore = previous && current === join(previous.root, ".tickets");
  const sameCwd = sameStore && previous.cwd === resolvedCwd;
  if (sameCwd && !previous.needsProbe && stillInWorktree(resolvedCwd, previous.root)) {
    return current;
  }

  // Let Git decide repository boundaries on every move. A filesystem fallback is
  // provisional so the next successful probe can correct it even at the same cwd.
  const root = resolveGitWorktreeRoot(resolvedCwd);
  if (root === undefined && sameStore && (sameCwd || stillInWorktree(resolvedCwd, previous.root))) {
    lastAutoScope = { cwd: resolvedCwd, root: previous.root, needsProbe: true };
    return current;
  }
  lastAutoScope = root ? { cwd: resolvedCwd, root } : undefined;
  const scopedDir = join(root ?? resolvedCwd, ".tickets");
  process.env.TICKETS_DIR = scopedDir;
  process.env[TICKETS_DIR_AUTO_MARKER] = scopedDir;
  return scopedDir;
}

export function findValidTlhTicketCommand(
  settings: TlhSettings,
  agentDir: string,
  options: { prependPath?: boolean; reuseValidation?: boolean } = {},
): string | undefined {
  const validate = options.reuseValidation
    ? validateTlhTicketCommandIfChanged
    : validateTlhTicketCommand;
  for (const candidate of ticketCommandCandidates(settings, agentDir)) {
    if (!hasTkCommandName(candidate)) continue;
    if (!validate(candidate)) continue;
    if (options.prependPath && candidate !== "tk") {
      prependProcessPath(dirname(candidate));
    }
    return candidate;
  }
  return undefined;
}

export function activateTlhTicketRuntime(
  settings: TlhSettings,
  agentDir: string,
  cwd?: string,
): string | undefined {
  if (cwd) {
    activateTlhTicketSessionScope(cwd);
  }
  return findValidTlhTicketCommand(settings, agentDir, {
    prependPath: true,
    reuseValidation: true,
  });
}
