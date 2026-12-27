import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
  TlhEffectiveActivitySnapshot,
  TlhEffectiveActivityTracker,
} from "./activity-tracker.js";
import { wrapTmuxPassthrough } from "../shared/tmux-passthrough.js";

const HERDR_SOURCE = "herdr:tlh";
const HERDR_AGENT = "pi";
const HERDR_METADATA_SOURCE = "user:tlh-display";
const HERDR_DISPLAY_AGENT = "tlh";
const CMUX_STATUS_KEY = "tlh";
const DEFAULT_IDLE_DEBOUNCE_MS = 250;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20000;
const MIN_HEARTBEAT_INTERVAL_MS = 1000;
const MAX_HEARTBEAT_INTERVAL_MS = 2_147_483_647;
const HERDR_SOCKET_ATTEMPT_TIMEOUTS_MS = [500, 1500] as const;
const HERDR_RESUME_WRAPPER_FALLBACK = "tlh";
// Herdr's own resume_argv bounds; exceeding either rejects the whole report.
const HERDR_MAX_RESUME_ARGV_ARGS = 64;
const HERDR_MAX_RESUME_ARGV_BYTES = 8192;
const HERDR_PLAIN_COMMAND_NAME = /^[A-Za-z0-9_.-]+$/;

type TimeoutHandle = ReturnType<typeof setTimeout>;

type TimerApi = {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
};

type HerdrProtocolState = "working" | "blocked" | "idle";
type CmuxStatusState = "working" | "waiting" | "idle";
type ProgramStatusState =
  | "working"
  | "blocked"
  | "blocked:permission"
  | "blocked:question"
  | "done"
  | "idle"
  | "error";
/** Resolved root OSC 7501 report: state plus the optional msg; deduped on all fields. */
type ProgramStatusChild = { id: string; title?: string };
type ProgramStatusResolved = {
  state: ProgramStatusState;
  msg?: string;
  /** Child records for active background subagents (sorted by id, capped). */
  children?: ProgramStatusChild[];
};
type ActivityReportState =
  | HerdrProtocolState
  | CmuxStatusState
  | ProgramStatusState
  | ProgramStatusResolved;
type StateSender<State extends ActivityReportState> = (state: State) => Promise<void>;
type StateResolver<State extends ActivityReportState> = (
  snapshot: TlhEffectiveActivitySnapshot,
) => State;
type TerminalSender = () => Promise<void>;

type QueuedStateReporter = Pick<
  TlhActivityReporter,
  "handleSnapshot" | "handleSessionShutdown" | "dispose"
> & {
  enqueueAfterDrain(sendTerminal: TerminalSender): void;
};

type TlhActivityReporter = {
  handleSessionStart(ctx: Pick<ExtensionContext, "mode" | "sessionManager">): void;
  handleSnapshot(snapshot: TlhEffectiveActivitySnapshot): void;
  handleSessionShutdown(): void;
  /** Called when session metadata changes (e.g. a /name rename). Optional; cmux/noop reporters may omit it. */
  handleSessionInfoChanged?(ctx: Pick<ExtensionContext, "sessionManager">): void;
  dispose(): void;
};

type TlhActivityReporterOptions = {
  idleDebounceMs?: number;
  timers?: Partial<TimerApi>;
};

type HerdrRequestSender = (request: unknown) => Promise<void>;
type HerdrSocket = Pick<
  ReturnType<typeof createConnection>,
  "on" | "removeListener" | "write" | "destroy"
>;
type HerdrSocketFactory = (path: string) => HerdrSocket;

type HerdrActivityReporterOptions = TlhActivityReporterOptions & {
  env?: NodeJS.ProcessEnv;
  sendRequest?: HerdrRequestSender;
  now?: () => number;
  agentDir?: string;
  createSocket?: HerdrSocketFactory;
};

type CommandRunner = (command: string, args: readonly string[]) => Promise<void>;

type CmuxActivityReporterOptions = TlhActivityReporterOptions & {
  env?: NodeJS.ProcessEnv;
  runner?: CommandRunner;
  cmuxBin?: string;
};

type ProgramStatusOutputWriter = {
  write(data: string): void | boolean;
  readonly isTTY?: boolean;
};

type ProgramStatusActivityReporterOptions = TlhActivityReporterOptions & {
  env?: NodeJS.ProcessEnv;
  output?: ProgramStatusOutputWriter;
};

type ActivitySessionRef = {
  agentSessionId?: string;
  agentSessionPath?: string;
};

function parseDurationEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseHeartbeatIntervalEnv(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.HERDR_TLH_HEARTBEAT_MS;
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_HEARTBEAT_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_HEARTBEAT_INTERVAL_MS;
  if (parsed === 0) return undefined;
  return parsed >= MIN_HEARTBEAT_INTERVAL_MS && parsed <= MAX_HEARTBEAT_INTERVAL_MS
    ? parsed
    : DEFAULT_HEARTBEAT_INTERVAL_MS;
}

function createNoopReporter(): TlhActivityReporter {
  return {
    handleSessionStart() {},
    handleSnapshot() {},
    handleSessionShutdown() {},
    dispose() {},
  };
}

function createQueuedStateReporter<State extends ActivityReportState>(
  sendState: StateSender<State>,
  resolveState: StateResolver<State>,
  options: TlhActivityReporterOptions = {},
  onStateCommitted?: (state: State) => void,
  hooks: { isWorking?: (state: State) => boolean; equals?: (a: State, b: State) => boolean } = {},
): QueuedStateReporter {
  const isWorking = hooks.isWorking ?? ((state: State) => (state as unknown) === "working");
  const equals = hooks.equals ?? ((a: State, b: State) => a === b);
  const timers: TimerApi = {
    setTimeout: options.timers?.setTimeout ?? setTimeout,
    clearTimeout: options.timers?.clearTimeout ?? clearTimeout,
  };
  const idleDebounceMs = options.idleDebounceMs ?? DEFAULT_IDLE_DEBOUNCE_MS;
  let idleTimer: TimeoutHandle | undefined;
  let sendInFlight = false;
  let queuedState: State | undefined;
  let lastQueuedState: State | undefined;
  let terminalSender: TerminalSender | undefined;
  let terminalQueued = false;
  let terminalSent = false;
  let disposed = false;

  const clearIdleTimer = (): void => {
    if (!idleTimer) return;
    timers.clearTimeout(idleTimer);
    idleTimer = undefined;
  };

  const queueState = (state: State): void => {
    if (disposed || terminalQueued || terminalSent) return;
    if (lastQueuedState !== undefined && equals(lastQueuedState, state)) return;
    queuedState = state;
    lastQueuedState = state;
    onStateCommitted?.(state);
    if (!sendInFlight) {
      void drainQueue();
    }
  };

  const drainQueue = async (): Promise<void> => {
    if (sendInFlight || (disposed && !terminalQueued)) return;
    sendInFlight = true;
    try {
      while ((!disposed && queuedState !== undefined) || terminalQueued) {
        if (!disposed && queuedState !== undefined) {
          const nextState = queuedState;
          queuedState = undefined;
          try {
            await sendState(nextState);
          } catch {
            // Reporter failures must never block or crash TLH.
          }
          continue;
        }
        const sendTerminal = terminalSender;
        terminalSender = undefined;
        terminalQueued = false;
        terminalSent = true;
        try {
          await sendTerminal?.();
        } catch {
          // Reporter failures must never block or crash TLH.
        }
      }
    } finally {
      sendInFlight = false;
      if ((!disposed && queuedState !== undefined) || terminalQueued) {
        void drainQueue();
      }
    }
  };

  return {
    handleSnapshot(snapshot) {
      if (disposed || terminalQueued || terminalSent) return;
      const nextState = resolveState(snapshot);
      if (isWorking(nextState)) {
        clearIdleTimer();
        queueState(nextState);
        return;
      }
      clearIdleTimer();
      idleTimer = timers.setTimeout(() => {
        idleTimer = undefined;
        queueState(nextState);
      }, idleDebounceMs);
      (idleTimer as { unref?: () => void }).unref?.();
    },
    handleSessionShutdown() {
      clearIdleTimer();
    },
    enqueueAfterDrain(sendTerminal) {
      if (disposed || terminalQueued || terminalSent) return;
      terminalSender = sendTerminal;
      terminalQueued = true;
      void drainQueue();
    },
    dispose() {
      disposed = true;
      clearIdleTimer();
      queuedState = undefined;
      // A terminal sender queued by handleSessionShutdown must still drain after
      // disposal; otherwise an in-flight cmux status can finish after clear-status.
      void drainQueue();
    },
  };
}

function readSessionRef(ctx: Pick<ExtensionContext, "sessionManager">): ActivitySessionRef {
  let agentSessionPath: string | undefined;
  let agentSessionId: string | undefined;
  try {
    const candidatePath = ctx.sessionManager.getSessionFile();
    agentSessionPath =
      typeof candidatePath === "string" && candidatePath.startsWith("/")
        ? candidatePath
        : undefined;
  } catch {
    agentSessionPath = undefined;
  }
  try {
    const candidateId = ctx.sessionManager.getSessionId();
    agentSessionId =
      typeof candidateId === "string" && candidateId.length > 0 ? candidateId : undefined;
  } catch {
    agentSessionId = undefined;
  }
  return { agentSessionId, agentSessionPath };
}

function readSessionName(ctx: Pick<ExtensionContext, "sessionManager">): string | undefined {
  try {
    const name = ctx.sessionManager.getSessionName();
    if (typeof name !== "string") return undefined;
    const trimmed = name.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function withSessionRef(
  params: Record<string, unknown>,
  sessionRef: ActivitySessionRef,
): Record<string, unknown> {
  if (sessionRef.agentSessionPath) {
    return { ...params, agent_session_path: sessionRef.agentSessionPath };
  }
  if (sessionRef.agentSessionId) {
    return { ...params, agent_session_id: sessionRef.agentSessionId };
  }
  return params;
}

function createHerdrSocketAttempt(
  socketPath: string,
  request: unknown,
  timeoutMs: number,
  options: {
    createSocket?: HerdrSocketFactory;
    timers?: Partial<TimerApi>;
  },
): Promise<boolean> {
  const timers: TimerApi = {
    setTimeout: options.timers?.setTimeout ?? setTimeout,
    clearTimeout: options.timers?.clearTimeout ?? clearTimeout,
  };
  const payload = `${JSON.stringify(request)}\n`;
  const createSocket = options.createSocket ?? ((path: string) => createConnection(path));
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let socket: HerdrSocket | undefined;
    let timeout: TimeoutHandle | undefined;
    const finish = (delivered: boolean) => {
      if (settled) return;
      settled = true;
      if (timeout) {
        timers.clearTimeout(timeout);
        timeout = undefined;
      }
      socket?.removeListener?.("error", handleError);
      socket?.removeListener?.("connect", handleConnect);
      socket?.removeListener?.("data", handleData);
      socket?.removeListener?.("end", handleEnd);
      try {
        socket?.destroy();
      } catch {
        // Ignore teardown failures.
      }
      resolve(delivered);
    };
    const handleError = () => finish(false);
    const handleConnect = () => {
      try {
        socket?.write(payload);
      } catch {
        finish(false);
      }
    };
    const handleData = () => finish(true);
    const handleEnd = () => finish(false);
    try {
      socket = createSocket(socketPath);
    } catch {
      finish(false);
      return;
    }
    socket.on("error", handleError);
    socket.on("connect", handleConnect);
    socket.on("data", handleData);
    socket.on("end", handleEnd);
    timeout = timers.setTimeout(() => finish(false), timeoutMs);
    (timeout as { unref?: () => void }).unref?.();
  });
}

function defaultHerdrRequestSender(
  env: NodeJS.ProcessEnv,
  options: Pick<HerdrActivityReporterOptions, "createSocket" | "timers"> = {},
): HerdrRequestSender {
  return async (request) => {
    const socketPath = env.HERDR_SOCKET_PATH;
    if (!socketPath) return;
    for (const timeoutMs of HERDR_SOCKET_ATTEMPT_TIMEOUTS_MS) {
      const delivered = await createHerdrSocketAttempt(socketPath, request, timeoutMs, options);
      if (delivered) {
        return;
      }
    }
    // Exhausted retries resolve by design: this reporter is best-effort, and
    // heartbeats can recover delivery when the socket returns.
  };
}

/**
 * Herdr restore types the recorded command into the pane's fresh login shell,
 * so the launcher must be a bare command name rather than a path. The name
 * must also pass [`isValidHerdrResumeArgv`] on its own, since Herdr rejects the
 * whole report when any argument is unusable (for example an oversized name).
 */
function resolveRuntimeWrapperName(env: NodeJS.ProcessEnv): string {
  const candidate = env.TLH_RUNTIME_WRAPPER_NAME;
  if (typeof candidate === "string" && isValidHerdrResumeArgv([candidate])) {
    return candidate;
  }
  return HERDR_RESUME_WRAPPER_FALLBACK;
}

/** Rust's `char::is_control` (Unicode category Cc): the C0 and C1 ranges. */
function hasControlChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Mirrors Herdr's `validate_resume_argv`: a rejected command fails the whole
 * pane.report_agent call, so validate locally before opting into the feature.
 */
function isValidHerdrResumeArgv(argv: readonly string[]): boolean {
  const command = argv[0];
  if (command === undefined) return false;
  if (argv.length > HERDR_MAX_RESUME_ARGV_ARGS) return false;
  let totalBytes = 0;
  for (const arg of argv) {
    if (hasControlChar(arg) || arg.includes("'")) return false;
    totalBytes += Buffer.byteLength(arg, "utf8");
  }
  if (totalBytes > HERDR_MAX_RESUME_ARGV_BYTES) return false;
  return command.length > 0 && !command.startsWith("-") && HERDR_PLAIN_COMMAND_NAME.test(command);
}

/**
 * Herdr only accepts native session refs from official (source, agent) pairs
 * such as (herdr:pi, pi), so a session ref reported by herdr:tlh is dropped.
 * `resume_argv` is the supported third-party path: Herdr persists the command
 * while the reporting source holds the pane and types it into a fresh login
 * shell when it restores the pane. An unusable session path still reports the
 * bare wrapper, because Herdr keeps the previously recorded command when
 * `resume_argv` is omitted (leaving a stale session behind) and rejects the
 * whole state report when the argv is invalid.
 */
function buildResumeArgv(wrapperName: string, sessionPath: string | undefined): string[] {
  if (sessionPath === undefined) return [wrapperName];
  const argv = [wrapperName, "--session", sessionPath];
  return isValidHerdrResumeArgv(argv) ? argv : [wrapperName];
}

export function createHerdrActivityReporter(
  options: HerdrActivityReporterOptions = {},
): TlhActivityReporter {
  const env = options.env ?? process.env;
  const paneId = env.HERDR_PANE_ID;
  if (!paneId || !env.HERDR_SOCKET_PATH) {
    return createNoopReporter();
  }
  if (env.HERDR_ENV !== undefined && env.HERDR_ENV !== "1") {
    return createNoopReporter();
  }
  const agentDir = options.agentDir ?? env.PI_CODING_AGENT_DIR;
  if (agentDir && existsSync(join(agentDir, "extensions", "herdr-agent-state.ts"))) {
    return createNoopReporter();
  }
  const sendRequest = options.sendRequest ?? defaultHerdrRequestSender(env, options);
  const now = options.now ?? Date.now;
  const wrapperName = resolveRuntimeWrapperName(env);
  let reportSeq = now() * 1000;
  let sessionRef: ActivitySessionRef = {};
  let resumeArgv: string[] = [wrapperName];
  let rootSession = false;
  let disposed = false;

  const heartbeatIntervalMs = parseHeartbeatIntervalEnv(env);
  const heartbeatTimers: TimerApi = {
    setTimeout: options.timers?.setTimeout ?? setTimeout,
    clearTimeout: options.timers?.clearTimeout ?? clearTimeout,
  };
  let desiredState: HerdrProtocolState | undefined;
  let lastReportedState: HerdrProtocolState | undefined;
  let heartbeatTimer: TimeoutHandle | undefined;
  let heartbeatStopped = false;
  let heartbeatStarted = false;
  let displayMetadataPending = false;
  let displayMetadataInFlight = false;
  let displayMetadataDirty = false;
  let currentSessionTitle: string | undefined;
  let outboundChain: Promise<void> = Promise.resolve();

  const nextReportSeq = (): number => {
    // Anchor each seq to current time so a long-running session can reclaim
    // authority over a competing reporter that ran while this session was idle.
    // Herdr v0.9.1 silently drops reports whose seq <= last accepted seq for
    // the same source/pane. Without the time anchor, a newer competing process
    // (e.g. a test runner) permanently outranks this session after its first
    // report. Math.max preserves strict monotonicity even when now() stalls.
    reportSeq = Math.max(reportSeq + 1, now() * 1000);
    return reportSeq;
  };

  // State and heartbeat deliveries share this chain. Sequence numbers are
  // allocated by each task only when it reaches the front of the chain.
  const enqueueOutbound = (task: () => Promise<void>): Promise<void> => {
    const delivery = outboundChain.then(task);
    outboundChain = delivery.catch(() => {});
    return delivery;
  };

  const sendStateCore = async (state: HerdrProtocolState): Promise<void> => {
    await sendRequest({
      id: `${HERDR_SOURCE}:${now()}:${Math.random().toString(36).slice(2)}`,
      method: "pane.report_agent",
      params: withSessionRef(
        {
          pane_id: paneId,
          source: HERDR_SOURCE,
          agent: HERDR_AGENT,
          state,
          seq: nextReportSeq(),
          resume_argv: resumeArgv,
        },
        sessionRef,
      ),
    });
  };

  const sendDisplayMetadata = async (): Promise<void> => {
    // Capture the title at send time so the correct value is sent even if
    // a rename arrives while this async call is queued behind other work.
    const titleParam: Record<string, unknown> =
      currentSessionTitle !== undefined ? { title: currentSessionTitle } : { clear_title: true };
    try {
      await sendRequest({
        id: `${HERDR_METADATA_SOURCE}:${now()}:${Math.random().toString(36).slice(2)}`,
        method: "pane.report_metadata",
        params: {
          pane_id: paneId,
          source: HERDR_METADATA_SOURCE,
          agent: HERDR_AGENT,
          applies_to_source: HERDR_SOURCE,
          display_agent: HERDR_DISPLAY_AGENT,
          ...titleParam,
        },
      });
    } catch {
      // Heartbeats retry metadata after transient startup/server failures.
    }
  };

  const retryDisplayMetadata = (): void => {
    if (!displayMetadataPending || displayMetadataInFlight || !rootSession || disposed) return;
    displayMetadataInFlight = true;
    displayMetadataDirty = false;
    void sendDisplayMetadata().finally(() => {
      displayMetadataInFlight = false;
      // If a rename arrived while the send was in flight, resend immediately
      // with the latest title rather than waiting for the next heartbeat.
      if (displayMetadataDirty && rootSession && !disposed) {
        retryDisplayMetadata();
      }
    });
  };

  const stopHeartbeat = (): void => {
    heartbeatStopped = true;
    if (heartbeatTimer) {
      heartbeatTimers.clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const scheduleHeartbeat = (): void => {
    if (heartbeatIntervalMs === undefined || heartbeatStopped || !rootSession || disposed) return;
    heartbeatTimer = heartbeatTimers.setTimeout(() => {
      heartbeatTimer = undefined;
      if (heartbeatStopped || !rootSession || disposed) return;
      const heartbeatDelivery = enqueueOutbound(async () => {
        // Shutdown/dispose may happen while this heartbeat waits behind an
        // earlier delivery; do not send after the session has ended.
        if (heartbeatStopped || !rootSession || disposed) return;
        // Read desiredState here, not when the timer fires, so a queued
        // heartbeat cannot replay a stale state after a newer snapshot.
        const state = desiredState ?? lastReportedState;
        if (state !== undefined) {
          await sendStateCore(state);
          lastReportedState = state;
        }
        // Metadata is retried from the established heartbeat lifecycle, but
        // is intentionally fire-and-forget so a metadata outage cannot delay
        // or reorder the activity state writer.
        retryDisplayMetadata();
      });
      // A heartbeat failure must not break the outbound chain; schedule the
      // next recovery attempt only after this delivery settles.
      void heartbeatDelivery
        .catch(() => undefined)
        .finally(() => {
          if (!heartbeatStopped && rootSession && !disposed) scheduleHeartbeat();
        });
    }, heartbeatIntervalMs);
    (heartbeatTimer as { unref?: () => void }).unref?.();
  };

  const commitStateReport = async (state: HerdrProtocolState): Promise<void> => {
    await sendStateCore(state);
    lastReportedState = state;
    if (!heartbeatStarted) {
      heartbeatStarted = true;
      // The default sender resolves after exhausted socket retries on
      // purpose, so this still starts best-effort recovery heartbeats.
      scheduleHeartbeat();
    }
  };

  const sendState: StateSender<HerdrProtocolState> = (_state) => {
    return enqueueOutbound(async () => {
      if (!rootSession || disposed) return;
      // Resolve the latest committed state when the outbound task reaches the
      // front of the chain; an earlier queued transition must not replay stale
      // idle or blocked after a newer working snapshot.
      const state = desiredState;
      if (state === undefined) return;
      await commitStateReport(state);
    });
  };

  // A session change must reach Herdr promptly even when the activity state did
  // not change (the queued reporter dedupes identical states) and even when
  // heartbeats are disabled with HERDR_TLH_HEARTBEAT_MS=0. Reusing the
  // serialized outbound queue keeps seq monotonic and the send order intact.
  const reportCurrentStateOnSessionChange = (): void => {
    if (desiredState === undefined && lastReportedState === undefined) return;
    void enqueueOutbound(async () => {
      if (!rootSession || disposed) return;
      const state = desiredState ?? lastReportedState;
      if (state === undefined) return;
      await commitStateReport(state);
    }).catch(() => undefined);
  };

  const queuedReporter = createQueuedStateReporter(
    sendState,
    (snapshot): HerdrProtocolState =>
      snapshot.inProgress ? "working" : snapshot.waitingForUser ? "blocked" : "idle",
    {
      idleDebounceMs:
        options.idleDebounceMs ??
        parseDurationEnv(env, "HERDR_TLH_IDLE_DEBOUNCE_MS", DEFAULT_IDLE_DEBOUNCE_MS),
      timers: options.timers,
    },
    (state) => {
      // This callback runs only when the queued reporter commits a transition,
      // so idle remains debounced while outbound tasks can read the latest state.
      desiredState = state;
    },
  );

  return {
    handleSessionStart(ctx) {
      if (disposed || ctx.mode !== "tui") {
        rootSession = false;
        displayMetadataPending = false;
        return;
      }
      rootSession = true;
      sessionRef = readSessionRef(ctx);
      currentSessionTitle = readSessionName(ctx);
      // New, resume, fork, and reload all enter here: refresh the restore
      // command for whichever session now owns this pane. It rides on the
      // activity reports, so Herdr sees it with the pane's next state report.
      resumeArgv = buildResumeArgv(wrapperName, sessionRef.agentSessionPath);
      reportCurrentStateOnSessionChange();
      // Keep presentation metadata on its own source so HERDR_SOURCE remains
      // exclusively responsible for the pane's lifecycle authority. It does
      // not require a session ref: pane metadata is keyed by pane/source.
      // Keep it pending for this session so every heartbeat reasserts the
      // display name if Herdr restarts after the initial report.
      displayMetadataPending = true;
      // Mark dirty so a still-in-flight metadata send's finally() handler
      // re-sends with this session's title instead of leaving a stale one until
      // the next heartbeat. Defensive only: Pi creates fresh extension
      // instances per session replacement/reload, and disposed reporters are
      // not reused.
      displayMetadataDirty = true;
      retryDisplayMetadata();
    },
    handleSnapshot(snapshot) {
      if (!rootSession || disposed) return;
      queuedReporter.handleSnapshot(snapshot);
    },
    handleSessionInfoChanged(ctx) {
      if (!rootSession || disposed) return;
      const name = readSessionName(ctx);
      if (name === currentSessionTitle) return;
      currentSessionTitle = name;
      if (displayMetadataInFlight) {
        // Mark dirty so the pending in-flight send triggers a follow-up
        // rather than having the stale title take effect.
        displayMetadataDirty = true;
        return;
      }
      displayMetadataPending = true;
      retryDisplayMetadata();
    },
    handleSessionShutdown() {
      if (!rootSession) return;
      rootSession = false;
      displayMetadataPending = false;
      displayMetadataDirty = false;
      stopHeartbeat();
      queuedReporter.handleSessionShutdown();
      // No pane.release_agent: herdr v0.8.0 (commit e608a751) made pane
      // ownership release process-owned on confirmed agent exit. Sending
      // an explicit release here clears the pane's hook authority
      // mid-session, causing the pane to show idle while the architect
      // is still working. Do not re-add this call.
    },
    dispose() {
      disposed = true;
      rootSession = false;
      displayMetadataPending = false;
      displayMetadataDirty = false;
      stopHeartbeat();
      queuedReporter.dispose();
    },
  };
}

function defaultCommandRunner(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      child = spawn(command, [...args], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      finish();
      return;
    }
    child.on("error", finish);
    child.on("close", finish);
  });
}

function cmuxStatusValue(snapshot: TlhEffectiveActivitySnapshot): CmuxStatusState {
  if (snapshot.inProgress) return "working";
  if (snapshot.waitingForUser) return "waiting";
  return "idle";
}

function sanitizeCmuxStatusKeySegment(value: string): string | undefined {
  const sanitized = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized.length > 0 ? sanitized : undefined;
}

function getCmuxStatusKey(
  env: NodeJS.ProcessEnv,
  ctx: Pick<ExtensionContext, "sessionManager">,
): string {
  const surfaceSegment =
    typeof env.CMUX_SURFACE_ID === "string"
      ? sanitizeCmuxStatusKeySegment(env.CMUX_SURFACE_ID)
      : undefined;
  if (surfaceSegment) {
    return `${CMUX_STATUS_KEY}-${surfaceSegment}`;
  }
  try {
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionSegment =
      typeof sessionId === "string" ? sanitizeCmuxStatusKeySegment(sessionId) : undefined;
    if (sessionSegment) {
      return `${CMUX_STATUS_KEY}-${sessionSegment}`;
    }
  } catch {
    // Ignore session id lookup failures and fall back to the global key.
  }
  return CMUX_STATUS_KEY;
}

export function createCmuxActivityReporter(
  options: CmuxActivityReporterOptions = {},
): TlhActivityReporter {
  const env = options.env ?? process.env;
  if (!env.CMUX_WORKSPACE_ID) {
    return createNoopReporter();
  }
  const cmuxBin =
    options.cmuxBin ?? env.CMUX_PI_CMUX_BIN ?? env.CMUX_BUNDLED_CLI_PATH ?? env.CMUX_BIN ?? "cmux";
  const runner = options.runner ?? defaultCommandRunner;
  let rootSession = false;
  let statusKey = CMUX_STATUS_KEY;
  const sendState: StateSender<CmuxStatusState> = async (state) => {
    if (state === "idle") {
      await runner(cmuxBin, ["clear-status", statusKey]);
      return;
    }
    // cmux status values are display labels, so it can expose a distinct
    // waiting state while Herdr uses its own blocked protocol state.
    await runner(cmuxBin, ["set-status", statusKey, state]);
  };
  const queuedReporter = createQueuedStateReporter(sendState, cmuxStatusValue, options);
  return {
    handleSessionStart(ctx) {
      rootSession = ctx.mode === "tui";
      if (!rootSession) return;
      statusKey = getCmuxStatusKey(env, ctx);
    },
    handleSnapshot(snapshot) {
      if (!rootSession) return;
      queuedReporter.handleSnapshot(snapshot);
    },
    handleSessionShutdown() {
      if (!rootSession) return;
      rootSession = false;
      queuedReporter.handleSessionShutdown();
      const finalStatusKey = statusKey;
      queuedReporter.enqueueAfterDrain(() => runner(cmuxBin, ["clear-status", finalStatusKey]));
    },
    dispose() {
      if (rootSession) {
        rootSession = false;
        queuedReporter.handleSessionShutdown();
        const finalStatusKey = statusKey;
        queuedReporter.enqueueAfterDrain(() => runner(cmuxBin, ["clear-status", finalStatusKey]));
      }
      queuedReporter.dispose();
    },
  };
}

// OSC 7501 Program Status Protocol reporter.
// Spec: https://www.superlogical.com/rex/docs/build/program-status
// TODO #747: retire Herdr/cmux reporters once consumers read OSC 7501.
// See #748 for Pi native OSC 7501 root-record ownership; the tlh wrapper sets
// PI_PROGRAM_STATUS=0 to suppress Pi's built-in emitter — do not consult that
// variable here.

/**
 * Maps a UIPromptKind to the appropriate blocked ProgramStatusState variant.
 * confirm → "blocked:permission"; select/input/editor/custom → "blocked:question";
 * missing/unknown → "blocked" (no kind segment).
 * Encoding kind in the state string ensures the queued-reporter deduplication
 * correctly detects kind changes within a blocked sequence.
 */
function resolveBlockedProgramStatusState(
  kind: string | undefined,
): Extract<ProgramStatusState, "blocked" | `blocked:${string}`> {
  if (kind === "confirm") return "blocked:permission";
  if (kind === "select" || kind === "input" || kind === "editor" || kind === "custom")
    return "blocked:question";
  return "blocked";
}

const PROGRAM_STATUS_ID_SEGMENT = /^[A-Za-z0-9_.+-]{1,32}$/;
const PROGRAM_STATUS_MAX_ID_BYTES = 128;
const PROGRAM_STATUS_MAX_ID_LEVELS = 8;
const PROGRAM_STATUS_MAX_MSG_BYTES = 2048;
const PROGRAM_STATUS_MAX_TITLE_BYTES = 192;

/** Fields of one OSC 7501 report. `kind` is only emitted for `blocked`; `app` is root-only. */
export type ProgramStatusReport = {
  state: "working" | "blocked" | "done" | "idle" | "error" | "clear";
  id?: string;
  app?: string;
  kind?: "permission" | "question";
  title?: string;
  msg?: string;
};

/** True when `id` matches the OSC 7501 id grammar (<=8 `/`-separated segments, <=128 bytes). */
export function isValidProgramStatusId(id: string): boolean {
  if (Buffer.byteLength(id, "utf8") > PROGRAM_STATUS_MAX_ID_BYTES) return false;
  const segments = id.split("/");
  return (
    segments.length <= PROGRAM_STATUS_MAX_ID_LEVELS &&
    segments.every((segment) => PROGRAM_STATUS_ID_SEGMENT.test(segment))
  );
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/** Replaces each run of C0 (U+0000-001F) / C1 (U+007F-009F) control characters with one space. */
function replaceControlCharacters(text: string): string {
  let out = "";
  let inRun = false;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    if (isControl) {
      if (!inRun) out += " ";
    } else {
      out += char;
    }
    inRun = isControl;
  }
  return out;
}

function encodeProgramStatusText(text: string | undefined, maxBytes: number): string | undefined {
  if (text === undefined) return undefined;
  const cleaned = truncateUtf8(replaceControlCharacters(text).trim(), maxBytes).trim();
  return cleaned.length > 0 ? Buffer.from(cleaned, "utf8").toString("base64") : undefined;
}

/**
 * Encodes one OSC 7501 report terminated by ST. Returns undefined when `id` is
 * present but invalid: an invalid id must never be emitted, and must not fall
 * back to the root record.
 */
export function formatProgramStatusReport(report: ProgramStatusReport): string | undefined {
  if (report.id !== undefined && !isValidProgramStatusId(report.id)) return undefined;
  const pairs = [`state=${report.state}`];
  if (report.id !== undefined) pairs.push(`id=${report.id}`);
  if (
    report.id === undefined &&
    report.app !== undefined &&
    PROGRAM_STATUS_ID_SEGMENT.test(report.app)
  ) {
    pairs.push(`app=${report.app}`);
  }
  if (report.state === "blocked" && report.kind) pairs.push(`kind=${report.kind}`);
  const title = encodeProgramStatusText(report.title, PROGRAM_STATUS_MAX_TITLE_BYTES);
  if (title) pairs.push(`title=${title}`);
  const msg = encodeProgramStatusText(report.msg, PROGRAM_STATUS_MAX_MSG_BYTES);
  if (msg) pairs.push(`msg=${msg}`);
  return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

function formatProgramStatusSequence(resolved: ProgramStatusResolved | "clear"): string {
  if (resolved === "clear") return formatProgramStatusReport({ state: "clear" }) as string;
  const { state, msg } = resolved;
  const report: ProgramStatusReport =
    state === "blocked:permission"
      ? { state: "blocked", app: "tlh", kind: "permission" }
      : state === "blocked:question"
        ? { state: "blocked", app: "tlh", kind: "question" }
        : { state, app: "tlh" };
  if (msg !== undefined) report.msg = msg;
  return formatProgramStatusReport(report) as string;
}

const PROGRAM_STATUS_MAX_CHILDREN = 32;

/** Maps an async run id to a valid child id, or undefined when it cannot be made valid. */
function programStatusChildId(runId: string): string | undefined {
  const segment = runId.replace(/[^A-Za-z0-9_.+-]/g, "-").slice(0, 32);
  if (segment.length === 0) return undefined;
  const id = `subagent/${segment}`;
  return isValidProgramStatusId(id) ? id : undefined;
}

/** Child records for active detached jobs; never includes task text, only agent names. */
function resolveChildren(snapshot: TlhEffectiveActivitySnapshot): ProgramStatusChild[] {
  const children = new Map<string, ProgramStatusChild>();
  const awaited = new Set(snapshot.awaitedAsyncJobIds);
  for (const runId of [...snapshot.activeAsyncJobIds].sort()) {
    if (children.size >= PROGRAM_STATUS_MAX_CHILDREN) break;
    if (awaited.has(runId)) continue;
    const id = programStatusChildId(runId);
    if (id === undefined || children.has(id)) continue;
    const names = snapshot.activeAsyncJobAgents?.[runId];
    children.set(id, names && names.length > 0 ? { id, title: names.join("+") } : { id });
  }
  return [...children.values()];
}

function childrenKey(resolved: ProgramStatusResolved): string {
  return JSON.stringify(resolved.children ?? []);
}

export function createProgramStatusActivityReporter(
  options: ProgramStatusActivityReporterOptions = {},
): TlhActivityReporter {
  const env = options.env ?? process.env;
  if (env.TLH_PROGRAM_STATUS === "0") {
    return createNoopReporter();
  }
  const output: ProgramStatusOutputWriter = options.output ?? process.stdout;
  if (!output.isTTY) {
    return createNoopReporter();
  }

  let rootSession = false;
  let sessionName: string | undefined;
  // Last root report written and the child records currently live in the
  // terminal, so root and per-id child reports dedupe independently.
  let lastWrittenRoot: Pick<ProgramStatusResolved, "state" | "msg"> | undefined;
  const emittedChildren = new Map<string, string | undefined>();
  let lastSnapshot: TlhEffectiveActivitySnapshot | undefined;

  const resolveBaseState = (snapshot: TlhEffectiveActivitySnapshot): ProgramStatusState => {
    // waitingForUser takes precedence over inProgress so that a blocking UI
    // prompt raised during a tool run reports "blocked" rather than "working".
    if (snapshot.waitingForUser) {
      return resolveBlockedProgramStatusState(snapshot.waitingForUserKind);
    }
    // runActive keeps the reporter in "working" across the gap between agent_end
    // and agent_settled (e.g. Pi retry delay), preventing a false "error" emission
    // before a retry completes. Retry grace additionally keeps inProgress true
    // for Herdr/cmux compatibility; either flag is sufficient here.
    if (snapshot.inProgress || snapshot.runActive) return "working";
    // Quiescent: derive state from the last run outcome.
    // lastRunOutcome is committed only at agent_settled, so this branch is only
    // reached once the run has fully settled (no pending retries or continuations).
    if (snapshot.lastRunOutcome === "aborted") return "idle";
    if (snapshot.lastRunOutcome === "error") return "error";
    if (snapshot.lastRunOutcome === "completed") return "done";
    return "idle"; // undefined = no run has settled yet this session
  };

  // msg never carries prompts, assistant output, or subagent task text: only the
  // session name, a prompt title, the first line of a run error, or fixed text.
  const resolveState = (snapshot: TlhEffectiveActivitySnapshot): ProgramStatusResolved => {
    const state = resolveBaseState(snapshot);
    let msg: string | undefined;
    if (state === "working") {
      if (snapshot.compacting) msg = "Compacting context";
      else if (snapshot.runActive || snapshot.primaryReasons.length > 0) msg = sessionName;
      else {
        // Count agents, not jobs: a parallel job counts once per agent name.
        let count = 0;
        const awaited = new Set(snapshot.awaitedAsyncJobIds);
        for (const runId of snapshot.activeAsyncJobIds) {
          if (awaited.has(runId)) continue;
          const names = snapshot.activeAsyncJobAgents?.[runId];
          count += names && names.length > 0 ? names.length : 1;
        }
        if (count > 0) msg = `${count} ${count === 1 ? "subagent" : "subagents"} running`;
      }
    } else if (state === "done") msg = sessionName;
    else if (state === "error") msg = snapshot.lastRunErrorLine;
    else if (state.startsWith("blocked")) msg = snapshot.waitingForUserTitle;
    const resolved: ProgramStatusResolved =
      msg !== undefined && msg.length > 0 ? { state, msg } : { state };
    const children = resolveChildren(snapshot);
    if (children.length > 0) resolved.children = children;
    return resolved;
  };

  const sendState: StateSender<ProgramStatusResolved> = async (resolved) => {
    try {
      // The root report is written first so child records always follow the
      // root change that accompanies them. Unchanged roots are not repeated.
      if (
        lastWrittenRoot === undefined ||
        lastWrittenRoot.state !== resolved.state ||
        lastWrittenRoot.msg !== resolved.msg
      ) {
        output.write(wrapTmuxPassthrough(formatProgramStatusSequence(resolved), env));
        lastWrittenRoot = { state: resolved.state, msg: resolved.msg };
      }
      const wanted = new Map<string, string | undefined>();
      for (const child of resolved.children ?? []) wanted.set(child.id, child.title);
      for (const id of emittedChildren.keys()) {
        if (wanted.has(id)) continue;
        emittedChildren.delete(id);
        const clear = formatProgramStatusReport({ state: "clear", id });
        if (clear !== undefined) output.write(wrapTmuxPassthrough(clear, env));
      }
      for (const [id, title] of wanted) {
        if (emittedChildren.has(id) && emittedChildren.get(id) === title) continue;
        const report = formatProgramStatusReport({ state: "working", id, title });
        if (report === undefined) continue;
        output.write(wrapTmuxPassthrough(report, env));
        emittedChildren.set(id, title);
      }
    } catch {
      // Write failures must never crash TLH.
    }
  };

  const sendClear = async (): Promise<void> => {
    lastWrittenRoot = undefined;
    emittedChildren.clear();
    try {
      output.write(wrapTmuxPassthrough(formatProgramStatusSequence("clear"), env));
    } catch {
      // Write failures must never crash TLH.
    }
  };

  const queuedReporter = createQueuedStateReporter(sendState, resolveState, options, undefined, {
    isWorking: (r) => r.state === "working",
    equals: (a, b) => a.state === b.state && a.msg === b.msg && childrenKey(a) === childrenKey(b),
  });

  return {
    handleSessionStart(ctx) {
      if (ctx.mode !== "tui") {
        rootSession = false;
        return;
      }
      rootSession = true;
      sessionName = readSessionName(ctx);
    },
    handleSnapshot(snapshot) {
      if (!rootSession) return;
      lastSnapshot = snapshot;
      queuedReporter.handleSnapshot(snapshot);
    },
    handleSessionInfoChanged(ctx) {
      if (!rootSession) return;
      sessionName = readSessionName(ctx);
      if (lastSnapshot) queuedReporter.handleSnapshot(lastSnapshot);
    },
    handleSessionShutdown() {
      if (!rootSession) return;
      rootSession = false;
      queuedReporter.handleSessionShutdown();
      queuedReporter.enqueueAfterDrain(sendClear);
    },
    dispose() {
      if (rootSession) {
        rootSession = false;
        queuedReporter.handleSessionShutdown();
        queuedReporter.enqueueAfterDrain(sendClear);
      }
      queuedReporter.dispose();
    },
  };
}

export function registerTlhActivityReporters(
  pi: Pick<ExtensionAPI, "on">,
  tracker: TlhEffectiveActivityTracker,
  options: {
    herdr?: HerdrActivityReporterOptions;
    cmux?: CmuxActivityReporterOptions;
    programStatus?: ProgramStatusActivityReporterOptions;
  } = {},
): void {
  const reporters = [
    createHerdrActivityReporter(options.herdr),
    createCmuxActivityReporter(options.cmux),
    createProgramStatusActivityReporter(options.programStatus),
  ];
  const unsubscribe = tracker.subscribe((snapshot) => {
    for (const reporter of reporters) {
      reporter.handleSnapshot(snapshot);
    }
  });
  pi.on("session_start", (_event, ctx) => {
    for (const reporter of reporters) {
      reporter.handleSessionStart(ctx);
    }
    const snapshot = tracker.getSnapshot();
    for (const reporter of reporters) {
      reporter.handleSnapshot(snapshot);
    }
  });
  pi.on("session_info_changed", (_event, ctx) => {
    for (const reporter of reporters) {
      reporter.handleSessionInfoChanged?.(ctx);
    }
  });
  pi.on("session_shutdown", () => {
    unsubscribe();
    for (const reporter of reporters) {
      reporter.handleSessionShutdown();
      reporter.dispose();
    }
  });
}
