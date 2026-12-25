/**
 * Subagent Tool
 *
 * Full-featured subagent with sync and async modes.
 * - Async (default in TUI and RPC sessions): Background execution, emits events when done
 * - Sync (async:false, or default in one-shot print/json runs): Streams output, renders markdown, tracks usage
 *
 * Modes: single (agent + task), parallel (tasks[]), and management/control actions
 * Toggle: async parameter (default: true in TUI/RPC, false in print/json)
 *
 * Config file: <getAgentDir()>/extensions/subagent/config.json (isolated TLH profile)
 */

import { spawn, type SpawnOptions } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
  CONFIG_DIR_NAME,
  defineTool,
  getAgentDir,
  keyText,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  Text,
  isKeyRelease,
  matchesKey,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import { discoverAgents } from "../agents/agents.ts";
import { getTlhProjectAgentAccess } from "../../../the-last-harness/project-agent-access.mjs";
import {
  cleanupAllArtifactDirs,
  cleanupOldArtifacts,
  getArtifactsDir,
  resolveArtifactConfig,
} from "../shared/artifacts.ts";
import { resolveCurrentSessionId } from "../shared/session-identity.ts";
import { handlePauseAllShortcut } from "./pause-all-shortcut.ts";
import { handleSubagentLiveDetailShortcut } from "./live-detail-shortcut.ts";
import {
  externalSubagentCoexistenceWarning,
  findConfiguredExternalSubagentPackages,
} from "./external-package-guard.ts";
import {
  CLEANUP_MARKER_FRESH_WINDOW_MS,
  CLEANUP_MARKER_LEASE_OFFSET_MS,
  RUNTIME_CLEANUP_MARKER_NAME,
} from "./runtime-cleanup-constants.ts";
import {
  resolveRunnerModulePath,
  resolveRunnerNodeCommand,
} from "../runs/background/async-execution.ts";
import {
  createSubagentLiveDetailController,
  SUBAGENT_LIVE_DETAIL_SHORTCUT,
  SUBAGENT_PAUSE_ALL_SHORTCUT,
} from "../shared/subagent-shortcuts.ts";
import {
  clearLegacyResultAnimationTimer,
  holdOffscreenSpinners,
  renderWidget,
  renderSubagentResult,
} from "../tui/render.ts";
import { SubagentParams } from "./schemas.ts";
import {
  createSubagentExecutor,
  normalizeProjectAgentAccess,
  type SubagentParamsLike,
} from "./subagent-executor.ts";
import { createAsyncJobTracker } from "../runs/background/async-job-tracker.ts";
import { createResultWatcher } from "../runs/background/result-watcher.ts";
import { disposeAwaitedRuns } from "../runs/background/awaited-run-registry.ts";
import { registerSlashCommands } from "../slash/slash-commands.ts";
import { createNativeSupervisorChannel } from "../supervisor/native-supervisor-channel.ts";
import registerSubagentNotify, {
  boundedReference,
  MAX_DISPLAY_SUMMARY_CHARS,
  type SubagentNotifyDetails,
} from "../runs/background/notify.ts";
import { SUBAGENT_CHILD_ENV, SUBAGENT_PARENT_SESSION_ENV } from "../runs/shared/pi-args.ts";
import { formatDuration, shortenPath } from "../shared/formatters.ts";
import { loadConfig } from "./config.ts";
import { warnRetiredExecutionPolicy } from "../agents/execution-ceiling.ts";
import { captureSubagentTelemetryProvenance } from "./telemetry-provenance.ts";
import { COMPACT_SUBAGENT_TOOL_DESCRIPTION } from "./tool-description.ts";
import {
  type Details,
  type SubagentState,
  type SubagentToolResult,
  ASYNC_DIR,
  FINISHED_RUNS_PATH,
  RESULTS_DIR,
  SLASH_TEXT_RESULT_TYPE,
  TEMP_ROOT_DIR,
  SUBAGENT_ASYNC_COMPLETE_EVENT,
  SUBAGENT_ASYNC_RESTORED_EVENT,
  SUBAGENT_ASYNC_STARTED_EVENT,
  SUBAGENT_CONTROL_EVENT,
  WIDGET_KEY,
} from "../shared/types.ts";
import {
  formatSubagentControlNotice,
  handleSubagentControlNotice,
  SUBAGENT_CONTROL_MESSAGE_TYPE,
  type SubagentControlMessageDetails,
} from "./control-notices.ts";
import { registerCacheWarmingDecision } from "./cache-warming-decision.ts";
import { announceBundledSubagentRestoreProvider } from "../../../shared/subagent-restore-contract.ts";

export { loadConfig } from "./config.ts";

type PiToolWithInternalFailure = "subagent";

/**
 * Legacy bridge: through Pi 0.87.1, AgentToolResult had no `isError` field;
 * TLH stripped the internal flag and restored it via the tool_result patch hook.
 * Pi 0.99.x adds an optional `isError` consumed natively by agent-core.
 * The bridge is retained for minimal-change compatibility; no behaviour change
 * is needed because a required boolean is assignable to an optional one.
 */
export function createSubagentToolResultBridge() {
  const failedResults = new Map<
    string,
    { toolName: PiToolWithInternalFailure; details: unknown }
  >();

  return {
    normalize<T>(
      toolCallId: string,
      toolName: PiToolWithInternalFailure,
      result: SubagentToolResult<T>,
    ): AgentToolResult<T> {
      const { isError, ...normalized } = result;
      if (isError === true)
        failedResults.set(toolCallId, { toolName, details: normalized.details });
      else failedResults.delete(toolCallId);
      return normalized;
    },
    errorPatch(
      toolCallId: string,
      toolName: string,
      details: unknown,
    ): { isError: true } | undefined {
      const failed = failedResults.get(toolCallId);
      if (!failed || failed.toolName !== toolName) return undefined;
      failedResults.delete(toolCallId);
      return failed.details === details ? { isError: true } : undefined;
    },
    clear(): void {
      failedResults.clear();
    },
  };
}

/**
 * Derive subagent session base directory from parent session file.
 * If parent session is ~/.pi/agent/sessions/abc123.jsonl,
 * returns ~/.pi/agent/sessions/abc123/ as the base.
 * Callers add runId to create the actual session root: abc123/{runId}/
 * Falls back to a unique temp directory if no parent session.
 */
function getSubagentSessionRoot(parentSessionFile: string | null): string {
  if (parentSessionFile) {
    const baseName = path.basename(parentSessionFile, ".jsonl");
    const sessionsDir = path.dirname(parentSessionFile);
    return path.join(sessionsDir, baseName);
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-session-"));
}

function expandTilde(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/**
 * Create a directory and verify it is actually accessible.
 * On Windows with Azure AD/Entra ID, directories created shortly after
 * wake-from-sleep can end up with broken NTFS ACLs (null DACL) when the
 * cloud SID cannot be resolved without network connectivity. This leaves
 * the directory completely inaccessible to the creating user.
 */
function ensureAccessibleDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
  try {
    fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
    } catch {
      // Best effort: retry mkdir/access even if cleanup fails.
    }
    fs.mkdirSync(dirPath, { recursive: true });
    fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
  }
}

// ---------------------------------------------------------------------------
// Detached runtime-cleanup scheduler
// ---------------------------------------------------------------------------

/** Minimal spawn signature used by the detached cleanup runner. */
export type SpawnRunnerFn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => { on(event: string, handler: (err: Error) => void): void; unref(): void };

export interface DetachedRuntimeCleanupDeps {
  now?: () => number;
  spawnFn?: SpawnRunnerFn;
  markerPath?: string;
}

/**
 * Schedule a best-effort, rate-limited detached cleanup of stale runtime dirs.
 *
 * If a fresh marker exists the call is a no-op. Otherwise the marker is
 * backdated as a short lease, then the runtime-cleanup-runner is spawned
 * detached and unref()-ed. Any spawn failure is silently swallowed so that
 * registration never throws.
 */
export function scheduleDetachedRuntimeCleanup(deps: DetachedRuntimeCleanupDeps = {}): void {
  const nowMs = deps.now?.() ?? Date.now();
  const markerPath = deps.markerPath ?? path.join(TEMP_ROOT_DIR, RUNTIME_CLEANUP_MARKER_NAME);

  // Check whether an existing marker is fresh (0 <= age < 24h).
  try {
    const stat = fs.statSync(markerPath);
    const age = nowMs - stat.mtimeMs;
    if (age >= 0 && age < CLEANUP_MARKER_FRESH_WINDOW_MS) return;
  } catch {
    // Missing marker → treat as stale.
  }

  // Write/touch marker backdated to act as a short lease.
  const leaseDate = new Date(nowMs - CLEANUP_MARKER_LEASE_OFFSET_MS);
  try {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    try {
      fs.utimesSync(markerPath, leaseDate, leaseDate);
    } catch {
      fs.writeFileSync(markerPath, "");
      fs.utimesSync(markerPath, leaseDate, leaseDate);
    }
  } catch {
    // Can't persist the lease; proceed anyway — a missed write is recoverable.
  }

  // Resolve runner path (.ts in source loaders, .js in generated runtime).
  const runner = resolveRunnerModulePath(import.meta.url, "runtime-cleanup-runner");
  const nodeCommand = resolveRunnerNodeCommand();
  const runnerArgs = runner.endsWith(".ts") ? ["--experimental-strip-types", runner] : [runner];

  const spawnFn: SpawnRunnerFn = deps.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts));
  try {
    const proc = spawnFn(nodeCommand, runnerArgs, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: process.env,
    });
    proc.on("error", (err) => {
      // Best-effort — spawn failures must not surface to the parent session.
      void err;
    });
    proc.unref();
  } catch {
    // Sync spawn failure: silently swallow so registration never throws.
  }
}

// Drives the inline running-indicator braille animation for awaited subagent
// results. Awaited runs receive progress only on child events, so the glyph
// (derived from progress fields) would freeze between events. While a result is
// running we tick a frame counter + invalidate() every 80ms so renderSubagentResult
// can blend the frame into runningGlyph and produce a smooth spinner.
function subagentResultIsRunning(result: { details?: Details }): boolean {
  return (
    result.details?.progress?.some((entry) => entry.status === "running") ||
    result.details?.results.some((entry) => entry.progress?.status === "running") ||
    false
  );
}

function ensureSubagentResultAnimation(context: {
  state: Record<string, unknown>;
  invalidate?: () => void;
}): void {
  const state = context.state as {
    subagentResultAnimationTimer?: ReturnType<typeof setInterval>;
    frame?: number;
  };
  if (state.subagentResultAnimationTimer) return;
  if (typeof context.invalidate !== "function") return;
  if (state.frame === undefined) state.frame = 0;
  state.subagentResultAnimationTimer = setInterval(() => {
    state.frame = ((state.frame ?? 0) + 1) % 10;
    try {
      context.invalidate?.();
    } catch {
      void 0;
    }
  }, 80);
}

function isStaleExtensionContextError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("Extension context no longer active");
}

interface ParsedSubagentNotifyContent {
  details: SubagentNotifyDetails;
  referenceLines: string[];
}

function parseSubagentNotifyContent(content: string): ParsedSubagentNotifyContent | undefined {
  const lines = content.split("\n");
  const header = lines[0] ?? "";
  const match = header.match(
    /^Background task (completed|failed|paused): \*\*(.+?)\*\*(?:\s+(\([^)]*\)))?$/,
  );
  if (!match) return undefined;

  const body = lines.slice(2);
  const summaryHeading = body.indexOf("Summary:");
  const factsIndex = body.findIndex((line) => /^Facts:\s*/.test(line));
  const artifactLines = body.filter((line) => /^Output artifact:\s+\S/.test(line));
  const childSessionLines = body.filter((line) => /^Session:\s+\S/.test(line));
  const metadataLines = body.filter((line) =>
    /^(Async id:\s+\S|Revive(?: child)?:\s+subagent\(|No child process is running\.|Resume(?: unchanged| with guidance):\s+subagent\(|Cancel:\s+subagent\()/.test(
      line,
    ),
  );

  let resultPreview: string;
  let factsPreview: string | undefined;
  if (summaryHeading >= 0) {
    const summaryStart = summaryHeading + 1;
    const summaryEnd =
      [
        factsIndex,
        ...body
          .map((line, index) => ({ line, index }))
          .filter(
            ({ line, index }) =>
              index > summaryStart &&
              /^(Session|Async id:|Revive(?: child)?:|No child process is running\.|Resume(?: unchanged| with guidance):|Cancel:)/.test(
                line,
              ),
          )
          .map(({ index }) => index),
      ]
        .filter((index) => index >= summaryStart)
        .sort((a, b) => a - b)[0] ?? body.length;
    resultPreview =
      body
        .slice(summaryStart, summaryEnd)
        .map((line) => (line.startsWith("  ") ? line.slice(2) : line))
        .join("\n")
        .trim() || "(no output)";
    if (factsIndex >= 0) {
      const factsEnd =
        body
          .map((line, index) => ({ line, index }))
          .filter(
            ({ line, index }) =>
              index > factsIndex &&
              /^(Session|Async id:|Revive(?: child)?:|No child process is running\.|Resume(?: unchanged| with guidance):|Cancel:)/.test(
                line,
              ),
          )
          .map(({ index }) => index)
          .sort((a, b) => a - b)[0] ?? body.length;
      const factsLine = body[factsIndex]!.replace(/^Facts:\s*/, "");
      const trailingFacts = body
        .slice(factsIndex + 1, factsEnd)
        .join("\n")
        .trim();
      factsPreview = [factsLine, trailingFacts].filter(Boolean).join("\n") || undefined;
    }
  } else {
    // Read the pre-E1 single shape for persisted transcripts and extension
    // reloads. New notifications always use the explicit Summary: section.
    const resultLines = [...body];
    while (
      resultLines[0] &&
      (/^Async id:\s+\S/.test(resultLines[0]) ||
        /^Revive(?: child)?:\s+subagent\(/.test(resultLines[0]) ||
        resultLines[0].trim() === "")
    ) {
      resultLines.shift();
    }
    resultPreview =
      resultLines
        .filter(
          (line) =>
            !/^Output artifact:\s+/.test(line) &&
            !/^Facts:\s*/.test(line) &&
            !/^Session(?: file| share error)?:\s+/.test(line),
        )
        .join("\n")
        .trim() || "(no output)";
  }

  const sessionLines = body.filter((line) =>
    /^(Session file|Session share error):\s+\S/.test(line),
  );
  const sessionLine = sessionLines.at(-1);
  let sessionLabel: string | undefined;
  let sessionValue: string | undefined;
  if (sessionLine) {
    const separator = sessionLine.indexOf(":");
    sessionLabel = sessionLine.slice(0, separator).toLowerCase();
    sessionValue = boundedReference(sessionLine.slice(separator + 1).trim());
  }

  return {
    details: {
      agent: match[2]!,
      status: match[1] as SubagentNotifyDetails["status"],
      ...(match[3] ? { taskInfo: match[3] } : {}),
      resultPreview,
      ...(factsPreview ? { factsPreview } : {}),
      ...(artifactLines.length > 0
        ? {
            artifactPaths: artifactLines.map((line) =>
              boundedReference(line.slice("Output artifact:".length).trim()),
            ),
          }
        : {}),
      ...(childSessionLines.length > 0
        ? {
            sessionPaths: childSessionLines.map((line) =>
              boundedReference(line.slice("Session:".length).trim()),
            ),
          }
        : {}),
      ...(sessionLabel && sessionValue ? { sessionLabel, sessionValue } : {}),
    },
    referenceLines: [
      ...artifactLines,
      ...(factsIndex >= 0 ? [body[factsIndex]!] : []),
      ...metadataLines,
      ...childSessionLines,
    ],
  };
}

function isSafeNotifyAsyncId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 200 &&
    !/[\\/]/.test(value) &&
    !value.includes("..") &&
    ![...value].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029;
    })
  );
}

function structuredNotifyReferenceLines(details: SubagentNotifyDetails): string[] {
  const lines: string[] = [];
  if (Array.isArray(details.artifactPaths)) {
    for (const value of details.artifactPaths) {
      if (typeof value === "string" && value.length > 0)
        lines.push(`Output artifact: ${boundedReference(value)}`);
    }
  }
  if (typeof details.factsPreview === "string" && details.factsPreview.length > 0) {
    const facts = details.factsPreview.split("\n");
    lines.push(`Facts: ${facts.shift()!}`, ...facts.map((line) => `  ${line}`));
  }
  if (Array.isArray(details.sessionPaths)) {
    for (const value of details.sessionPaths) {
      if (typeof value === "string" && value.length > 0)
        lines.push(`Session: ${boundedReference(value)}`);
    }
  }
  const asyncId = isSafeNotifyAsyncId(details.asyncId) ? details.asyncId : undefined;
  if (!asyncId) return lines;
  lines.push(`Async id: ${asyncId}`);
  const target = details.resumeTarget as
    | { sessionPath?: unknown; index?: unknown; childCount?: unknown }
    | undefined;
  if (!target) return lines;
  const hasIndex = target.index !== undefined;
  const validIndex =
    typeof target.index === "number" &&
    Number.isInteger(target.index) &&
    target.index >= 0 &&
    typeof target.childCount === "number" &&
    Number.isInteger(target.childCount) &&
    target.index < target.childCount;
  if (hasIndex && !validIndex) return lines;
  if (!details.awaitingSupervisor && !target.sessionPath) return lines;
  const idLiteral = JSON.stringify(asyncId);
  if (details.awaitingSupervisor) {
    lines.push("No child process is running.");
    if (!hasIndex) {
      lines.push(
        `Resume unchanged: subagent({ action: "resume", id: ${idLiteral} })`,
        `Resume with guidance: subagent({ action: "resume", id: ${idLiteral}, message: "Supervisor replied: ..." })`,
        `Cancel: subagent({ action: "interrupt", id: ${idLiteral} })`,
      );
    } else {
      lines.push(
        `Resume unchanged: subagent({ action: "resume", id: ${idLiteral}, index: ${target.index} })`,
        `Resume with guidance: subagent({ action: "resume", id: ${idLiteral}, index: ${target.index}, message: "Supervisor replied: ..." })`,
        `Cancel: subagent({ action: "interrupt", id: ${idLiteral}, index: ${target.index} })`,
      );
    }
  } else if (!hasIndex) {
    lines.push(`Revive: subagent({ action: "resume", id: ${idLiteral}, message: "..." })`);
  } else {
    lines.push(
      `Revive child: subagent({ action: "resume", id: ${idLiteral}, index: ${target.index}, message: "..." })`,
    );
  }
  return lines;
}

class SubagentControlNoticeComponent implements Component {
  private readonly details: SubagentControlMessageDetails;
  private readonly theme: ExtensionContext["ui"]["theme"];

  constructor(details: SubagentControlMessageDetails, theme: ExtensionContext["ui"]["theme"]) {
    this.details = details;
    this.theme = theme;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const eventLabel = this.details.event.type.replaceAll("_", " ");
    if (width < 3) return wrapTextWithAnsi(`Subagent ${eventLabel}`, Math.max(1, width));
    const bodyWidth = Math.max(1, width - 2);
    const borderChar = "─";
    const header = ` ⚠ Subagent ${eventLabel}: ${this.details.event.agent} `;
    const headerLines = wrapTextWithAnsi(header, bodyWidth);
    const padLine = (line: string): string =>
      `${line}${" ".repeat(Math.max(0, bodyWidth - visibleWidth(line)))}`;
    const firstHeaderLine = headerLines[0] ?? "";
    const topBorderPadding = borderChar.repeat(
      Math.max(0, bodyWidth - visibleWidth(firstHeaderLine)),
    );
    const lines = [this.theme.fg("accent", `╭${firstHeaderLine}${topBorderPadding}╮`)];
    for (const line of headerLines.slice(1))
      lines.push(this.theme.fg("accent", `│${padLine(line)}│`));

    for (const line of wrapTextWithAnsi(formatSubagentControlNotice(this.details), bodyWidth)) {
      lines.push(this.theme.fg("accent", `│${padLine(line)}│`));
    }
    lines.push(this.theme.fg("accent", `╰${borderChar.repeat(bodyWidth)}╯`));
    return lines;
  }
}

export default function registerSubagentExtension(pi: ExtensionAPI): void {
  if (process.env[SUBAGENT_CHILD_ENV] === "1") {
    return;
  }

  const externalPackages = findConfiguredExternalSubagentPackages({
    agentDir: getAgentDir(),
    cwd: process.cwd(),
    configDirName: CONFIG_DIR_NAME,
  });
  if (externalPackages.length > 0) {
    const warning = externalSubagentCoexistenceWarning(externalPackages);
    let warned = false;
    pi.on("session_start", (_event, ctx) => {
      if (warned) return;
      warned = true;
      if (ctx.hasUI) ctx.ui.notify(warning, "warning");
      if (!ctx.hasUI || ctx.mode === "rpc") process.stderr.write(`${warning}\n`);
    });
    return;
  }

  const globalStore = globalThis as Record<string, unknown>;
  const runtimeCleanupStoreKey = "__piSubagentRuntimeCleanup";
  const previousRuntimeCleanup = globalStore[runtimeCleanupStoreKey];
  if (typeof previousRuntimeCleanup === "function") {
    try {
      previousRuntimeCleanup();
    } catch {
      // Best effort cleanup for stale timers from an older reload.
    }
  }

  ensureAccessibleDir(RESULTS_DIR);
  ensureAccessibleDir(ASYNC_DIR);
  scheduleDetachedRuntimeCleanup();

  // This is the provenance boundary for the parent extension. Detached
  // runners receive this immutable snapshot through their config and must not
  // reread install/runtime state when they complete.
  const telemetryProvenance = captureSubagentTelemetryProvenance();
  const config = loadConfig();
  warnRetiredExecutionPolicy(config.execution);
  const artifactConfig = resolveArtifactConfig(config.artifacts);
  const tempArtifactsDir = getArtifactsDir(null);
  cleanupAllArtifactDirs(artifactConfig.cleanupDays);
  const liveDetailController = createSubagentLiveDetailController();
  let tui: TUI | undefined;

  const state: SubagentState = {
    baseCwd: "",
    currentSessionId: null,
    subagentInProgress: false,
    asyncJobs: new Map(),
    cleanupTimers: new Map(),
    lastUiContext: null,
    liveDetailController,
    poller: null,
    watcher: null,
    resultFileCoalescer: {
      schedule: () => false,
      clear: () => {},
    },
  };
  const toolResultBridge = createSubagentToolResultBridge();

  const toggleLiveDetail = (ctx: ExtensionContext): void => {
    handleSubagentLiveDetailShortcut(liveDetailController, ctx, () =>
      renderWidget(ctx, Array.from(state.asyncJobs.values()), liveDetailController),
    );
  };
  let liveDetailTerminalInputUnsubscribe: (() => void) | null = null;
  const removeLiveDetailTerminalInput = (): void => {
    const unsubscribe = liveDetailTerminalInputUnsubscribe;
    liveDetailTerminalInputUnsubscribe = null;
    if (!unsubscribe) return;
    try {
      unsubscribe();
    } catch {
      // Pi may already have cleared extension listeners while resetting its UI.
    }
  };
  const installLiveDetailTerminalInput = (ctx: ExtensionContext): void => {
    removeLiveDetailTerminalInput();
    if (!ctx.hasUI || typeof ctx.ui.onTerminalInput !== "function") return;
    // Raw listeners run before Pi's hard-coded Ctrl+Shift+D debug handler.
    // Consuming the match also prevents downstream shortcut dispatch from toggling twice.
    liveDetailTerminalInputUnsubscribe = ctx.ui.onTerminalInput((input) => {
      if (!matchesKey(input, SUBAGENT_LIVE_DETAIL_SHORTCUT)) return undefined;
      if (!isKeyRelease(input)) toggleLiveDetail(ctx);
      return { consume: true };
    });
  };

  const supervisorChannel = createNativeSupervisorChannel(pi, state);
  const { startResultWatcher, primeExistingResults, stopResultWatcher } = createResultWatcher(
    pi,
    state,
    RESULTS_DIR,
  );
  startResultWatcher();
  primeExistingResults();

  const runtimeCleanup = () => {
    // Extension reload must release any awaited tool calls and request cleanup
    // for their still-owned child processes before stopping the watcher.
    disposeAwaitedRuns();
    removeLiveDetailTerminalInput();
    liveDetailController.clearToolRows();
    toolResultBridge.clear();
    stopResultWatcher();
    supervisorChannel.dispose();
    if (state.poller) {
      clearInterval(state.poller);
      state.poller = null;
    }
  };
  globalStore[runtimeCleanupStoreKey] = runtimeCleanup;

  const { ensurePoller, handleStarted, handleComplete, resetJobs, restoreActiveJobs } =
    createAsyncJobTracker(pi, state, ASYNC_DIR, { finishedRunsPath: FINISHED_RUNS_PATH });
  const executor = createSubagentExecutor({
    pi,
    state,
    config,
    artifactConfig,
    tempArtifactsDir,
    getSubagentSessionRoot,
    expandTilde,
    discoverAgents,
    telemetryProvenance,
    getProjectAgentAccess: (request) =>
      normalizeProjectAgentAccess(getTlhProjectAgentAccess(request)),
  });

  pi.registerMessageRenderer<undefined>(SLASH_TEXT_RESULT_TYPE, (message, _options, _theme) => {
    const content =
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter((entry) => entry.type === "text")
            .map((entry) => entry.text)
            .join("\n");
    return new Text(content, 0, 0);
  });

  pi.registerMessageRenderer<SubagentNotifyDetails>(
    "subagent-notify",
    (message, options, theme) => {
      const content = typeof message.content === "string" ? message.content : "";
      const parsedContent = parseSubagentNotifyContent(content);
      const structuredDetails = message.details as SubagentNotifyDetails | undefined;
      // Bound the parsed content preview at render time so that a larger content
      // string (model-facing) does not produce a wall of text in the TUI. When
      // structured details are present they are authoritative: content parsing
      // is only a legacy fallback and must never overwrite trusted pointers or
      // the trusted summary with forged label-looking text.
      const rawParsedPreview = parsedContent?.details.resultPreview;
      const displayParsedPreview =
        rawParsedPreview !== undefined
          ? rawParsedPreview.length <= MAX_DISPLAY_SUMMARY_CHARS
            ? rawParsedPreview
            : `${rawParsedPreview.slice(0, MAX_DISPLAY_SUMMARY_CHARS - "… [preview truncated]".length)}… [preview truncated]`
          : undefined;
      const boundStructuredPreview = (value: unknown): string => {
        const preview = typeof value === "string" ? value : "(no output)";
        return preview.length <= MAX_DISPLAY_SUMMARY_CHARS
          ? preview
          : `${preview.slice(0, MAX_DISPLAY_SUMMARY_CHARS - "… [preview truncated]".length)}… [preview truncated]`;
      };
      const details = structuredDetails
        ? {
            ...structuredDetails,
            resultPreview: boundStructuredPreview(structuredDetails.resultPreview),
            ...(structuredDetails.sessionValue
              ? { sessionValue: boundedReference(structuredDetails.sessionValue) }
              : {}),
          }
        : parsedContent?.details
          ? {
              ...parsedContent.details,
              resultPreview: displayParsedPreview ?? parsedContent.details.resultPreview,
            }
          : undefined;
      // Bound display to MAX_DISPLAY_SUMMARY_CHARS so an unparsed or future
      // notification shape cannot produce a wall of text in the TUI.
      if (!details) {
        const displayContent =
          content.length <= MAX_DISPLAY_SUMMARY_CHARS
            ? content
            : `${content.slice(0, MAX_DISPLAY_SUMMARY_CHARS - "… [preview truncated]".length)}… [preview truncated]`;
        return new Text(displayContent, 0, 0);
      }
      const referenceLines = structuredDetails
        ? structuredNotifyReferenceLines(details)
        : (parsedContent?.referenceLines ?? []);
      const icon =
        details.status === "completed"
          ? theme.fg("success", "✓")
          : details.status === "paused"
            ? theme.fg("warning", "■")
            : theme.fg("error", "✗");
      const parts: string[] = [];
      if (details.taskInfo) parts.push(details.taskInfo);
      if (details.durationMs !== undefined) parts.push(formatDuration(details.durationMs));
      let text = `${icon} ${theme.bold(details.agent)} ${theme.fg("dim", details.status)}`;
      if (parts.length > 0)
        text += ` ${theme.fg("dim", "·")} ${parts.map((part) => theme.fg("dim", part)).join(` ${theme.fg("dim", "·")} `)}`;
      const trimmedPreview = details.resultPreview.trim();
      const previewLines = options.expanded
        ? trimmedPreview.split("\n").filter((line) => line.trim())
        : [trimmedPreview.split("\n", 1)[0] ?? ""].filter((line) => line.trim());
      for (const line of previewLines.length > 0 ? previewLines : ["(no output)"]) {
        text += `\n    ${theme.fg("dim", line)}`;
      }
      if (options.expanded) {
        for (const line of referenceLines) {
          text += `\n    ${theme.fg("muted", line)}`;
        }
      } else if (trimmedPreview.includes("\n") || referenceLines.length > 0) {
        const expandKey = keyText("app.tools.expand");
        text += `\n    ${theme.fg("dim", `${expandKey} full notification`)}`;
      }
      if (details.sessionLabel && details.sessionValue) {
        text += `\n    ${theme.fg("muted", `${details.sessionLabel}: ${shortenPath(details.sessionValue)}`)}`;
      }
      return new Text(text, 0, 0);
    },
  );

  pi.registerMessageRenderer<SubagentControlMessageDetails>(
    SUBAGENT_CONTROL_MESSAGE_TYPE,
    (message, _options, theme) => {
      const details = message.details as SubagentControlMessageDetails | undefined;
      if (!details?.event) return undefined;
      const content = typeof message.content === "string" ? message.content : undefined;
      return new SubagentControlNoticeComponent(
        { ...details, noticeText: formatSubagentControlNotice(details, content) },
        theme,
      );
    },
  );

  const executeSubagent = (
    id: string,
    params: SubagentParamsLike,
    signal: AbortSignal,
    onUpdate: ((result: SubagentToolResult<Details>) => void) | undefined,
    ctx: ExtensionContext,
  ) => {
    return executor.execute(id, params, signal, onUpdate, ctx);
  };

  const parameters = SubagentParams;
  const tool = defineTool<typeof parameters, Details>({
    name: "subagent",
    label: "Subagent",
    description: COMPACT_SUBAGENT_TOOL_DESCRIPTION,
    parameters,

    async execute(id, params, signal, onUpdate, ctx) {
      if (!signal) throw new Error("Subagent tool execution requires an abort signal.");
      const result = await executeSubagent(id, params as SubagentParamsLike, signal, onUpdate, ctx);
      return toolResultBridge.normalize(id, "subagent", result);
    },

    renderCall(args, theme) {
      if (args.action) {
        const target = args.agent || "";
        return new Text(
          `${theme.fg("toolTitle", theme.bold("subagent "))}${args.action}${target ? ` ${theme.fg("accent", target)}` : ""}`,
          0,
          0,
        );
      }
      const isParallel = (args.tasks?.length ?? 0) > 0;
      const asyncLabel = args.async === true ? theme.fg("warning", " [async]") : "";
      if (isParallel)
        return new Text(`${theme.fg("toolTitle", theme.bold("subagent"))}${asyncLabel}`, 0, 0);
      return new Text(
        `${theme.fg("toolTitle", theme.bold("subagent "))}${theme.fg("accent", args.agent || "?")}${asyncLabel}`,
        0,
        0,
      );
    },

    renderResult(result, options, theme, context) {
      // Pi gives the live ToolExecutionComponent and the HTML exporter separate,
      // stable renderer-state objects. Unknown states remain non-live for this render
      // and get one deferred probe: live rows re-enter and claim the controller after
      // container composition finishes, while export no-ops keep using expanded.
      const rendererState = context.state as unknown;
      const isLiveToolRow =
        state.lastUiContext?.hasUI === true &&
        Boolean(context.toolCallId) &&
        typeof rendererState === "object" &&
        rendererState !== null &&
        typeof context.invalidate === "function" &&
        liveDetailController.registerToolRow(context.toolCallId, rendererState, context.invalidate);
      const isAnimated = subagentResultIsRunning(result) && isLiveToolRow;
      if (isAnimated) {
        ensureSubagentResultAnimation(context);
      } else {
        clearLegacyResultAnimationTimer(context);
      }
      const frame = (context.state as { frame?: number } | undefined)?.frame ?? 0;
      const expanded = isLiveToolRow ? liveDetailController.isExpanded() : options.expanded;
      const card = renderSubagentResult(
        { ...result, ...(context.isError ? { isError: true } : {}) },
        { expanded },
        theme,
        frame,
        Date.now(),
      );
      return isAnimated && expanded && tui?.mode === "regular"
        ? holdOffscreenSpinners(card, context.lastComponent, tui)
        : card;
    },
  });

  pi.registerTool(tool);
  pi.registerShortcut(SUBAGENT_LIVE_DETAIL_SHORTCUT, {
    description: "Toggle subagent live detail",
    handler: toggleLiveDetail,
  });
  pi.registerShortcut(SUBAGENT_PAUSE_ALL_SHORTCUT, {
    description: "Pause all running subagent work",
    handler: (ctx) => {
      handlePauseAllShortcut(state, ctx);
    },
  });

  registerSlashCommands(pi, state, config, (cwd) => {
    const access = normalizeProjectAgentAccess(
      getTlhProjectAgentAccess({ cwd, sessionId: null, targetNames: [] }),
    );
    return {
      ...(access?.agentDir ? { agentDir: access.agentDir } : {}),
      ...(access?.trustStore ? { trustStore: access.trustStore } : {}),
      ...(access?.createProjectTrustStore
        ? { createProjectTrustStore: access.createProjectTrustStore }
        : {}),
    };
  });
  registerCacheWarmingDecision(pi, state);

  const eventUnsubscribeStoreKey = "__piSubagentEventUnsubscribes";
  const controlNoticeSeenStoreKey = "__piSubagentVisibleControlNotices";
  const previousEventUnsubscribes = globalStore[eventUnsubscribeStoreKey];
  if (Array.isArray(previousEventUnsubscribes)) {
    for (const unsubscribe of previousEventUnsubscribes) {
      if (typeof unsubscribe !== "function") continue;
      try {
        unsubscribe();
      } catch {
        // Best effort cleanup for stale handlers from an older reload.
      }
    }
  }
  registerSubagentNotify(pi, state);

  const existingVisibleControlNotices = globalStore[controlNoticeSeenStoreKey];
  const visibleControlNotices =
    existingVisibleControlNotices instanceof Set
      ? (existingVisibleControlNotices as Set<string>)
      : new Set<string>();
  globalStore[controlNoticeSeenStoreKey] = visibleControlNotices;
  // Capture a session context so idleness can be read live at send time.
  // Mirrors the pattern in registerSubagentNotify (notify.ts): a hand-rolled
  // streaming flag would stick if prompt() threw between before_agent_start
  // and the run starting, silently suppressing every future wake.
  let controlNoticeSessionContext: Pick<ExtensionContext, "isIdle"> | null = null;
  const isControlNoticeIdle = () => controlNoticeSessionContext?.isIdle() ?? true;
  const controlEventHandler = (payload: unknown) => {
    handleSubagentControlNotice({
      pi,
      visibleControlNotices,
      details: payload as SubagentControlMessageDetails,
      isIdle: isControlNoticeIdle,
    });
  };
  const eventUnsubscribes = [
    pi.events.on(SUBAGENT_ASYNC_STARTED_EVENT, handleStarted),
    pi.events.on(SUBAGENT_ASYNC_COMPLETE_EVENT, handleComplete),
    pi.events.on(SUBAGENT_CONTROL_EVENT, controlEventHandler),
  ];
  globalStore[eventUnsubscribeStoreKey] = eventUnsubscribes;

  pi.on("tool_result", (event, ctx) => {
    if (event.toolName !== "subagent") return;
    const errorPatch = toolResultBridge.errorPatch(event.toolCallId, event.toolName, event.details);
    if (ctx.hasUI) {
      state.lastUiContext = ctx;
      if (state.asyncJobs.size > 0) {
        renderWidget(ctx, Array.from(state.asyncJobs.values()), liveDetailController);
        ensurePoller();
      }
    }
    return errorPatch;
  });

  const cleanupSessionArtifacts = (ctx: ExtensionContext) => {
    try {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (sessionFile) {
        cleanupOldArtifacts(getArtifactsDir(sessionFile), artifactConfig.cleanupDays);
      }
    } catch {
      // Cleanup failures should not block session lifecycle events.
    }
  };

  const emitRestoreFailureSnapshot = (): void => {
    const sessionId = state.currentSessionId;
    if (!sessionId) return;
    try {
      pi.events.emit(SUBAGENT_ASYNC_RESTORED_EVENT, { sessionId, jobs: [] });
    } catch (error) {
      console.error("Failed to publish the async restore failure snapshot:", error);
    }
  };

  const resetSessionState = (ctx: ExtensionContext) => {
    let restoreAttempted = false;
    try {
      toolResultBridge.clear();
      state.baseCwd = ctx.cwd;
      // Do not retain a prior session identity if resolving the new one fails.
      state.currentSessionId = null;
      state.currentSessionId = resolveCurrentSessionId(ctx.sessionManager);
      // Set PI_SUBAGENT_PARENT_SESSION for permission-system forwarding.
      // Only set in the root session (the interactive UI session), not in
      // child subagent processes — children inherit the parent's value
      // through the process environment at spawn time and must not overwrite
      // it with their own session identity.
      if (!process.env[SUBAGENT_CHILD_ENV]) {
        const sessionId = ctx.sessionManager.getSessionId();
        if (sessionId) {
          process.env[SUBAGENT_PARENT_SESSION_ENV] = sessionId;
        }
      }
      state.lastUiContext = ctx;
      cleanupSessionArtifacts(ctx);
      liveDetailController.clearToolRows();
      if (ctx.hasUI) {
        // Only UI factories receive the TUI. resetJobs() removes this empty widget before a frame.
        ctx.ui.setWidget(WIDGET_KEY, (value) => {
          tui = value;
          return new Container();
        });
      }
      resetJobs(ctx);
      restoreAttempted = true;
      restoreActiveJobs(ctx);
      primeExistingResults();
    } catch (error) {
      // restoreActiveJobs publishes its own empty snapshot for scan/restore
      // failures. This covers only earlier local setup failures, preserving the
      // original exception while giving TLH a session-scoped failure handoff.
      if (!restoreAttempted) emitRestoreFailureSnapshot();
      throw error;
    }
  };

  pi.on("session_start", (_event, ctx) => {
    controlNoticeSessionContext = ctx;
    removeLiveDetailTerminalInput();
    resetSessionState(ctx);
    installLiveDetailTerminalInput(ctx);
    supervisorChannel.start();
  });

  // Tree navigation and compaction rebuild ToolExecutionComponents with fresh
  // renderer state. Release old row identities before Pi renders the new chat.
  pi.on("session_tree", () => {
    liveDetailController.clearToolRows();
  });
  pi.on("session_compact", () => {
    liveDetailController.clearToolRows();
  });

  pi.on("session_shutdown", () => {
    // Session teardown uses the same owner disposer as extension reload so an
    // awaited call cannot remain pending or orphan its child process.
    disposeAwaitedRuns();
    removeLiveDetailTerminalInput();
    toolResultBridge.clear();
    delete process.env[SUBAGENT_PARENT_SESSION_ENV];
    for (const unsubscribe of eventUnsubscribes) {
      try {
        unsubscribe();
      } catch {
        // Best effort cleanup during shutdown.
      }
    }
    if (globalStore[eventUnsubscribeStoreKey] === eventUnsubscribes) {
      delete globalStore[eventUnsubscribeStoreKey];
    }
    stopResultWatcher();
    if (state.poller) clearInterval(state.poller);
    state.poller = null;
    for (const timer of state.cleanupTimers.values()) {
      clearTimeout(timer);
    }
    state.cleanupTimers.clear();
    state.asyncJobs.clear();
    liveDetailController.clearToolRows();
    supervisorChannel.dispose();
    if (globalStore[runtimeCleanupStoreKey] === runtimeCleanup) {
      delete globalStore[runtimeCleanupStoreKey];
    }
    try {
      if (state.lastUiContext?.hasUI) {
        state.lastUiContext.ui.setWidget(WIDGET_KEY, undefined);
      }
    } catch (error) {
      if (!isStaleExtensionContextError(error)) throw error;
    }
  });

  // TLH loads first and resets this marker. Announce only after every
  // registration step above succeeds, so a partial factory failure leaves TLH
  // free to use its fallback artifact scan.
  announceBundledSubagentRestoreProvider();
}
