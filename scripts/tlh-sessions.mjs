#!/usr/bin/env node
// Generated from scripts/tlh-sessions.mts by scripts/runtime-typescript.mjs; edit the source, not this file.
/**
 * tlh-sessions — read-only session analysis CLI.
 *
 * Emits JSON to stdout so callers can pipe to jq.
 * Never writes to or mutates session files.
 * Never reads run-history.jsonl.
 *
 * This script is for out-of-process CLI use only.  Do NOT import it from
 * the extension startup path.
 */
import { createHash, randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { aggregateCoverage, analyzeSubagentSessions, extractSubagentCorrelationsWithStatus, mapWithConcurrency, recordCorrelationEvidenceFailures, scanSessionFile, SESSION_FILE_CONCURRENCY, } from "./lib/session-analysis.mjs";
import { resolveTlhAgentDir } from "./lib/tlh-install-utils.mjs";
import { SUBAGENT_ARTIFACTS_DIR, isSessionFileName } from "../extensions/shared/session-files.js";
import { computeMedian } from "../extensions/the-last-harness/tool-pairing.js";
// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const SCHEMA_VERSION = "1";
/**
 * Required timing-quality label.  Every output object carries this field to
 * make clear that `observedLatencyMs` is wall-clock, not execution time.
 */
const TIMING_QUALITY_NOTE = "observedLatencyMs is wall-clock between recorded events; includes queueing, subprocess startup, streaming, supervisor pauses, and in-tool retries. It is not execution time.";
// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------
function usage() {
    return `Usage: tlh sessions [options]

Read-only session analysis. Emits JSON to stdout.

Options:
  --mode <mode>        Output mode: per-session (default), per-tool, or subagents
  --agent-dir <dir>    Isolated tlh agent dir (default: PI_CODING_AGENT_DIR or ~/.the-last-harness/agent)
  --include-paths      Include raw file paths and cwd-derived project labels in output
  -h, --help           Show this help

Output modes:
  per-session    One record per session file with tool pair statistics and coverage.
  per-tool       Aggregated statistics per tool name across all scanned sessions.
  subagents      Foreground/async subagent runs, coverage, lineage, and wakeups.

Notes:
  - Never reads run-history.jsonl.
  - Default output contains no raw paths, cwd values, or project labels.
  - observedLatencyMs is wall-clock, not execution time; see timingQualityNote in output.
`;
}
function parseArgs(argv) {
    const args = {
        mode: "per-session",
        agentDir: undefined,
        includePaths: false,
        help: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "-h" || arg === "--help") {
            args.help = true;
            continue;
        }
        if (arg === "--include-paths") {
            args.includePaths = true;
            continue;
        }
        if (arg === "--mode") {
            const next = argv[i + 1];
            if (!next || next.startsWith("-")) {
                throw new Error("--mode requires a value: per-session, per-tool, or subagents");
            }
            if (next !== "per-session" && next !== "per-tool" && next !== "subagents") {
                throw new Error(`Unknown mode: ${next}. Expected per-session, per-tool, or subagents`);
            }
            args.mode = next;
            i++;
            continue;
        }
        if (arg === "--agent-dir") {
            const next = argv[i + 1];
            if (!next || next.startsWith("-")) {
                throw new Error("--agent-dir requires a value");
            }
            args.agentDir = next;
            i++;
            continue;
        }
        if (arg !== undefined && arg.startsWith("-")) {
            throw new Error(`Unknown option: ${arg}`);
        }
        if (arg !== undefined) {
            throw new Error(`Unexpected argument: ${arg}`);
        }
    }
    return args;
}
/**
 * Recursively enumerate all .jsonl files under `dir`, excluding
 * run-history.jsonl and subagent-artifacts at every level.  Returns absolute paths and a count of
 * directories that could not be read.
 */
function findSessionFiles(dir) {
    const files = [];
    let unreadableDirectories = 0;
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true, encoding: "utf8" });
    }
    catch {
        // Directory missing or unreadable — return empty with a count.
        return { files, unreadableDirectories: 1 };
    }
    for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === SUBAGENT_ARTIFACTS_DIR)
                continue;
            const sub = findSessionFiles(fullPath);
            files.push(...sub.files);
            unreadableDirectories += sub.unreadableDirectories;
        }
        else if (entry.isFile() && isSessionFileName(entry.name)) {
            files.push(fullPath);
        }
    }
    return { files, unreadableDirectories };
}
// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------
function computePercentile(values, p) {
    if (values.length === 0)
        return null;
    const sorted = [...values].sort((a, b) => a - b);
    const index = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
    return sorted[Math.min(index, sorted.length - 1)];
}
function computeLatencyStats(latencies) {
    if (latencies.length === 0) {
        return { median: null, min: null, max: null, p95: null };
    }
    // Iterate instead of spreading so large corpora stay under the argument limit.
    let min = latencies[0];
    let max = latencies[0];
    for (let i = 1; i < latencies.length; i++) {
        const v = latencies[i];
        if (v < min)
            min = v;
        if (v > max)
            max = v;
    }
    return {
        median: computeMedian(latencies),
        min,
        max,
        p95: computePercentile(latencies, 95),
    };
}
// ---------------------------------------------------------------------------
// Per-session rollup
// ---------------------------------------------------------------------------
/**
 * Derive a project label (the cwd-slug component) from a session file path
 * and the sessions directory.  Returns null when the path is not under the
 * expected prefix.
 */
function projectLabelFromPath(filePath, sessionsDir) {
    const prefix = sessionsDir.endsWith("/") ? sessionsDir : sessionsDir + "/";
    if (!filePath.startsWith(prefix))
        return null;
    const rel = filePath.slice(prefix.length);
    const firstSegment = rel.split("/")[0];
    return firstSegment ?? null;
}
async function buildSessionRecord(scanResult, coverage, sessionsDir, includePaths, publicCorrelationId) {
    // Use observedToolCallCount so truncated sessions are not under-reported.
    const latencies = scanResult.toolPairs.map((p) => p.observedLatencyMs);
    const record = {
        sessionId: scanResult.sessionHeader?.id ?? null,
        startedAt: scanResult.sessionHeader?.timestamp ?? null,
        toolCallCount: scanResult.observedToolCallCount,
        projectionGapCount: scanResult.projectionGapCount,
        errorCount: scanResult.toolPairs.filter((p) => p.isError).length,
        observedLatencyMs: computeLatencyStats(latencies),
        malformedLines: scanResult.malformedLines,
        unmatchedToolCalls: scanResult.unmatchedToolCallCount,
        unmatchedToolResults: scanResult.unmatchedToolResultCount,
        fileSizeChangedDuringScan: scanResult.fileSizeChangedDuringScan,
    };
    const extraction = await extractSubagentCorrelationsWithStatus(scanResult, includePaths ? sessionsDir : undefined);
    recordCorrelationEvidenceFailures(coverage, extraction.failureReasons);
    const correlations = extraction.correlations;
    if (includePaths) {
        record.filePath = scanResult.filePath;
        // Project label from the cwd-slug directory component, falling back to
        // the basename of cwd when the file is not under the sessions directory.
        const { basename } = await import("node:path");
        const slugLabel = projectLabelFromPath(scanResult.filePath, sessionsDir);
        if (slugLabel) {
            record.projectLabel = slugLabel;
        }
        else if (scanResult.sessionHeader?.cwd) {
            record.projectLabel = basename(scanResult.sessionHeader.cwd);
        }
        record.subagentCorrelationCount = correlations.length;
        record.subagentCorrelations = correlations.map((c) => ({
            // Aliases apply only to correlation fields; the established raw top-level
            // sessionId compatibility field remains unchanged in per-session records.
            parentSessionId: publicCorrelationId(c.parentSessionId),
            toolCallId: publicCorrelationId(c.toolCallId),
            runId: publicCorrelationId(c.runId),
            ...(c.agent !== undefined ? { agent: c.agent } : {}),
            parentSessionFile: c.parentSessionFile,
            childSessionFile: c.childSessionFile,
            childResolved: c.childResolved,
            ...(c.childSessionId !== undefined
                ? { childSessionId: publicCorrelationId(c.childSessionId) }
                : {}),
            ...(c.childStartedAt !== undefined ? { childStartedAt: c.childStartedAt } : {}),
        }));
    }
    else {
        // Always include a count of subagent correlations so callers know
        // whether child sessions exist, even without path details.
        record.subagentCorrelationCount = correlations.length;
    }
    return record;
}
function createPublicCorrelationId() {
    // A fresh report salt prevents the same opaque transcript identity from
    // being correlated across separate CLI invocations while preserving joins
    // between parent, child, run, and tool-call records in one report.
    const salt = randomBytes(32);
    return (value) => `id-${createHash("sha256").update(salt).update("\0").update(value).digest("hex").slice(0, 16)}`;
}
function computeProfileId(agentDir) {
    return createHash("sha256").update(agentDir).digest("hex").slice(0, 12);
}
function buildProvenance(agentDir, sessionsDir, includePaths, profileSource) {
    const provenance = {
        toolName: "tlh-sessions",
        profileSource,
        profileId: computeProfileId(agentDir),
    };
    if (includePaths) {
        provenance.agentDir = agentDir;
        provenance.sessionsDir = sessionsDir;
    }
    return provenance;
}
async function buildPerSessionOutput(scanResults, coverage, sessionsDir, agentDir, includePaths, profileSource, publicCorrelationId) {
    const sessions = await mapWithConcurrency(scanResults, SESSION_FILE_CONCURRENCY, (r) => buildSessionRecord(r, coverage, sessionsDir, includePaths, publicCorrelationId));
    return {
        schemaVersion: SCHEMA_VERSION,
        mode: "per-session",
        generatedAt: new Date().toISOString(),
        timingQualityNote: TIMING_QUALITY_NOTE,
        provenance: buildProvenance(agentDir, sessionsDir, includePaths, profileSource),
        coverage,
        sessions,
    };
}
// ---------------------------------------------------------------------------
// Per-tool rollup
// ---------------------------------------------------------------------------
function buildPerToolOutput(scanResults, coverage, sessionsDir, agentDir, includePaths, profileSource) {
    const byTool = new Map();
    for (const result of scanResults) {
        for (const pair of result.toolPairs) {
            const existing = byTool.get(pair.toolName);
            if (existing) {
                existing.latencies.push(pair.observedLatencyMs);
                if (pair.isError)
                    existing.errorCount++;
            }
            else {
                byTool.set(pair.toolName, {
                    latencies: [pair.observedLatencyMs],
                    errorCount: pair.isError ? 1 : 0,
                });
            }
        }
    }
    const tools = [...byTool.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([toolName, stats]) => ({
        toolName,
        callCount: stats.latencies.length,
        errorCount: stats.errorCount,
        observedLatencyMs: computeLatencyStats(stats.latencies),
    }));
    return {
        schemaVersion: SCHEMA_VERSION,
        mode: "per-tool",
        generatedAt: new Date().toISOString(),
        timingQualityNote: TIMING_QUALITY_NOTE,
        provenance: buildProvenance(agentDir, sessionsDir, includePaths, profileSource),
        coverage,
        tools,
    };
}
function buildSubagentOutput(scanResults, coverage, sessionsDir, agentDir, includePaths, profileSource, publicCorrelationId) {
    const analysis = analyzeSubagentSessions(scanResults, coverage, {
        publicRunId: publicCorrelationId,
    });
    return {
        ...analysis,
        generatedAt: new Date().toISOString(),
        timingQualityNote: TIMING_QUALITY_NOTE,
        provenance: buildProvenance(agentDir, sessionsDir, includePaths, profileSource),
    };
}
// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        process.stdout.write(usage());
        return;
    }
    let profileSource;
    if (args.agentDir) {
        profileSource = "flag";
    }
    else if (process.env["PI_CODING_AGENT_DIR"]) {
        profileSource = "PI_CODING_AGENT_DIR";
    }
    else if (process.env["TLH_AGENT_DIR"]) {
        profileSource = "TLH_AGENT_DIR";
    }
    else {
        profileSource = "default";
    }
    const agentDir = resolve(resolveTlhAgentDir(args.agentDir));
    const sessionsDir = join(agentDir, "sessions");
    const discovery = findSessionFiles(sessionsDir);
    const sessionFiles = discovery.files;
    const extraCoverage = {
        filesDiscovered: sessionFiles.length,
        failedScans: 0,
        unreadableDirectories: discovery.unreadableDirectories,
    };
    const scanOutcomes = await mapWithConcurrency(sessionFiles, SESSION_FILE_CONCURRENCY, async (filePath) => {
        try {
            return await scanSessionFile(filePath);
        }
        catch {
            return null;
        }
    });
    const scanResults = [];
    for (const outcome of scanOutcomes) {
        if (outcome === null)
            extraCoverage.failedScans = (extraCoverage.failedScans ?? 0) + 1;
        else
            scanResults.push(outcome);
    }
    const coverage = aggregateCoverage(scanResults, extraCoverage);
    const publicCorrelationId = createPublicCorrelationId();
    let output;
    if (args.mode === "per-tool") {
        output = buildPerToolOutput(scanResults, coverage, sessionsDir, agentDir, args.includePaths, profileSource);
    }
    else if (args.mode === "subagents") {
        output = buildSubagentOutput(scanResults, coverage, sessionsDir, agentDir, args.includePaths, profileSource, publicCorrelationId);
    }
    else {
        output = await buildPerSessionOutput(scanResults, coverage, sessionsDir, agentDir, args.includePaths, profileSource, publicCorrelationId);
    }
    process.stdout.write(JSON.stringify(output, null, 2) + "\n");
}
main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`tlh sessions: ${message}`);
    process.exit(1);
});
