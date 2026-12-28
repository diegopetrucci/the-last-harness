// Generated from extensions/the-last-harness/tickets.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { expandHomePath } from "./common.js";
const TK_VALIDATION_TIMEOUT_MS = 5000;
const TICKETS_DIR_AUTO_MARKER = "TLH_TICKETS_DIR_AUTO";
function configuredTicketInstallPath(config) {
    const installPath = config?.installPath;
    if (typeof installPath !== "string" || !installPath.trim()) {
        return undefined;
    }
    return resolve(expandHomePath(installPath.trim()));
}
function uniqueTicketCandidates(candidates) {
    const seen = new Set();
    const unique = [];
    for (const candidate of candidates) {
        if (!candidate)
            continue;
        const key = candidate === "tk" ? candidate : resolve(candidate);
        if (seen.has(key))
            continue;
        seen.add(key);
        unique.push(candidate);
    }
    return unique;
}
function ticketCommandCandidates(settings, agentDir) {
    const agentRoot = resolve(expandHomePath(agentDir));
    return uniqueTicketCandidates([
        configuredTicketInstallPath(settings.tlh?.tickets),
        join(agentRoot, "bin", "tk"),
        "tk",
    ]);
}
function hasTkCommandName(candidate) {
    return candidate === "tk" || basename(candidate) === "tk";
}
function validateTlhTicketCommand(command) {
    const result = spawnSync(command, ["help"], {
        encoding: "utf8",
        timeout: TK_VALIDATION_TIMEOUT_MS,
    });
    if (result.error || result.status !== 0)
        return false;
    const output = `${result.stdout || ""}\n${result.stderr || ""}`;
    return /Usage:\s+tk\b/.test(output) && /ticket/i.test(output);
}
function ticketFileState(file) {
    try {
        const stats = statSync(file, { bigint: true, throwIfNoEntry: false });
        if (!stats)
            return undefined;
        const { dev, ino, mode, size, mtimeNs, ctimeNs } = stats;
        return [dev, ino, mode, size, mtimeNs, ctimeNs].join(":");
    }
    catch (error) {
        return String(error);
    }
}
function ticketCommandIdentity(command) {
    const path = process.env.PATH;
    if (path === undefined)
        return undefined;
    const files = command === "tk" ? path.split(delimiter).map((dir) => join(dir, command)) : [command];
    return [command, path, ...files.map(ticketFileState)].join("\0");
}
let lastValidTicketIdentity;
function validateTlhTicketCommandIfChanged(command) {
    const identity = ticketCommandIdentity(command);
    if (identity !== undefined && identity === lastValidTicketIdentity)
        return true;
    const valid = validateTlhTicketCommand(command);
    if (valid)
        lastValidTicketIdentity = identity;
    return valid;
}
function prependProcessPath(dir) {
    const currentPath = process.env.PATH || "";
    const entries = currentPath
        .split(delimiter)
        .filter(Boolean)
        .filter((entry) => entry !== dir);
    process.env.PATH = [dir, ...entries].join(delimiter);
}
function resolveGitWorktreeRoot(cwd) {
    const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
        cwd,
        env: { ...process.env, LC_ALL: "C" },
        encoding: "utf8",
        timeout: TK_VALIDATION_TIMEOUT_MS,
    });
    if (result.error)
        return undefined;
    if (result.status === 128 &&
        (result.stderr?.startsWith("fatal: not a git repository (or any ") ||
            result.stderr?.startsWith("fatal: this operation must be run in a work tree"))) {
        return null;
    }
    if (result.status !== 0)
        return undefined;
    const root = (result.stdout || "").trim();
    return root ? resolve(root) : undefined;
}
let lastAutoScope;
function stillInWorktree(cwd, root) {
    try {
        const ceilings = process.env.GIT_CEILING_DIRECTORIES?.split(delimiter);
        let dir = realpathSync(cwd);
        while (!existsSync(join(dir, ".git"))) {
            if (dir === root || dirname(dir) === dir)
                return false;
            if (existsSync(join(dir, "HEAD")) &&
                existsSync(join(dir, "objects")) &&
                existsSync(join(dir, "refs")))
                return false;
            dir = dirname(dir);
            if (ceilings?.includes(dir))
                return false;
        }
        return dir === root;
    }
    catch {
        return false;
    }
}
export function activateTlhTicketSessionScope(cwd) {
    const current = process.env.TICKETS_DIR?.trim();
    const marker = process.env[TICKETS_DIR_AUTO_MARKER]?.trim();
    if (current && current !== marker) {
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
export function findValidTlhTicketCommand(settings, agentDir, options = {}) {
    const validate = options.reuseValidation
        ? validateTlhTicketCommandIfChanged
        : validateTlhTicketCommand;
    for (const candidate of ticketCommandCandidates(settings, agentDir)) {
        if (!hasTkCommandName(candidate))
            continue;
        if (!validate(candidate))
            continue;
        if (options.prependPath && candidate !== "tk") {
            prependProcessPath(dirname(candidate));
        }
        return candidate;
    }
    return undefined;
}
export function activateTlhTicketRuntime(settings, agentDir, cwd) {
    if (cwd) {
        activateTlhTicketSessionScope(cwd);
    }
    return findValidTlhTicketCommand(settings, agentDir, {
        prependPath: true,
        reuseValidation: true,
    });
}
