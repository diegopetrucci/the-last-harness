import type { ClaimCleanupMode } from "./result-artifact-consumer.ts";
import * as fs from "node:fs";
import type { FSWatcher } from "node:fs";
import * as path from "node:path";
import { createFileCoalescer } from "../../shared/file-coalescer.ts";
import {
  SUBAGENT_ASYNC_COMPLETE_EVENT,
  type AsyncStatus,
  type SubagentEventBus,
  type SubagentResultChild,
  type SubagentState,
  isSubagentPromptVariant,
  type SubagentTerminalResult,
} from "../../shared/types.ts";
import { resolveSubagentResultStatus } from "../../shared/result-formatting.ts";
import {
  isCompletedLifecycleState,
  isCompletedLifecycleStepState,
  lifecycleContinuationForIndex,
  remainingLifecyclePause,
  withLifecycleStatusLock,
} from "../shared/lifecycle-state.ts";
import { parseSubagentTerminalResult } from "../../shared/terminal-result.ts";
import { continuationResumeBlock } from "./async-resume.ts";
import { dispatchAwaitedRunCompletion } from "./awaited-run-registry.ts";
import {
  claimResultArtifact,
  resultArtifactClaimCleanupDelayMs,
  RESULT_ARTIFACT_CLAIM_CLEANUP_MAX_ATTEMPTS,
  type ResultArtifactClaim,
  type ResultArtifactFs,
} from "./result-artifact-consumer.ts";
const WATCHER_RESTART_DELAY_MS = 3000;
const POLL_INTERVAL_MS = 3000;
const RESULT_RETRY_MAX_ATTEMPTS = RESULT_ARTIFACT_CLAIM_CLEANUP_MAX_ATTEMPTS;

type ResultWatcherFs = ResultArtifactFs &
  Pick<typeof fs, "readdirSync" | "mkdirSync" | "realpathSync" | "watch">;

type ResultWatcherTimers = {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
};

/**
 * Result-watcher transport mode. Each variant owns only its own handle; per-file
 * retry and claim-cleanup state intentionally live outside this union.
 */
type WatcherTransport =
  | { kind: "native-watch"; watcher: FSWatcher }
  | { kind: "restart-wait"; timer: ReturnType<ResultWatcherTimers["setTimeout"]> }
  | { kind: "polling"; timer: ReturnType<ResultWatcherTimers["setInterval"]> }
  | { kind: "stopped" };

type ResultWatcherDeps = {
  fs?: ResultWatcherFs;
  timers?: ResultWatcherTimers;
};

type ResultFileChild = {
  agent?: string;
  output?: string;
  error?: string;
  success?: boolean;
  exitCode?: number;
  interrupted?: boolean;
  sessionFile?: string;
  artifactPaths?: { outputPath?: string };
  promptVariant?: unknown;
  terminalResult?: SubagentTerminalResult;
};

type ResultFileData = {
  id?: string;
  runId?: string;
  agent?: string;
  success?: boolean;
  state?: string;
  pause?: AsyncStatus["pause"];
  mode?: string;
  summary?: string;
  results?: ResultFileChild[];
  sessionId?: string;
  cwd?: string;
  sessionFile?: string;
  asyncDir?: string;
  lifecycleArtifactVersion?: number;
  generation?: number;
  awaited?: boolean;
  telemetry?: unknown;
};

type ResultRetryState = {
  attempts: number;
  operation: string;
  ready: boolean;
  error?: unknown;
  timer?: ReturnType<ResultWatcherTimers["setTimeout"]>;
};

function sanitizeResultChildren(value: unknown, resultPath: string): ResultFileChild[] {
  if (!Array.isArray(value)) return [];
  let invalidCount = 0;
  const children = value.map((child) => {
    if (typeof child === "object" && child !== null && !Array.isArray(child))
      return child as ResultFileChild;
    invalidCount += 1;
    return {};
  });
  if (invalidCount > 0) {
    console.error(
      `Ignoring ${invalidCount} invalid child record(s) in subagent result file '${resultPath}'.`,
    );
  }
  return children;
}

function getErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

function isNotFoundError(error: unknown): boolean {
  return getErrorCode(error) === "ENOENT";
}

function shouldFallBackToPolling(error: unknown): boolean {
  const code = getErrorCode(error);
  return code === "EMFILE" || code === "ENOSPC";
}

function resolveNativeWatchDir(fsApi: ResultWatcherFs, resultsDir: string): string {
  try {
    return fsApi.realpathSync.native(resultsDir);
  } catch {
    return resultsDir;
  }
}

function resolveResultFileChildStatus(
  result: ResultFileChild,
  parentState: string | undefined,
): ReturnType<typeof resolveSubagentResultStatus> {
  const hasChildStatusMetadata =
    typeof result.success === "boolean" || typeof result.exitCode === "number";
  const interrupted =
    result.interrupted === true ||
    (result.interrupted === undefined &&
      parentState === "paused" &&
      result.success === false &&
      result.exitCode === 0);
  return resolveSubagentResultStatus({
    interrupted,
    success: result.success,
    exitCode: result.exitCode,
    state: !hasChildStatusMetadata && parentState !== "paused" ? parentState : undefined,
  });
}

type PausedArtifactDecision =
  | "discard"
  | "wait"
  | "retry"
  | "compat"
  | {
      indexes: number[];
      pause: AsyncStatus["pause"];
      telemetry: AsyncStatus["telemetry"];
    };

function resolvePausedArtifactDecision(data: ResultFileData): PausedArtifactDecision {
  if (data.state !== "paused") return "compat";
  if (
    typeof data.asyncDir !== "string" ||
    data.asyncDir.length === 0 ||
    data.lifecycleArtifactVersion !== 1
  )
    return "compat";
  try {
    return withLifecycleStatusLock<PausedArtifactDecision>(
      data.asyncDir,
      (status) => {
        if (!status) return "retry";
        if (status.state === "pausing") return "wait";
        if (isCompletedLifecycleState(status.state) || status.state === "cancelled")
          return "discard";
        if (status.state !== "paused") return "retry";
        const children = data.results ?? [];
        const candidates =
          children.length <= 1
            ? [0]
            : children.flatMap((child, index) =>
                resolveResultFileChildStatus(child, data.state) === "paused" &&
                typeof child.sessionFile === "string" &&
                child.sessionFile.length > 0
                  ? [index]
                  : [],
              );
        if (!candidates.length) return "retry";

        // The file is claimed once for the whole run. Wait for every claim to
        // settle before consuming it, even if an earlier child is actionable.
        const indexes: number[] = [];
        for (const index of candidates) {
          const step = status.steps?.[index];
          const block = continuationResumeBlock(lifecycleContinuationForIndex(status, index));
          if (
            isCompletedLifecycleStepState(step?.status) ||
            step?.status === "cancelled" ||
            block === "completed"
          )
            continue;
          if (block || step?.status === "pausing") return "wait";
          if (step ? step.status !== "paused" : children.length > 1) return "retry";
          // Offer the decision to the requester before any paused peers.
          if (step?.pause?.kind === "awaiting_supervisor") indexes.unshift(index);
          else indexes.push(index);
        }
        if (!indexes.length) return "discard";
        if (children.length <= 1) return "compat";
        const steps = status.steps?.filter((_, index) => indexes.includes(index));
        const pause =
          remainingLifecyclePause(steps) ??
          status.pause ??
          (data.pause ? { kind: "cohort_pause" as const } : undefined);
        return { indexes, pause, telemetry: status.telemetry };
      },
      { retryDelaysMs: [] },
    );
  } catch {
    return "retry";
  }
}

export function createResultWatcher(
  pi: { events: SubagentEventBus },
  state: SubagentState,
  resultsDir: string,
  deps: ResultWatcherDeps = {},
): {
  startResultWatcher: () => void;
  primeExistingResults: () => void;
  stopResultWatcher: () => void;
} {
  const fsApi = deps.fs ?? fs;
  const timers = deps.timers ?? { setTimeout, clearTimeout, setInterval, clearInterval };

  let stopped = false;
  let transport: WatcherTransport = { kind: "stopped" };
  const resultRetryStates = new Map<string, ResultRetryState>();
  const resultRetryDiagnostics = new Set<string>();
  const claimCleanupTimers = new Map<
    string,
    {
      claim: ResultArtifactClaim;
      mode: ClaimCleanupMode;
      attempts: number;
      timer: ReturnType<ResultWatcherTimers["setTimeout"]>;
    }
  >();
  const claimCleanupDiagnostics = new Set<string>();

  const resetResultRetry = (resultPath: string): void => {
    const retry = resultRetryStates.get(resultPath);
    if (retry?.timer) timers.clearTimeout(retry.timer);
    resultRetryStates.delete(resultPath);
    resultRetryDiagnostics.delete(resultPath);
  };

  const reportResultRetryExhausted = (retryPath: string, retry: ResultRetryState): void => {
    if (resultRetryDiagnostics.has(retryPath)) return;
    resultRetryDiagnostics.add(retryPath);
    console.error(
      `Could not ${retry.operation} subagent result artifact '${retryPath}' after ${RESULT_RETRY_MAX_ATTEMPTS} retry attempts; leaving it inspectable for manual recovery.`,
      ...(retry.error === undefined ? [] : [retry.error]),
    );
  };

  const reportClaimCleanupExhausted = (
    claim: ResultArtifactClaim,
    mode: ClaimCleanupMode,
    error?: unknown,
  ): void => {
    if (claimCleanupDiagnostics.has(claim.path)) return;
    claimCleanupDiagnostics.add(claim.path);
    const operation = mode === "commit" ? "complete delivered result" : "release result";
    console.error(
      `Could not ${operation} claim cleanup for '${claim.path}' after ${RESULT_ARTIFACT_CLAIM_CLEANUP_MAX_ATTEMPTS} attempts; retained the claim sidecar for manual recovery.`,
      ...(error === undefined ? [] : [error]),
    );
  };

  const scheduleResultRetry = (file: string, operation: string, error?: unknown): void => {
    if (stopped) return;
    const retryPath = path.resolve(path.join(resultsDir, file));
    const existing = resultRetryStates.get(retryPath);
    if (existing?.timer) return;
    const attempts = existing?.attempts ?? 0;
    if (attempts >= RESULT_RETRY_MAX_ATTEMPTS) {
      reportResultRetryExhausted(
        retryPath,
        existing ?? { attempts, operation, ready: false, error },
      );
      return;
    }
    const retry: ResultRetryState = {
      attempts: attempts + 1,
      operation,
      ready: false,
      ...(error === undefined ? {} : { error }),
    };
    const timer = timers.setTimeout(() => {
      const pending = resultRetryStates.get(retryPath);
      if (!pending || pending.timer !== timer) return;
      pending.timer = undefined;
      pending.ready = true;
      if (stopped) return;
      state.resultFileCoalescer.schedule(file, 0);
    }, resultArtifactClaimCleanupDelayMs(attempts));
    timer.unref?.();
    retry.timer = timer;
    resultRetryStates.set(retryPath, retry);
  };

  const scheduleClaimCleanup = (
    claim: ResultArtifactClaim,
    mode: ClaimCleanupMode,
    attempts = 0,
  ): void => {
    if (stopped) return;
    const existing = claimCleanupTimers.get(claim.path);
    if (existing) {
      if (mode === "commit" && existing.mode !== "commit") existing.mode = "commit";
      return;
    }
    const timer = timers.setTimeout(() => {
      const pending = claimCleanupTimers.get(claim.path);
      claimCleanupTimers.delete(claim.path);
      if (stopped) return;
      const cleanupMode = pending?.mode ?? mode;
      const cleanupClaim = pending?.claim ?? claim;
      const cleanupAttempts = (pending?.attempts ?? attempts) + 1;
      try {
        if (cleanupMode === "commit" && fsApi.existsSync(cleanupClaim.path))
          fsApi.unlinkSync(cleanupClaim.path);
        const cleaned = cleanupMode === "commit" ? cleanupClaim.commit() : cleanupClaim.release();
        if (cleaned) return;
        if (cleanupAttempts >= RESULT_ARTIFACT_CLAIM_CLEANUP_MAX_ATTEMPTS) {
          reportClaimCleanupExhausted(cleanupClaim, cleanupMode);
          return;
        }
        scheduleClaimCleanup(cleanupClaim, "commit", cleanupAttempts);
      } catch (error) {
        if (cleanupAttempts >= RESULT_ARTIFACT_CLAIM_CLEANUP_MAX_ATTEMPTS) {
          reportClaimCleanupExhausted(cleanupClaim, cleanupMode, error);
          return;
        }
        scheduleClaimCleanup(cleanupClaim, cleanupMode, cleanupAttempts);
      }
    }, resultArtifactClaimCleanupDelayMs(attempts));
    timer.unref?.();
    claimCleanupTimers.set(claim.path, { claim, mode, attempts, timer });
  };

  const handleResult = (file: string) => {
    if (stopped) return;
    const resultPath = path.resolve(path.join(resultsDir, file));
    const retryState = resultRetryStates.get(resultPath);
    if (retryState) {
      if (retryState.attempts >= RESULT_RETRY_MAX_ATTEMPTS && !retryState.ready) return;
      if (retryState.timer) {
        timers.clearTimeout(retryState.timer);
        retryState.timer = undefined;
      }
      retryState.ready = false;
    }
    // Pre-claim ownership filter: a watcher for another session sharing this
    // results dir must never create the claim sidecar for an artifact it does
    // not own, or it could block the owner. Read/parse failures fall through
    // to the claim path so malformed/I-O handling is unchanged.
    try {
      const preData = JSON.parse(fsApi.readFileSync(resultPath, "utf-8")) as ResultFileData;
      if (typeof preData?.sessionId !== "string" || preData.sessionId !== state.currentSessionId) {
        resetResultRetry(resultPath);
        return;
      }
    } catch (error) {
      if (isNotFoundError(error)) {
        resetResultRetry(resultPath);
        return;
      }
    }
    let claim: ResultArtifactClaim | undefined;
    try {
      claim = claimResultArtifact(resultPath, fsApi);
    } catch (error) {
      scheduleResultRetry(file, "claim", error);
      return;
    }
    if (!claim) {
      // Undefined means the artifact is gone or another consumer holds the
      // claim. A contended claim may be released without a further .json
      // event, so retry (bounded) while the artifact still exists.
      let stillExists: boolean;
      try {
        stillExists = fsApi.existsSync(resultPath);
      } catch (error) {
        scheduleResultRetry(file, "check", error);
        return;
      }
      if (stillExists) scheduleResultRetry(file, "claim");
      else resetResultRetry(resultPath);
      return;
    }
    let deliveryDecided = false;
    try {
      let resultExists: boolean;
      try {
        resultExists = fsApi.existsSync(resultPath);
      } catch (error) {
        scheduleResultRetry(file, "check", error);
        return;
      }
      if (!resultExists) {
        resetResultRetry(resultPath);
        return;
      }
      let raw: string;
      try {
        raw = fsApi.readFileSync(resultPath, "utf-8");
      } catch (error) {
        scheduleResultRetry(file, "read", error);
        return;
      }
      try {
        const data = JSON.parse(raw) as ResultFileData;
        // Session-exact delivery (upstream v0.34.0 cutover). This also preserves the
        // issue #45 defense in depth: foreign/fixture files without a sessionId are
        // skipped without unlinking, so we never emit a ghost 'Background task
        // completed' notification for them.
        if (typeof data.sessionId !== "string" || data.sessionId !== state.currentSessionId) {
          resetResultRetry(resultPath);
          return;
        }
        if (Array.isArray(data.results)) {
          data.results = sanitizeResultChildren(data.results, resultPath);
        }

        const runId = data.runId ?? data.id ?? file.replace(/\.json$/i, "");
        const pausedDecision = resolvePausedArtifactDecision(data);
        if (pausedDecision === "wait") {
          // A live continuation can take longer than the entire I/O retry budget.
          // Keep the file claimable and let shutdown cancel the next check.
          resetResultRetry(resultPath);
          state.resultFileCoalescer.schedule(file, 500);
          return;
        }
        if (pausedDecision === "retry") {
          scheduleResultRetry(file, "wait for lifecycle decision");
          return;
        }
        if (pausedDecision === "discard") {
          try {
            fsApi.unlinkSync(resultPath);
          } catch (error) {
            // A stale continuation artifact is intentionally discarded. Keep
            // its claim if unlinking is uncertain and use the same bounded
            // cleanup path as delivered artifacts so a permanent failure does
            // not re-enter the result retry loop forever.
            if (!isNotFoundError(error)) scheduleClaimCleanup(claim, "commit", 1);
          }
          try {
            if (!claim.commit()) scheduleClaimCleanup(claim, "commit");
          } catch {
            scheduleClaimCleanup(claim, "commit", 1);
          }
          resetResultRetry(resultPath);
          return;
        }

        const hasResultChildren = Array.isArray(data.results) && data.results.length > 0;
        const resultChildren = hasResultChildren
          ? data.results!
          : [
              {
                agent: data.agent,
                output: data.summary,
                success: data.success,
              },
            ];
        const normalizedChildren = resultChildren.map(
          (result = {}, arrayIndex): SubagentResultChild => {
            const baseOutput = result.output ?? data.summary;
            const hasRealOutput = typeof baseOutput === "string" && baseOutput.trim().length > 0;
            const output = hasRealOutput ? baseOutput : "(no output)";
            const summary =
              result.success === false && result.error
                ? `${result.error}${hasRealOutput ? `\n\nOutput:\n${baseOutput}` : ""}`
                : output;
            const sessionPath =
              result.sessionFile ?? (resultChildren.length === 1 ? data.sessionFile : undefined);
            const terminalResult = parseSubagentTerminalResult(result.terminalResult);
            if (
              result.promptVariant !== undefined &&
              !isSubagentPromptVariant(result.promptVariant)
            ) {
              throw new Error(
                `Invalid subagent result '${resultPath}': child ${arrayIndex} promptVariant must be "normal" or "ticket-free".`,
              );
            }
            const promptVariant = result.promptVariant;
            return {
              agent: result.agent ?? data.agent ?? `step-${arrayIndex + 1}`,
              ...(promptVariant ? { promptVariant } : {}),
              status: resolveResultFileChildStatus(result, data.state),
              summary,
              index: arrayIndex,
              artifactPath: result.artifactPaths?.outputPath,
              ...(typeof sessionPath === "string" && fsApi.existsSync(sessionPath)
                ? { sessionPath }
                : {}),
              ...(terminalResult ? { terminalResult } : {}),
            };
          },
        );

        const completionEvent = {
          ...data,
          runId,
          ...(Array.isArray(data.results)
            ? {
                results: hasResultChildren
                  ? normalizedChildren.map((child, index) => {
                      const resultWithoutPromptVariant = { ...data.results![index] };
                      delete resultWithoutPromptVariant.promptVariant;
                      return {
                        ...resultWithoutPromptVariant,
                        agent: child.agent,
                        ...(child.promptVariant ? { promptVariant: child.promptVariant } : {}),
                        status: child.status,
                        summary: child.summary,
                        index: child.index,
                        artifactPath: child.artifactPath,
                        sessionPath: child.sessionPath,
                        terminalResult: child.terminalResult,
                      };
                    })
                  : [],
              }
            : {}),
        };
        // The result watcher owns delivery. Give every claimed artifact to the
        // live owner first; the owner validates the artifact's run identity and
        // current lifecycle generation while holding the claim. This keeps an
        // owner registered at generation N alive through ordinary generation-
        // bumping transitions without allowing a stale/replacement artifact to
        // be suppressed by a marker that only knows the run id.
        const consumedByAwaitedOwner = dispatchAwaitedRunCompletion(runId, completionEvent);
        // From this point a listener may have received the completion. Keep
        // the sidecar even if later cleanup fails because delivery outcome is
        // no longer knowable and replay would duplicate the notification.
        deliveryDecided = true;
        resetResultRetry(resultPath);
        if (!consumedByAwaitedOwner) {
          // Preserve the full artifact for the awaited owner. Detached notices
          // retain original indexes even if only one parallel child remains.
          const event =
            typeof pausedDecision === "object"
              ? {
                  ...completionEvent,
                  pausedChildCount: resultChildren.length,
                  pause: pausedDecision.pause,
                  telemetry: pausedDecision.telemetry ?? data.telemetry,
                  sessionFile: undefined,
                  summary: "Paused.",
                  results: pausedDecision.indexes.map((index) => completionEvent.results![index]),
                }
              : completionEvent;
          pi.events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, event);
        }
        try {
          fsApi.unlinkSync(resultPath);
        } catch (error) {
          // Delivery already happened. Keep the durable claim if cleanup is
          // uncertain so a later scan cannot emit the result twice. The first
          // failed unlink counts as the first bounded cleanup attempt.
          if (!isNotFoundError(error)) scheduleClaimCleanup(claim, "commit", 1);
        }
        try {
          if (!claim.commit()) scheduleClaimCleanup(claim, "commit");
        } catch {
          scheduleClaimCleanup(claim, "commit", 1);
        }
      } catch (error) {
        if (deliveryDecided) {
          console.error(
            `Failed to finish delivered subagent result '${resultPath}'; will retry cleanup:`,
            error,
          );
          scheduleClaimCleanup(claim, "commit");
          return;
        }
        if (isNotFoundError(error)) {
          resetResultRetry(resultPath);
          return;
        }
        if (getErrorCode(error)) {
          scheduleResultRetry(file, "process", error);
        } else {
          resetResultRetry(resultPath);
          console.error(`Failed to process subagent result file '${resultPath}':`, error);
        }
      }
    } finally {
      if (!deliveryDecided) {
        try {
          claim.release();
        } catch (error) {
          console.error(
            `Failed to release subagent result claim for '${resultPath}'; will retry:`,
            error,
          );
          scheduleClaimCleanup(claim, "release");
        }
      }
    }
  };

  state.resultFileCoalescer = createFileCoalescer((file) => {
    void handleResult(file);
  }, 50);

  const orphanClaimDiagnostics = new Set<string>();
  const reportOrphanClaimCleanupFailure = (claimPath: string, error: unknown): void => {
    if (orphanClaimDiagnostics.has(claimPath)) return;
    orphanClaimDiagnostics.add(claimPath);
    console.error(
      `Failed to remove orphan subagent result claim '${claimPath}'; manual recovery may be required:`,
      error,
    );
  };

  const readResultEntries = (): string[] | undefined => {
    try {
      return fsApi.readdirSync(resultsDir);
    } catch (error) {
      if (!isNotFoundError(error))
        console.error(`Failed to scan subagent result directory '${resultsDir}':`, error);
      return undefined;
    }
  };

  const cleanupOrphanClaims = (entries: string[]): void => {
    for (const file of entries) {
      if (stopped || !file.endsWith(".json.claim")) continue;
      const claimPath = path.join(resultsDir, file);
      const resultPath = path.join(resultsDir, file.slice(0, -".claim".length));
      let resultExists: boolean;
      try {
        resultExists = fsApi.existsSync(resultPath);
      } catch (error) {
        reportOrphanClaimCleanupFailure(claimPath, error);
        continue;
      }
      if (resultExists) continue;
      try {
        fsApi.unlinkSync(claimPath);
      } catch (error) {
        if (!isNotFoundError(error)) reportOrphanClaimCleanupFailure(claimPath, error);
      }
    }
  };

  const primeExistingResults = () => {
    if (stopped) return;
    const entries = readResultEntries();
    if (!entries) return;
    cleanupOrphanClaims(entries);
    entries
      .filter((file) => file.endsWith(".json"))
      .filter((file) => {
        const retry = resultRetryStates.get(path.resolve(path.join(resultsDir, file)));
        return retry === undefined || retry.attempts < RESULT_RETRY_MAX_ATTEMPTS || retry.ready;
      })
      .forEach((file) => state.resultFileCoalescer.schedule(file, 0));
  };

  const clearTransportHandle = () => {
    switch (transport.kind) {
      case "restart-wait":
        timers.clearTimeout(transport.timer);
        break;
      case "polling":
        timers.clearInterval(transport.timer);
        break;
      case "native-watch":
        transport.watcher.close();
        break;
      case "stopped":
        break;
    }
    state.watcher = null;
  };

  const transitionToStopped = () => {
    stopped = true;
    clearTransportHandle();
    transport = { kind: "stopped" };
  };

  const transitionToPolling = (reason: unknown) => {
    if (stopped || transport.kind === "polling") return;
    clearTransportHandle();
    console.error(
      `Subagent result watcher for '${resultsDir}' fell back to polling because native fs.watch is unavailable (${getErrorCode(reason) ?? "unknown error"}).`,
    );
    primeExistingResults();
    const timer = timers.setInterval(primeExistingResults, POLL_INTERVAL_MS);
    timer.unref?.();
    transport = { kind: "polling", timer };
  };

  const transitionToRestartWait = () => {
    if (stopped || transport.kind === "restart-wait" || transport.kind === "polling") return;
    clearTransportHandle();
    const timer = timers.setTimeout(() => {
      if (stopped || transport.kind !== "restart-wait" || transport.timer !== timer) return;
      transport = { kind: "stopped" };
      try {
        fsApi.mkdirSync(resultsDir, { recursive: true });
        startResultWatcher();
        // Results written while the watcher was down emit no events; rescan once
        // (existing dedupe prevents duplicate notifications).
        if (state.watcher) primeExistingResults();
      } catch (error) {
        if (shouldFallBackToPolling(error)) {
          transitionToPolling(error);
          return;
        }
        console.error(`Failed to restart subagent result watcher for '${resultsDir}':`, error);
        transitionToRestartWait();
      }
    }, WATCHER_RESTART_DELAY_MS);
    timer.unref?.();
    transport = { kind: "restart-wait", timer };
  };

  const startResultWatcher = () => {
    if (state.watcher) return;
    stopped = false;
    // Leaving restart-wait/polling (or stopped) for a fresh native attempt.
    clearTransportHandle();
    transport = { kind: "stopped" };
    const startupEntries = readResultEntries();
    if (startupEntries) cleanupOrphanClaims(startupEntries);
    try {
      const watchDir = resolveNativeWatchDir(fsApi, resultsDir);
      const watcher = fsApi.watch(watchDir, (ev, file) => {
        if (stopped || ev !== "rename" || !file) return;
        const fileName = file.toString();
        if (!fileName.endsWith(".json")) return;
        state.resultFileCoalescer.schedule(fileName);
      });
      state.watcher = watcher;
      transport = { kind: "native-watch", watcher };
      watcher.on("error", (error) => {
        // Ignore errors from a watcher that is no longer the active transport
        // (e.g. closed during a restart wait) so they cannot disturb the
        // current mode.
        if (transport.kind !== "native-watch" || transport.watcher !== watcher) return;
        if (shouldFallBackToPolling(error)) {
          transitionToPolling(error);
          return;
        }
        console.error(`Subagent result watcher failed for '${resultsDir}':`, error);
        transitionToRestartWait();
      });
      watcher.unref?.();
    } catch (error) {
      if (shouldFallBackToPolling(error)) {
        transitionToPolling(error);
        return;
      }
      console.error(`Failed to start subagent result watcher for '${resultsDir}':`, error);
      transitionToRestartWait();
    }
  };

  const stopResultWatcher = () => {
    transitionToStopped();
    for (const retry of resultRetryStates.values()) {
      if (retry.timer) timers.clearTimeout(retry.timer);
    }
    resultRetryStates.clear();
    resultRetryDiagnostics.clear();
    for (const { timer } of claimCleanupTimers.values()) timers.clearTimeout(timer);
    claimCleanupTimers.clear();
    state.resultFileCoalescer.clear();
    // Keep project-reference timers alive across extension reloads. The
    // process-private registry intentionally survives reload, and clearing a
    // fallback result timer here would retain that reference indefinitely.
  };

  return { startResultWatcher, primeExistingResults, stopResultWatcher };
}
