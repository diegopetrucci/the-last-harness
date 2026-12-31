// Generated from extensions/the-last-harness/session-limit-report-scan.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { SUBAGENT_ARTIFACTS_DIR, isSessionFileName } from "../shared/session-files.js";
import { createReadStream, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
const DEFAULT_WINDOW_DURATION_MS = 5 * 60 * 60 * 1000;
export function resolveSessionLimitWindow(snapshot, nowMs = Date.now()) {
    const sessionWindow = snapshot?.windows?.session;
    if (sessionWindow) {
        const resetsAtMs = sessionWindow.resetsAt ? Date.parse(sessionWindow.resetsAt) : NaN;
        if (Number.isFinite(resetsAtMs) && resetsAtMs > nowMs) {
            const { durationMs } = sessionWindow;
            const reportedStart = durationMs !== undefined && durationMs > 0
                ? new Date(resetsAtMs - durationMs).getTime()
                : NaN;
            const startMs = Number.isFinite(reportedStart)
                ? reportedStart
                : resetsAtMs - DEFAULT_WINDOW_DURATION_MS;
            if (startMs <= nowMs) {
                return { startMs, endMs: resetsAtMs, source: "snapshot" };
            }
        }
    }
    return {
        startMs: nowMs - DEFAULT_WINDOW_DURATION_MS,
        endMs: nowMs,
        source: "fallback",
    };
}
export function discoverSessionFiles(sessionsRoot, windowStartMs) {
    const files = [];
    const caveats = [];
    let projectDirs;
    try {
        projectDirs = readdirSync(sessionsRoot, { withFileTypes: true, encoding: "utf8" })
            .filter((entry) => entry.isDirectory() && entry.name !== SUBAGENT_ARTIFACTS_DIR)
            .map((entry) => join(sessionsRoot, entry.name));
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        caveats.push(`Could not read sessions root: ${message}`);
        return { files, caveats };
    }
    for (const projectDir of projectDirs) {
        collectSessionFilesRecursive(projectDir, windowStartMs, files, caveats, true);
    }
    return { files, caveats };
}
function collectSessionFilesRecursive(dir, windowStartMs, files, caveats, projectRoot = false) {
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true, encoding: "utf8" });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        caveats.push(`Could not read ${projectRoot ? "project " : ""}directory: ${message}`);
        return;
    }
    for (const entry of entries) {
        const entryPath = join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === SUBAGENT_ARTIFACTS_DIR) {
                continue;
            }
            collectSessionFilesRecursive(entryPath, windowStartMs, files, caveats);
            continue;
        }
        if (entry.isFile() && isSessionFileName(entry.name)) {
            collectIfFresh(entryPath, windowStartMs, files, caveats);
        }
    }
}
function collectIfFresh(filePath, windowStartMs, files, caveats) {
    try {
        const st = statSync(filePath);
        if (st.mtimeMs >= windowStartMs) {
            files.push(filePath);
        }
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        caveats.push(`Could not stat file ${filePath}: ${message}`);
    }
}
export async function parseSessionJsonl(filePath, project = (entry) => entry) {
    const entries = [];
    let malformedLineCount = 0;
    function parseLine(line) {
        const trimmed = line.trim();
        if (!trimmed)
            return;
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        }
        catch {
            malformedLineCount += 1;
            return;
        }
        if (parsed === null ||
            typeof parsed !== "object" ||
            Array.isArray(parsed) ||
            typeof parsed.type !== "string") {
            malformedLineCount += 1;
            return;
        }
        const entry = project(parsed);
        if (entry)
            entries.push(entry);
    }
    let pending = "";
    try {
        for await (const chunk of createReadStream(filePath, { encoding: "utf8" })) {
            const lines = chunk.split("\n");
            lines[0] = pending + lines[0];
            pending = lines.pop() ?? "";
            for (const line of lines)
                parseLine(line);
        }
        parseLine(pending);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Could not read session file ${filePath}: ${message}`, { cause: error });
    }
    return { entries, malformedLineCount };
}
