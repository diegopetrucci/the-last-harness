import type { ActiveModel } from "./primary-agent-runtime-delegation.js";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  getAgentDir,
  parseArgs,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
  DEFAULT_PRIMARY_AGENT,
  PRIMARY_AGENT_CYCLE,
  PRIMARY_AGENT_SESSION_STATE_ENTRY,
  nextPrimaryAgentSelection,
  primaryAgentDefaultLabel,
  primaryAgentSelectionFromBranch,
  resolvePrimaryAgentConfig,
} from "../the-last-harness-primary-agent.mjs";
import {
  createPrimaryToolState,
  filterAvailableTools,
} from "../the-last-harness-primary-tools.mjs";
import {
  allowedSubagentsForExperimentalConfig,
  isEmbeddedSubagentTarget,
  registerTlhStartupMode,
  validateSubagentToolInput,
} from "../the-last-harness-subagent-safety.mjs";
import {
  buildTlhCommitAttributionPrompt,
  getTlhGitCommitAttributionBlockReason,
  resolveTlhCommitAttribution,
} from "./attribution.js";
import { formatHomePath, isRecord } from "./common.js";
import {
  clearPrimaryAgentModelOverrideByName,
  clearPrimaryAgentOverridesByName,
  isTlhPrimaryAgentSelection,
  getTlhDurableThinkingLevel,
  getTlhPrimaryEffortOverride,
  getTlhGlobalSettings,
  getTlhPrimaryAgentConfig,
  getTlhSubagentOverrides,
  resolvePrimaryAutoApplySetting,
  writeTlhPrimaryAgentDefault,
  writeTlhPrimaryAgentModelOverride,
} from "./primary-agent-runtime-settings.js";
import {
  applyOpenRouterModelToProjectTargets,
  applyProviderAwareModelsToNonProjectTargets,
  collectSubagentCallTargetsMatching,
  primaryToolAllowlist,
  rushDeveloperDelegationReason,
  rushResumeDelegationReason,
  rushSteerDelegationReason,
  subagentCallTargetsAgent,
} from "./primary-agent-runtime-delegation.js";
import {
  createTlhNoDeveloperPolicyRuntime,
  isTlhNoDeveloperSessionActive,
  noteSubagentToolExecutionEnd,
  noteSubagentToolExecutionStart,
  getTlhProjectAgentAccess,
  markEmbeddedOnlyToolCall,
} from "./project-agent-access.mjs";
import {
  SUBAGENT_ASYNC_COMPLETE_EVENT,
  dispatchPreflightBackoffMs,
  extractDispatchProviders,
  isHighConfidenceAuthSignatureInAttemptError,
  processSubagentRunDetails,
} from "./primary-agent-runtime-auth.js";
import {
  GNOSIS_PROMPT,
  PRIMARY_AGENT_CYCLE_SHORTCUT,
  THINKING_LEVELS,
  TLH_NAME,
  TLH_PACKAGE_NAME,
} from "./constants.js";
import {
  buildChildExperimentalPrompt,
  buildPrimaryExperimentalPrompt,
  isTlhExperimentalFeatureEnabled,
  NO_DEVELOPER_FEATURE,
} from "./experimental.js";
import { shouldAppendGnosisPrompt } from "./gnosis.js";
import { getRexSessionContext } from "./rex-context.js";
import {
  followsOpenrouterSession,
  formatProviderModelReference,
  listAgentModelDefaultReferences,
  resolveProviderThinking,
  selectProviderAwareAgentDefaults,
} from "./model-defaults.js";
import type { ProviderAuthHealthStore } from "./provider-auth-health.js";
import { getUnfilteredAvailableModels } from "./model-visibility.js";
import { isUsingSubscriptionLogin } from "./subscription-auth.js";
import {
  beginTlhModelSelectionPersistenceSession,
  claimTlhModelSelectionDefaults,
  endTlhModelSelectionPersistenceSession,
  installTlhModelSelectionPersistenceOverride,
  isTlhPersistedModelSelection,
  type TlhModelSelectionPersistenceSession,
  updateTlhModelSelectionPersistenceContext,
} from "./model-selection-scope.js";
import {
  getAvailableThinkingLevels,
  isThinkingLevel,
  setExtensionThinkingLevel,
} from "./thinking.js";
import {
  blockForcedSystemPrompt,
  setStructuredChildPromptRuntime,
} from "../shared/subagent-child-boundary.js";
import { SUBAGENT_CHILD_AGENT_ENV } from "../shared/subagent-child-env.js";
import type { ProjectAgentGuidanceInventory } from "../shared/project-agent-guidance.js";
import {
  buildChildSubagentSystemPrompt,
  buildTlhSystemPrompt,
  loadPrimaryAgents,
  loadSubagentMetadata,
} from "./prompts.js";
import { activateTlhTicketRuntime, activateTlhTicketSessionScope } from "./tickets.js";
import { isMeaningfulPrimaryOverride, recordOverrideBaseline } from "./model-effort-reconcile.js";
import { tlhSettingsPathForWrite } from "./profile-state.js";
import {
  createTlhPrimaryAgentResourceLifecycle,
  retireTlhPrimaryAgentResourceRuntime,
  type PrimaryAgentResourceLifecycle,
  type SessionStartOperation,
} from "./primary-agent-runtime-lifecycle.js";
import type {
  AgentPrompt,
  ReasoningModel,
  SubagentMetadata,
  ThinkingLevel,
  TlhPrimaryAgentSelection,
  TlhPrimaryAgentSessionState,
  TlhPrimaryAgentWriteResult,
  TlhSettings,
} from "./types.js";

type TlhNoDeveloperPolicyRuntime = ReturnType<typeof createTlhNoDeveloperPolicyRuntime>;

type TlhPrimaryAgentRuntimeOptions = {
  env?: Record<string, string | undefined>;
  primaryAgents?: Map<TlhPrimaryAgentSelection, AgentPrompt>;
  subagentMetadata?: SubagentMetadata[];
  /**
   * Returns the current session's provider auth-health store, or undefined when
   * called outside a session. Injected from the-last-harness.ts so the tool_call
   * handler can share the same store instance created in session_start.
   */
  getProviderAuthHealthStore?: () => ProviderAuthHealthStore | undefined;
  /**
   * Injectable clock for testing dispatch-time throttle behaviour.
   * Defaults to Date.now.
   */
  now?: () => number;
  /**
   * Injectable process.argv for testing launch-flag detection.
   * Defaults to process.argv.
   */
  argv?: string[];
  /**
   * AgentSession exported by Pi's virtual bundled module when the extension
   * loader provides one. The model persistence seam also validates/uses the
   * published bundle path when this optional route is unavailable.
   */
  bundledAgentSessionConstructor?: unknown;
  noDeveloperPolicyRuntime?: TlhNoDeveloperPolicyRuntime;
};

type PrimaryEffortContext = { cwd: string; model?: { provider?: string } };
type ToolEventIdentity = { toolName?: string; toolCallId?: string };
type SelectionResolution = { selection: TlhPrimaryAgentSelection; invalidSelected?: string };

type SessionThinkingOverride = {
  primary: TlhPrimaryAgentSelection;
  level: ThinkingLevel;
};

export type PrimaryEffortPersistenceTarget = {
  primary: TlhPrimaryAgentSelection;
  packagedEffort: ThinkingLevel | undefined;
  applyThinking: boolean;
  /** Record the packaged-default drift baseline for this primary and provider. */
  recordOverrideBaseline?(provider: string | undefined): void;
};

export type TlhPrimaryAgentRuntime = {
  applySessionStart(ctx: ExtensionContext, reason?: string): Promise<void>;
  projectAgentGuidanceSnapshot(): ProjectAgentGuidanceInventory | undefined;
  currentPrimaryAgentLabel(): string;
  activePrimaryAgentPrompt(): AgentPrompt | undefined;
  /** Remember a validated user thinking selection for this primary/session. */
  recordUserThinkingLevel?(level: ThinkingLevel): void;
  /**
   * Describe where /effort should persist a saved level for the active primary:
   * the primary name, its packaged effort for the current provider, and whether
   * TLH auto-applies thinking. `undefined` when no primary is active.
   */
  primaryEffortPersistenceTarget?(
    ctx: PrimaryEffortContext,
  ): PrimaryEffortPersistenceTarget | undefined;
  buildLaunchSystemPrompt(ctx: ExtensionContext, baseSystemPrompt: string): string;
  /**
   * Clear the stored model and effort overrides for a named primary agent (one
   * settings write). When that
   * primary is the active one, also reapply the packaged default to the active
   * session, matching /switch-primary-agent model reset behaviour.
   *
   * Returns `undefined` when `agentName` is not a recognised primary-agent
   * selection (unrecognised-name refusal semantics: no write, no apply).
   */
  resetPrimaryAgentModelOverride(
    ctx: ExtensionContext,
    agentName: string,
  ): Promise<TlhPrimaryAgentWriteResult | undefined>;
};

function primaryAgentLabel(selection: TlhPrimaryAgentSelection): string {
  return selection;
}

function primaryAgentOverrideLabel(selection: TlhPrimaryAgentSelection | undefined): string {
  return selection ?? "none";
}

function registerChildSubagentRuntime(
  pi: ExtensionAPI,
  buildChildPrompt: () => string,
  env: Record<string, string | undefined>,
  noDeveloperPolicyRuntime: TlhNoDeveloperPolicyRuntime,
): void {
  pi.on("session_start", async (_event, ctx) => {
    const settings = getTlhGlobalSettings(ctx.cwd);
    noDeveloperPolicyRuntime.capture(
      isTlhExperimentalFeatureEnabled(settings.tlh?.experimental, NO_DEVELOPER_FEATURE),
    );
    activateTlhTicketSessionScope(ctx.cwd);
  });

  pi.on("session_shutdown", () => {
    noDeveloperPolicyRuntime.clear();
  });

  pi.on("before_agent_start", async (event, ctx) => {
    blockForcedSystemPrompt(event.systemPromptOptions);
    const settings = getTlhGlobalSettings(ctx.cwd);
    const commitAttributionState = resolveTlhCommitAttribution(settings.tlh?.attribution);
    const childAgentName = env[SUBAGENT_CHILD_AGENT_ENV];
    const additions = [
      buildChildPrompt(),
      buildChildExperimentalPrompt(childAgentName, settings.tlh?.experimental),
      buildTlhCommitAttributionPrompt(commitAttributionState),
    ]
      .filter(Boolean)
      .join("\n\n");
    setStructuredChildPromptRuntime(event.systemPromptOptions.sections, "root", [additions]);
    return undefined;
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash") {
      return undefined;
    }
    // `toolName` narrows the branch, but not the shared mutable `input` payload.
    // Keep a runtime guard so direct/custom tool-call objects cannot pass a non-string command.
    if (typeof event.input.command !== "string") {
      return undefined;
    }
    const commitAttributionState = resolveTlhCommitAttribution(
      getTlhGlobalSettings(ctx.cwd).tlh?.attribution,
    );
    const reason = getTlhGitCommitAttributionBlockReason(
      event.input.command,
      commitAttributionState,
    );
    return reason ? { block: true, reason } : undefined;
  });
}

function createTlhPrimaryAgentRuntime(
  pi: ExtensionAPI,
  primaryAgents: Map<TlhPrimaryAgentSelection, AgentPrompt>,
  subagentMetadata: SubagentMetadata[],
  runtimeOptions: Pick<
    TlhPrimaryAgentRuntimeOptions,
    "getProviderAuthHealthStore" | "now" | "argv" | "noDeveloperPolicyRuntime"
  > = {},
): TlhPrimaryAgentRuntime & { registerCommands(): void; registerLifecycleHooks(): void } {
  const {
    getProviderAuthHealthStore,
    now: nowFn = Date.now,
    noDeveloperPolicyRuntime = createTlhNoDeveloperPolicyRuntime(),
  } = runtimeOptions;
  const argv = runtimeOptions.argv ?? process.argv;
  const parsedLaunchArgs = parseArgs(argv.slice(2));
  const warned = new Set<string>();
  const primaryToolState = createPrimaryToolState();
  const subagentsByName = new Map(subagentMetadata.map((agent) => [agent.name, agent]));
  let primaryAgentDefaultSelection: TlhPrimaryAgentSelection = DEFAULT_PRIMARY_AGENT;
  let sessionPrimaryAgentOverride: TlhPrimaryAgentSelection | undefined;

  // Per-provider throttle for credential preflights.
  // Key: provider string. Value: { failures, nextAllowedAt (ms timestamp) }.
  // Reset on success; failures increment on reauth-required / transient-unavailable.
  // In-flight coalescing is handled by the store itself; this throttle prevents
  // re-scheduling more often than the chosen backoff window.
  const preflightThrottle = new Map<string, { failures: number; nextAllowedAt: number }>();
  // Lifecycle epoch: bumped at session_shutdown so preflights scheduled before
  // shutdown cannot mutate throttle state or notify after the session ended.
  let preflightEpoch = 0;

  // Session-scoped per-provider notification state for reauth warnings.
  // Tracks which providers have already received a one-time actionable notification
  // (e.g. "run /login"). Deleted (re-armed) when the provider returns to healthy so
  // a later genuine failure can notify again.
  const notifiedForReauth = new Set<string>();

  // Notification intents recorded by the async-complete handler, which has no ctx.
  // Flushed on the next turn_end BEFORE the clearing probe loop, so the probe
  // cannot erase the evidence before the user is told.
  const pendingReauthNotifications = new Set<string>();

  /**
   * Returns true when a credential preflight should be scheduled for `provider`
   * at dispatch time.
   *
   * Rules:
   *  - No prior store entry → probe (first time this provider is seen).
   *  - Healthy → skip (never probe a provider already confirmed healthy).
   *  - All other statuses (reauth-required, transient-unavailable, unknown) are
   *    "not yet confirmed good" — probe when outside the backoff window.
   *
   * Rationale: transient-unavailable and unknown are not "no problem here",
   * they mean "we don't know yet". Skipping them permanently would let a
   * network blip on the first dispatch hide a dead refresh token for the
   * entire session — the exact silent-degradation failure issue #523 exists
   * to prevent. adapterGetProviderAuth short-circuits on a missing-method
   * check with no I/O, so unknown from an unsupported runtime is cheap to
   * retry and needs no special casing.
   */
  function shouldPreflightAtDispatch(
    provider: string,
    store: ProviderAuthHealthStore,
    now: number,
  ): boolean {
    const entry = store.getEntry(provider);
    if (!entry) return true;
    if (entry.status === "healthy") return false;
    // All non-healthy statuses: probe when outside the backoff window.
    const throttle = preflightThrottle.get(provider);
    if (!throttle) return true;
    return now >= throttle.nextAllowedAt;
  }

  /**
   * Returns true when a credential preflight should be re-scheduled for a
   * provider during the turn_end clearing pass.
   *
   * Covers all non-healthy statuses, not just reauth-required: a provider
   * that recorded transient-unavailable or unknown may have recovered or may
   * have a dead credential that was masked by the transient error. Retrying
   * ensures no provider stays permanently invisible in this session.
   */
  function shouldPreflightForClearing(
    provider: string,
    store: ProviderAuthHealthStore,
    now: number,
  ): boolean {
    const entry = store.getEntry(provider);
    if (!entry || entry.status === "healthy") return false;
    // All non-healthy statuses: probe when outside the backoff window.
    const throttle = preflightThrottle.get(provider);
    if (!throttle) return true;
    return now >= throttle.nextAllowedAt;
  }

  /**
   * Emit a one-time notification when a provider is newly flagged as needing
   * attention. Safe to call when ctx.ui is unavailable — never throws. Idempotent
   * per provider: subsequent calls are no-ops until re-armed by a healthy probe.
   *
   * Two message variants exist:
   *  - Probe-confirmed: imperative ("requires re-authentication — run /login now").
   *  - Run-level observation: descriptive ("a run was rejected — run /login if this
   *    recurs"), because the local probe cannot confirm the current state.
   */
  function emitReauthNotificationIfNew(
    provider: string,
    ctx: ExtensionContext,
    message: string,
  ): boolean {
    if (notifiedForReauth.has(provider)) return true;
    try {
      ctx.ui.notify(message, "warning");
      // Mark only after notify returns without throwing, so a UI exception on one
      // call does not permanently suppress the notification for this provider.
      notifiedForReauth.add(provider);
      return true;
    } catch {
      // Best-effort: ctx.ui may be unavailable or non-interactive.
      // Deliberately not marking the provider as notified so the next available
      // context can retry.
      return false;
    }
  }

  /**
   * Fire-and-forget credential preflight.
   *
   * IMPORTANT: getProviderAuth in the pinned runtime can mutate auth.json and
   * hold the auth-file lock while rotating a near-expiry OAuth credential
   * (pi-ai/dist/auth/resolve.js:56-90). This call is intentionally async and
   * non-blocking with respect to the tool_call handler return value.
   *
   * Must never throw into the caller. Uses the store's in-flight coalescing to
   * avoid issuing duplicate auth calls for the same provider.
   */
  function scheduleProviderPreflight(
    provider: string,
    store: ProviderAuthHealthStore,
    modelRegistry: unknown,
    currentNow: number,
    ctx?: ExtensionContext,
  ): void {
    // Tentatively block re-scheduling while the probe is in flight by setting
    // nextAllowedAt to the maximum backoff. The callback will update it to the
    // actual value once the result is known.
    const existing = preflightThrottle.get(provider);
    preflightThrottle.set(provider, {
      failures: existing?.failures ?? 0,
      nextAllowedAt: currentNow + 300_000,
    });

    const scheduledEpoch = preflightEpoch;
    void store
      .probeProvider(modelRegistry, provider)
      .then((status) => {
        if (scheduledEpoch !== preflightEpoch) return;
        const t = nowFn();
        if (status === "healthy") {
          // A run-level auth observation invalidates this probe's store write but
          // not its returned status; only trust "healthy" if the store agrees.
          if (store.getEntry(provider)?.status !== "healthy") return;
          preflightThrottle.delete(provider);
          notifiedForReauth.delete(provider); // re-arm for a future genuine failure
          // Do NOT clear pendingReauthNotifications here. A pending intent is
          // evidence from a real rejected request — a local healthy probe returning
          // OK does not disprove it (revoked-but-unexpired case). The intent will
          // be flushed at the next turn_end with the run-level message.
        } else {
          const prev = preflightThrottle.get(provider);
          const newFailures = (prev?.failures ?? 0) + 1;
          preflightThrottle.set(provider, {
            failures: newFailures,
            nextAllowedAt: t + dispatchPreflightBackoffMs(newFailures),
          });
          if (status === "reauth-required" && ctx !== undefined) {
            emitReauthNotificationIfNew(
              provider,
              ctx,
              `Provider ${provider} requires re-authentication. Run /login to reconfigure. ` +
                `Opposite-provider independence for code-reviewer, oracle, and contrarian is affected.`,
            );
          }
        }
      })
      .catch(() => {
        // probeProvider captures errors internally; this branch is a safety net only.
      });
  }

  function warnOnce(ctx: ExtensionContext, key: string, message: string): void {
    if (warned.has(key)) {
      return;
    }
    warned.add(key);
    ctx.ui.notify(message, "warning");
  }

  function warnInvalidPrimarySelection(ctx: ExtensionContext, source: string, value: string): void {
    warnOnce(
      ctx,
      `invalid-primary-agent-${source}-${value}`,
      `TLH primary agent "${value}" is not valid; falling back to ${DEFAULT_PRIMARY_AGENT}. Available: ${PRIMARY_AGENT_CYCLE.join(", ")}.`,
    );
  }

  function ensureLoadedPrimarySelection(
    ctx: ExtensionContext,
    selection: TlhPrimaryAgentSelection,
    source: string,
  ): TlhPrimaryAgentSelection {
    if (primaryAgents.has(selection)) {
      return selection;
    }
    warnOnce(
      ctx,
      `missing-primary-agent-${source}-${selection}`,
      `TLH primary agent "${selection}" is not available; falling back to ${DEFAULT_PRIMARY_AGENT}.`,
    );
    if (!primaryAgents.has(DEFAULT_PRIMARY_AGENT)) {
      throw new Error(
        `TLH cannot start: the ${DEFAULT_PRIMARY_AGENT} primary agent is unavailable, so there is no primary agent to fall back to. Reinstall or update TLH to restore the bundled ${DEFAULT_PRIMARY_AGENT} agent.`,
      );
    }
    return DEFAULT_PRIMARY_AGENT;
  }

  function syncPrimaryAgentState(ctx: ExtensionContext): void {
    const previousSelection = currentPrimaryAgentSelection();
    const primaryConfig = getTlhPrimaryAgentConfig(ctx.cwd);
    const defaultResolution = resolvePrimaryAgentConfig(primaryConfig) as SelectionResolution;
    if (defaultResolution.invalidSelected) {
      warnInvalidPrimarySelection(ctx, "default", defaultResolution.invalidSelected);
    }
    primaryAgentDefaultSelection = ensureLoadedPrimarySelection(
      ctx,
      defaultResolution.selection,
      "default",
    );

    const sessionResolution = primaryAgentSelectionFromBranch(
      ctx.sessionManager.getBranch(),
    ) as Partial<SelectionResolution>;
    if (sessionResolution.invalidSelected) {
      warnInvalidPrimarySelection(ctx, "session", sessionResolution.invalidSelected);
    }
    sessionPrimaryAgentOverride = sessionResolution.selection
      ? ensureLoadedPrimarySelection(ctx, sessionResolution.selection, "session")
      : undefined;
    if (currentPrimaryAgentSelection() !== previousSelection) {
      clearSessionThinkingOverride();
    }
  }

  function currentPrimaryAgentSelection(): TlhPrimaryAgentSelection {
    return sessionPrimaryAgentOverride ?? primaryAgentDefaultSelection;
  }

  function activePrimaryAgent(): AgentPrompt | undefined {
    return primaryAgents.get(currentPrimaryAgentSelection());
  }

  const projectAgentLifecycle: PrimaryAgentResourceLifecycle =
    createTlhPrimaryAgentResourceLifecycle({
      getPrimaryAgentSelection: currentPrimaryAgentSelection,
      hasActivePrimaryAgent: () => activePrimaryAgent() !== undefined,
    });

  function isCurrentSessionStartOperation(operation: SessionStartOperation): boolean {
    return projectAgentLifecycle.isCurrentSessionStartOperation(operation);
  }

  function currentPrimaryAgentLabel(): string {
    return primaryAgentLabel(currentPrimaryAgentSelection());
  }

  function buildActivePrimarySystemPrompt(
    baseSystemPrompt: string,
    cwd: string,
    settings: TlhSettings,
  ): string {
    const primary = activePrimaryAgent();
    const commitAttributionState = resolveTlhCommitAttribution(settings.tlh?.attribution);
    const prompts = [
      baseSystemPrompt,
      // Project-agent guidance uses a once-per-session snapshot so it remains stable until /reload
      // or a new session, while role changes select the matching entry from the same snapshot.
      buildTlhSystemPrompt(
        primary,
        subagentMetadata,
        projectAgentLifecycle.projectAgentGuidanceSnapshot(),
        isTlhNoDeveloperSessionActive(),
      ),
      // Experimental guidance reads settings fresh to preserve its existing mid-session behavior.
      buildPrimaryExperimentalPrompt(primary, settings.tlh?.experimental),
      buildTlhCommitAttributionPrompt(commitAttributionState),
    ];
    if (shouldAppendGnosisPrompt(cwd)) {
      prompts.push(GNOSIS_PROMPT);
    }
    prompts.push(getRexSessionContext());
    return prompts.filter(Boolean).join("\n\n");
  }

  function buildLaunchSystemPrompt(ctx: ExtensionContext, baseSystemPrompt: string): string {
    return buildActivePrimarySystemPrompt(baseSystemPrompt, ctx.cwd, getTlhGlobalSettings(ctx.cwd));
  }

  function primaryAgentStatusMessage(ctx: ExtensionContext): string {
    syncPrimaryAgentState(ctx);
    const primaryConfig = getTlhPrimaryAgentConfig(ctx.cwd);
    const override = sessionPrimaryAgentOverride;
    const effective = currentPrimaryAgentSelection();
    const settingsPath = tlhSettingsPathForWrite();
    const settingsLabel = settingsPath
      ? formatHomePath(settingsPath)
      : "unavailable outside isolated TLH profile";
    const activePrimary = primaryAgents.get(effective);
    const rawModelOverrides = primaryConfig?.modelOverrides as unknown;
    const modelOverride =
      activePrimary &&
      isRecord(rawModelOverrides) &&
      typeof rawModelOverrides[effective] === "string"
        ? rawModelOverrides[effective]
        : "none";
    return [
      `${TLH_PACKAGE_NAME} (${TLH_NAME}) is active.`,
      `Primary agent: ${primaryAgentLabel(effective)}.`,
      `Session override: ${primaryAgentOverrideLabel(override)}.`,
      `Persistent default: ${primaryAgentDefaultLabel(primaryConfig)}.`,
      `Model override: ${modelOverride}.`,
      `Settings: ${settingsLabel}.`,
    ].join("\n");
  }

  function setSessionPrimaryAgentOverride(selection: TlhPrimaryAgentSelection | undefined): void {
    sessionPrimaryAgentOverride = selection;
    if (selection === undefined) {
      pi.appendEntry<TlhPrimaryAgentSessionState>(PRIMARY_AGENT_SESSION_STATE_ENTRY, {});
      return;
    }
    pi.appendEntry<TlhPrimaryAgentSessionState>(PRIMARY_AGENT_SESSION_STATE_ENTRY, {
      enabled: true,
      selected: selection,
    });
  }

  function getValidPrimaryTools(
    ctx: ExtensionContext,
    primary: AgentPrompt | undefined,
    warnOnMissing = true,
  ): string[] {
    const desiredTools = primaryToolAllowlist(primary);
    const allToolNames = new Set(pi.getAllTools().map((tool) => tool.name));
    const validTools = filterAvailableTools(desiredTools, allToolNames);
    const missingTools = desiredTools.filter((tool) => !allToolNames.has(tool));
    if (warnOnMissing && missingTools.length > 0) {
      warnOnce(
        ctx,
        `missing-primary-tools-${primary?.name ?? DEFAULT_PRIMARY_AGENT}`,
        `TLH primary agent tools are not available yet: ${missingTools.join(", ")}`,
      );
    }
    return validTools;
  }

  function applyPrimaryTools(
    ctx: ExtensionContext,
    primary: AgentPrompt | undefined,
    warnOnMissing = true,
  ): void {
    const validTools = getValidPrimaryTools(ctx, primary, warnOnMissing);
    if (validTools.length === 0) {
      return;
    }
    pi.setActiveTools(primaryToolState.apply(validTools, pi.getActiveTools()));
  }

  function restorePrimaryToolsIfAppropriate(): void {
    if (!primaryToolState.hasPrePrimaryTools()) {
      return;
    }
    const restoredTools = primaryToolState.restoreIfAppropriate(
      pi.getActiveTools(),
      () => new Set(pi.getAllTools().map((tool) => tool.name)),
    );
    if (restoredTools) {
      pi.setActiveTools(restoredTools);
    }
  }

  // Operation-local provenance: Pi dispatches model_select/thinking_level_select
  // handlers inside the caller's async context, so only TLH's own calls see an
  // operation token. The token records the session-only revision at operation
  // start so a late internal event cannot erase newer user intent.
  const tlhInternalChange = new AsyncLocalStorage<{ sessionOnlyRevision: number }>();
  const isTlhInternalChange = (): boolean => tlhInternalChange.getStore() !== undefined;
  let sessionOnlyRevision = 0;
  const runTlhInternalChange = <T>(fn: () => T): T =>
    tlhInternalChange.run({ sessionOnlyRevision }, fn);
  let lastObservedModel: ActiveModel | undefined;
  let sessionOnlyModel: ActiveModel | undefined;
  let sessionThinkingOverride: SessionThinkingOverride | undefined;
  let modelSelectionContext: ExtensionContext | undefined;
  let modelSelectionSession: TlhModelSelectionPersistenceSession | undefined;

  function updateSessionOnlyModel(model: ActiveModel | undefined): void {
    sessionOnlyModel = model;
    if (!isTlhInternalChange()) sessionOnlyRevision += 1;
  }

  function isCurrentRuntime(): boolean {
    return projectAgentLifecycle.isCurrentRuntime();
  }

  function modelsMatch(left: ActiveModel | undefined, right: ActiveModel | undefined): boolean {
    return left?.provider === right?.provider && left?.id === right?.id;
  }

  function clearSessionThinkingOverride(): void {
    sessionThinkingOverride = undefined;
  }

  function beginModelSelectionSession(ctx: ExtensionContext): void {
    if (!isCurrentRuntime()) {
      return;
    }
    modelSelectionContext = ctx;
    const session = beginTlhModelSelectionPersistenceSession((model) => {
      const currentContext = modelSelectionContext;
      if (currentContext) {
        handlePersistedModelSelection(currentContext, model);
      }
    });
    modelSelectionSession = session;
  }

  function updateModelSelectionContext(ctx: ExtensionContext): void {
    if (!isCurrentRuntime()) {
      return;
    }
    modelSelectionContext = ctx;
    const session = modelSelectionSession;
    if (!session) {
      return;
    }
    updateTlhModelSelectionPersistenceContext(session, (model) => {
      const currentContext = modelSelectionContext;
      if (currentContext) {
        handlePersistedModelSelection(currentContext, model);
      }
    });
  }

  function endModelSelectionSession(): void {
    modelSelectionContext = undefined;
    const session = modelSelectionSession;
    modelSelectionSession = undefined;
    if (session && isCurrentRuntime()) {
      endTlhModelSelectionPersistenceSession(session);
    }
  }

  function setTlhThinkingLevel(level: ThinkingLevel): void {
    // Keep TLH's own default application in an async-local context so the
    // resulting thinking_level_select event is not recorded as user intent.
    runTlhInternalChange(() => setExtensionThinkingLevel(pi, level));
  }

  function recordUserThinkingLevel(level: ThinkingLevel): void {
    const selection = currentPrimaryAgentSelection();
    if (!isThinkingLevel(level)) {
      return;
    }
    sessionThinkingOverride = { primary: selection, level };
  }

  function clampThinkingLevelForModel(
    level: ThinkingLevel,
    model: ActiveModel | undefined,
  ): ThinkingLevel {
    // Model metadata can be absent in older/direct contexts. In that case do
    // not guess at provider capabilities and retain the requested level.
    const availableLevels =
      model && "reasoning" in model
        ? getAvailableThinkingLevels(model as ReasoningModel)
        : [...THINKING_LEVELS];
    if (availableLevels.includes(level)) {
      return level;
    }

    const requestedIndex = THINKING_LEVELS.indexOf(level);
    if (requestedIndex >= 0) {
      // Match upstream's clamp policy: prefer the nearest supported level at
      // or above the requested level, then walk down if none exists.
      for (let index = requestedIndex; index < THINKING_LEVELS.length; index += 1) {
        const candidate = THINKING_LEVELS[index];
        if (availableLevels.includes(candidate)) {
          return candidate;
        }
      }
      for (let index = requestedIndex - 1; index >= 0; index -= 1) {
        const candidate = THINKING_LEVELS[index];
        if (availableLevels.includes(candidate)) {
          return candidate;
        }
      }
    }
    // A non-reasoning model exposes only `off`, which is the safe fallback
    // instead of replaying a reasoning-only target.
    return availableLevels[0] ?? "off";
  }

  function updateRetainedThinkingForModel(
    selection: TlhPrimaryAgentSelection,
    model: ActiveModel | undefined,
  ): void {
    const override = sessionThinkingOverride;
    if (!override || override.primary !== selection) {
      return;
    }
    override.level = clampThinkingLevelForModel(override.level, model);
  }

  function sessionThinkingLevelForPrimary(
    selection: TlhPrimaryAgentSelection,
    model: ActiveModel | undefined,
  ): ThinkingLevel | undefined {
    const override = sessionThinkingOverride;
    if (!override || override.primary !== selection) {
      return undefined;
    }
    const clamped = clampThinkingLevelForModel(override.level, model);
    // A model switch can make a retained level unavailable. Keep the clamped
    // value as the session intent so later lifecycle reapplication is stable
    // and does not jump back to the packaged role default.
    override.level = clamped;
    return clamped;
  }

  function primaryEffortPersistenceTarget(
    ctx: PrimaryEffortContext,
  ): PrimaryEffortPersistenceTarget | undefined {
    const primary = activePrimaryAgent();
    if (!primary) {
      return undefined;
    }
    const selection = currentPrimaryAgentSelection();
    return {
      primary: selection,
      recordOverrideBaseline: (provider) => recordOverrideBaseline(selection, primary, provider),
      packagedEffort: resolveProviderThinking(primary, ctx.model?.provider),
      applyThinking: resolvePrimaryAutoApplySetting(
        getTlhPrimaryAgentConfig(ctx.cwd),
        primary,
        "applyThinking",
      ),
    };
  }

  type PrimaryModelSource = "project" | "existing";

  async function applyPrimaryModel(
    ctx: ExtensionContext,
    primary: AgentPrompt,
    model: ActiveModel | undefined,
    _source: PrimaryModelSource,
  ): Promise<ActiveModel | undefined> {
    if (!model) {
      const candidateValues = [
        primary.preferredModel ? formatProviderModelReference(primary.preferredModel) : undefined,
        ...(primary.tlhModelDefaultsSource === "legacy" ? [primary.model] : []),
        ...listAgentModelDefaultReferences(primary).map(formatProviderModelReference),
      ].filter((candidate): candidate is string => Boolean(candidate));
      const candidates = [...new Set(candidateValues)].join(", ");
      warnOnce(
        ctx,
        `missing-primary-model-${primary.name}`,
        `TLH primary agent models are not available for configured providers: ${candidates}`,
      );
      return undefined;
    }
    if (ctx.model?.provider === model.provider && ctx.model?.id === model.id) {
      return model;
    }
    const success = await runTlhInternalChange(() => pi.setModel(model));
    if (!success) {
      warnOnce(
        ctx,
        `primary-model-unavailable-${primary.name}`,
        `TLH could not switch to primary agent model: ${model.provider}/${model.id}`,
      );
      return undefined;
    }
    return model;
  }

  function applyPrimaryThinking(
    cwd: string,
    selection: TlhPrimaryAgentSelection,
    thinking: AgentPrompt["thinking"],
    model: ActiveModel | undefined,
  ): ThinkingLevel | undefined {
    const sessionThinking = sessionThinkingLevelForPrimary(selection, model);
    const primaryOverride = getTlhPrimaryEffortOverride(getTlhPrimaryAgentConfig(cwd), selection);
    const durableThinking = getTlhDurableThinkingLevel(cwd);
    const requestedThinking = sessionThinking ?? primaryOverride ?? durableThinking ?? thinking;
    if (requestedThinking === undefined) {
      return undefined;
    }

    const targetThinking = clampThinkingLevelForModel(requestedThinking, model);
    if (pi.getThinkingLevel() === targetThinking) return undefined;
    setTlhThinkingLevel(targetThinking);
    return undefined;
  }

  async function applyPrimaryDefaults(
    ctx: ExtensionContext,
    options: {
      warnOnMissing?: boolean;
      sessionStartOperation?: SessionStartOperation;
    } = {},
  ): Promise<void> {
    const { warnOnMissing = true, sessionStartOperation } = options;
    if (sessionStartOperation && !isCurrentSessionStartOperation(sessionStartOperation)) return;
    lastObservedModel = ctx.model;
    const selection = currentPrimaryAgentSelection();
    if (sessionStartOperation && !isCurrentSessionStartOperation(sessionStartOperation)) return;
    const primary = activePrimaryAgent();
    if (!primary) {
      restorePrimaryToolsIfAppropriate();
      return;
    }

    applyPrimaryTools(ctx, primary, warnOnMissing);
    if (sessionStartOperation && !isCurrentSessionStartOperation(sessionStartOperation)) return;

    const primaryConfig = getTlhPrimaryAgentConfig(ctx.cwd);
    const shouldApplyModel = resolvePrimaryAutoApplySetting(primaryConfig, primary, "applyModel");
    const shouldApplyThinking = resolvePrimaryAutoApplySetting(
      primaryConfig,
      primary,
      "applyThinking",
    );
    const availableModels = getUnfilteredAvailableModels(ctx.modelRegistry);
    const primaryDefaults = selectProviderAwareAgentDefaults(
      primary,
      availableModels,
      ctx.model?.provider,
      ctx.model,
      isUsingSubscriptionLogin(ctx.modelRegistry, "openai"),
    );

    // Layer 1: detect whether a session-only model is active (explicit in-session user action).
    // Compute early so layers 2-4 can avoid overriding it.
    const preservesSessionOnlyModel =
      sessionOnlyModel !== undefined &&
      ctx.model?.provider === sessionOnlyModel.provider &&
      ctx.model?.id === sessionOnlyModel.id;
    if (sessionOnlyModel && !preservesSessionOnlyModel) {
      // An out-of-band model change must not leave the session-only gate stuck
      // on another model.
      updateSessionOnlyModel(undefined);
    }

    // Explicit in-session choices take precedence over persisted user overrides
    // and bundled role defaults.

    // Layer 4: bundled frontmatter
    let resolvedModel = primaryDefaults.model;
    let resolvedModelSource: PrimaryModelSource = "existing";
    // Layer 3: persisted user overrides
    const storedOverride = primaryConfig?.modelOverrides?.[selection];
    if (storedOverride) {
      const overrideRef = availableModels.find((m) => `${m.provider}/${m.id}` === storedOverride);
      if (overrideRef) {
        resolvedModel = overrideRef;
      }
      // If stored override is unavailable, fall through to layer 4 (no error)
    }

    // An out-of-band model change must not leave the session-only gate stuck on another model.
    if (sessionOnlyModel && !preservesSessionOnlyModel) {
      updateSessionOnlyModel(undefined);
    }

    if (sessionStartOperation && !isCurrentSessionStartOperation(sessionStartOperation)) return;
    const activePrimaryModel =
      shouldApplyModel && !preservesSessionOnlyModel
        ? await applyPrimaryModel(ctx, primary, resolvedModel, resolvedModelSource)
        : undefined;
    if (sessionStartOperation && !isCurrentSessionStartOperation(sessionStartOperation)) return;
    if (shouldApplyThinking) {
      const effectiveModel = activePrimaryModel ?? ctx.model;
      applyPrimaryThinking(
        ctx.cwd,
        selection,
        resolveProviderThinking(primary, effectiveModel?.provider),
        effectiveModel,
      );
    }
    if (sessionStartOperation && !isCurrentSessionStartOperation(sessionStartOperation)) return;
    lastObservedModel = activePrimaryModel ?? ctx.model;
  }

  async function applyPrimaryModeChange(ctx: ExtensionContext): Promise<void> {
    // A primary-mode change is an explicit request to reapply that mode's
    // defaults, so it ends any model choice scoped to the prior mode/session.
    updateSessionOnlyModel(undefined);
    clearSessionThinkingOverride();
    await applyPrimaryDefaults(ctx);
  }

  /**
   * Apply the TLH primary override side effects for an explicit persisted model
   * default. Pi's model_select event has no persistence bit, so this is called
   * both from the matching setModel dispatch and from the wrapper for same-model saves.
   */
  function handlePersistedModelSelection(
    ctx: ExtensionContext,
    model: Pick<ActiveModel, "provider" | "id">,
  ): void {
    if (isTlhInternalChange()) {
      return;
    }
    updateSessionOnlyModel(undefined);
    syncPrimaryAgentState(ctx);
    const selection = currentPrimaryAgentSelection();
    const primary = activePrimaryAgent();
    if (!primary) {
      return;
    }

    const chosenKey = `${model.provider}/${model.id}`;
    // OpenRouter's non-opposite primary default intentionally follows the active
    // session model, so it is not a packaged default that should clear an override.
    const primaryDefaults = selectProviderAwareAgentDefaults(
      primary,
      getUnfilteredAvailableModels(ctx.modelRegistry),
      model.provider,
      model,
      isUsingSubscriptionLogin(ctx.modelRegistry, "openai"),
    );
    const bundledKey =
      !followsOpenrouterSession(primary, model.provider) && primaryDefaults.model
        ? `${primaryDefaults.model.provider}/${primaryDefaults.model.id}`
        : undefined;
    // If user picked the bundled default, clear the override; otherwise record it.
    const nextOverride = chosenKey === bundledKey ? undefined : chosenKey;
    const primaryConfig = getTlhPrimaryAgentConfig(ctx.cwd);
    const existingOverride = primaryConfig?.modelOverrides?.[selection];
    let writeResult: TlhPrimaryAgentWriteResult | undefined;
    try {
      writeResult = writeTlhPrimaryAgentModelOverride(ctx.cwd, selection, nextOverride);
    } catch {
      // Best-effort: model override persistence is non-blocking. `writeResult`
      // stays undefined so a failed write records no baseline.
    }
    // Record a baseline only on the first successful creation (or a
    // remove-then-recreate), never while editing an existing unacknowledged
    // override.
    if (
      writeResult?.changed === true &&
      nextOverride !== undefined &&
      !isMeaningfulPrimaryOverride(existingOverride) &&
      getTlhPrimaryEffortOverride(primaryConfig, selection) === undefined
    ) {
      recordOverrideBaseline(selection, primary, model.provider);
    }
  }

  async function resetPrimaryAgentModelOverride(
    ctx: ExtensionContext,
    agentName: string,
  ): Promise<TlhPrimaryAgentWriteResult | undefined> {
    if (!isTlhPrimaryAgentSelection(agentName)) {
      return undefined;
    }
    const result = clearPrimaryAgentOverridesByName(ctx.cwd, agentName);
    syncPrimaryAgentState(ctx);
    if (agentName === currentPrimaryAgentSelection()) {
      await applyPrimaryModeChange(ctx);
    }
    return result;
  }

  async function cycleSessionPrimaryAgent(ctx: ExtensionContext): Promise<void> {
    syncPrimaryAgentState(ctx);
    const nextOverride = nextPrimaryAgentSelection(
      currentPrimaryAgentSelection(),
    ) as TlhPrimaryAgentSelection;
    setSessionPrimaryAgentOverride(nextOverride);
    await applyPrimaryModeChange(ctx);
    ctx.ui.notify(
      `Shift+Tab switched TLH primary agent to ${primaryAgentLabel(nextOverride)} for this session.`,
      "info",
    );
  }

  function parsePrimaryAgentSelection(
    value: string | undefined,
  ): TlhPrimaryAgentSelection | undefined {
    const normalized = value?.trim().toLowerCase();
    return normalized !== undefined && PRIMARY_AGENT_CYCLE.includes(normalized)
      ? (normalized as TlhPrimaryAgentSelection)
      : undefined;
  }

  function switchPrimaryAgentCommandCompletions(prefix: string) {
    const options = [
      { value: "status", description: "Show TLH primary-agent status" },
      { value: "architect", description: "Use the architect primary agent for this session" },
      { value: "rush", description: "Use the Rush primary agent for this session" },
      { value: "product", description: "Use the product primary agent for this session" },
      { value: "bug-hunter", description: "Use the bug-hunter primary agent for this session" },
      { value: "reset", description: "Clear the session primary-agent override" },
      { value: "model reset", description: "Clear the active primary's persisted model override" },
      {
        value: "default architect",
        description: "Persistently select architect for future sessions",
      },
      { value: "default rush", description: "Persistently select Rush for future sessions" },
      { value: "default product", description: "Persistently select product for future sessions" },
      {
        value: "default bug-hunter",
        description: "Persistently select bug-hunter for future sessions",
      },
      { value: "default reset", description: "Remove the persistent primary-agent setting" },
    ];
    const normalizedPrefix = prefix.trim().toLowerCase();
    const completions = options
      .filter((option) => option.value.startsWith(normalizedPrefix))
      .map((option) => ({
        value: option.value,
        label: option.value,
        description: option.description,
      }));
    return completions.length > 0 ? completions : null;
  }

  function registerCommands(): void {
    pi.registerCommand("switch-primary-agent", {
      description: "Show or switch the TLH primary agent",
      getArgumentCompletions: switchPrimaryAgentCommandCompletions,
      handler: async (args, ctx) => {
        syncPrimaryAgentState(ctx);
        const parts = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const [command, value] = parts;

        if (!command || command === "status") {
          ctx.ui.notify(primaryAgentStatusMessage(ctx), "info");
          return;
        }

        if (command === "reset") {
          if (parts.length !== 1) {
            ctx.ui.notify("Usage: /switch-primary-agent reset", "error");
            return;
          }
          setSessionPrimaryAgentOverride(undefined);
          await applyPrimaryModeChange(ctx);
          ctx.ui.notify(
            `Cleared TLH primary-agent session override. Primary agent: ${currentPrimaryAgentLabel()}.`,
            "info",
          );
          return;
        }

        if (command === "model") {
          if (parts.length !== 2 || value !== "reset") {
            ctx.ui.notify("Usage: /switch-primary-agent model reset", "error");
            return;
          }
          const selection = currentPrimaryAgentSelection();
          try {
            const result = writeTlhPrimaryAgentModelOverride(ctx.cwd, selection, undefined);
            await applyPrimaryModeChange(ctx);
            const backupLabel = result.backupPath
              ? ` Backup: ${formatHomePath(result.backupPath)}.`
              : "";
            ctx.ui.notify(
              `${result.changed ? "Cleared" : "No override to clear for"} model override for ${primaryAgentLabel(selection)}. Primary agent: ${currentPrimaryAgentLabel()}.${backupLabel}`,
              "info",
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Could not clear model override: ${message}`, "error");
          }
          return;
        }

        const selected = parsePrimaryAgentSelection(command);
        if (selected) {
          if (parts.length !== 1) {
            ctx.ui.notify(
              "Usage: /switch-primary-agent architect|rush|product|bug-hunter",
              "error",
            );
            return;
          }
          setSessionPrimaryAgentOverride(selected);
          await applyPrimaryModeChange(ctx);
          ctx.ui.notify(
            `TLH primary agent set to ${primaryAgentLabel(selected)} for this session.`,
            "info",
          );
          return;
        }

        if (command === "default") {
          if (parts.length !== 2) {
            ctx.ui.notify(
              "Usage: /switch-primary-agent default architect|rush|product|bug-hunter|reset",
              "error",
            );
            return;
          }
          const defaultSelection =
            value === "reset" ? undefined : parsePrimaryAgentSelection(value);
          if (value !== "reset" && !defaultSelection) {
            ctx.ui.notify(
              "Usage: /switch-primary-agent default architect|rush|product|bug-hunter|reset",
              "error",
            );
            return;
          }

          try {
            const result = writeTlhPrimaryAgentDefault(ctx.cwd, defaultSelection);
            syncPrimaryAgentState(ctx);
            await applyPrimaryModeChange(ctx);
            const changedLabel = result.changed ? "Updated" : "No change to";
            const backupLabel = result.backupPath
              ? ` Backup: ${formatHomePath(result.backupPath)}.`
              : "";
            ctx.ui.notify(
              `${changedLabel} TLH primary-agent persistent default at ${formatHomePath(result.settingsPath)}. Primary agent: ${currentPrimaryAgentLabel()}.${backupLabel}`,
              "info",
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(
              `Could not update TLH primary-agent persistent default: ${message}`,
              "error",
            );
          }
          return;
        }

        ctx.ui.notify(
          "Usage: /switch-primary-agent [status|architect|rush|product|bug-hunter|reset|model reset|default architect|default rush|default product|default bug-hunter|default reset]",
          "error",
        );
      },
    });

    pi.registerShortcut(PRIMARY_AGENT_CYCLE_SHORTCUT, {
      description: "Cycle TLH primary agent (architect/rush/product/bug-hunter)",
      handler: async (ctx) => {
        await cycleSessionPrimaryAgent(ctx);
      },
    });
  }

  async function applySessionStart(ctx: ExtensionContext, reason?: string): Promise<void> {
    const settings = getTlhGlobalSettings(ctx.cwd);
    noDeveloperPolicyRuntime.capture(
      isTlhExperimentalFeatureEnabled(settings.tlh?.experimental, NO_DEVELOPER_FEATURE),
    );
    const sessionStartOperation = projectAgentLifecycle.beginSessionStart();
    // Session-only model intent does not cross session_start. This includes
    // /reload: a replacement runtime cannot safely prove that an older
    // process-global call belongs to the new session.
    beginModelSelectionSession(ctx);
    updateSessionOnlyModel(undefined);
    // On startup, --model locks the CLI-resolved model as the session-only choice.
    if (reason === "startup") {
      if (parsedLaunchArgs.model !== undefined && ctx.model) {
        updateSessionOnlyModel(ctx.model);
      }
    }
    if (!isCurrentSessionStartOperation(sessionStartOperation)) return;
    clearSessionThinkingOverride();
    if (!isCurrentSessionStartOperation(sessionStartOperation)) return;
    activateTlhTicketSessionScope(ctx.cwd);
    await projectAgentLifecycle.loadSessionResources(ctx, sessionStartOperation);
    if (!isCurrentSessionStartOperation(sessionStartOperation)) return;
    syncPrimaryAgentState(ctx);
    // On startup, --thinking (or a --model ":<level>" suffix) locks the CLI
    // thinking level over packaged defaults. A resolved model id that itself ends
    // with the suffix means the colon is part of the id, not a thinking level.
    const modelSuffix = parsedLaunchArgs.model?.match(/:([^:]*)$/)?.[1];
    const hasModelThinkingSuffix =
      modelSuffix !== undefined &&
      isThinkingLevel(modelSuffix) &&
      ctx.model !== undefined &&
      !ctx.model.id.endsWith(`:${modelSuffix}`);
    if (
      reason === "startup" &&
      (parsedLaunchArgs.thinking !== undefined || hasModelThinkingSuffix)
    ) {
      const level: string | undefined = ctx.thinkingLevel;
      if (level !== undefined && isThinkingLevel(level)) {
        recordUserThinkingLevel(level);
      }
    }
    if (!isCurrentSessionStartOperation(sessionStartOperation)) return;
    await applyPrimaryDefaults(ctx, {
      warnOnMissing: false,
      sessionStartOperation,
    });
    if (!isCurrentSessionStartOperation(sessionStartOperation)) return;
  }

  function registerLifecycleHooks(): void {
    pi.on("thinking_level_select", (event, ctx) => {
      // The upstream event has no source field. The async-local guard covers
      // TLH's own default/capability setters. A model change is also
      // distinguishable from native thinking cycling because the live model
      // differs from the last lifecycle observation; it may clamp an existing
      // retained level, but must not create new user thinking intent.
      const modelChanged =
        lastObservedModel !== undefined &&
        ctx.model !== undefined &&
        !modelsMatch(lastObservedModel, ctx.model);
      if (!isTlhInternalChange()) {
        if (modelChanged) {
          const selection = currentPrimaryAgentSelection();
          if (activePrimaryAgent()) {
            updateRetainedThinkingForModel(selection, ctx.model);
          }
        } else {
          recordUserThinkingLevel(event.level);
        }
      }
      lastObservedModel = ctx.model;
    });

    pi.on("model_select", async (event, ctx) => {
      // Read the explicit persistence provenance carried by Pi's awaited
      // AgentSession.setModel dispatch before updating the observed model. An
      // Enter/session selection has persist:false and therefore cannot write a
      // TLH primary override.
      const persistedClaim = modelSelectionSession
        ? claimTlhModelSelectionDefaults(modelSelectionSession, event.model, event.previousModel)
        : undefined;
      lastObservedModel = event.model;
      updateModelSelectionContext(ctx);

      // TLH's own primary-agent application is not a user choice. Its model
      // event must not create a session-only gate or a primary override.
      const internalOperation = tlhInternalChange.getStore();
      if (internalOperation) {
        // Handlers run sequentially, so a user selection that was handled after
        // this operation began has newer session-only intent to preserve.
        if (internalOperation.sessionOnlyRevision === sessionOnlyRevision) {
          updateSessionOnlyModel(undefined);
        }
        return;
      }

      if (event.source === "set") {
        if (isTlhPersistedModelSelection(persistedClaim)) {
          handlePersistedModelSelection(ctx, event.model);
        } else {
          // Pi 0.84.4's native Enter action changes only this session. Keep
          // active-primary reapplication from replacing that model on later
          // turns, without touching profile defaults or primary overrides.
          updateSessionOnlyModel(event.model);
        }
        return;
      }

      if (event.source === "cycle") {
        // Native model cycling is a session-only choice like Enter: keep it
        // across prompts and never treat it as a persisted default or override.
        updateSessionOnlyModel(event.model);
        return;
      }

      // Restore/future sources retain their upstream session semantics and
      // clear the session-only gate; they are never an explicit default save.
      updateSessionOnlyModel(undefined);
      return;
    });

    pi.on("session_tree", async (_event, ctx) => {
      updateModelSelectionContext(ctx);
      syncPrimaryAgentState(ctx);
      await applyPrimaryDefaults(ctx);
    });

    pi.on("turn_end", (_event, ctx) => {
      const authStore = getProviderAuthHealthStore?.();
      if (!authStore) return;

      // Flush notification intents recorded by the async-complete handler.
      //
      // Flushed unconditionally and BEFORE the clearing probe loop:
      //  - Unconditional: a pending intent is evidence from a real rejected run.
      //    A local probe that returned healthy does not disprove the rejection
      //    (revoked-but-unexpired). Letting the probe's weaker signal suppress
      //    the stronger run-level evidence would silently lose the one case this
      //    feature exists to catch.
      //  - Before clearing probes: the clearing probe is fire-and-forget (async)
      //    and cannot update the store during this synchronous section; no race
      //    exists between the flush and the probes scheduled below.
      //
      // Uses the run-level descriptive message (not the imperative probe-confirmed
      // message) because the local credential state may differ from what the remote
      // server observed at run time.
      for (const provider of pendingReauthNotifications) {
        // Delete the intent only when the notification succeeds (or was already
        // sent via another path). If notify throws, keep the intent so the next
        // turn_end can retry rather than silently discarding the evidence.
        const notified = emitReauthNotificationIfNew(
          provider,
          ctx,
          `A subagent run was rejected by ${provider} for credentials. ` +
            `Opposite-provider independence for code-reviewer, oracle, and contrarian ` +
            `was affected for that run. Run /login if this recurs.`,
        );
        if (notified) {
          pendingReauthNotifications.delete(provider);
        }
      }

      // Clearing pass: re-probe any provider currently flagged non-healthy so
      // the footer warning clears automatically once the user re-authenticates.
      // Subject to the same per-provider backoff as dispatch-time preflights.
      const currentNow = nowFn();
      for (const provider of authStore.getNonHealthyProviders()) {
        if (shouldPreflightForClearing(provider, authStore, currentNow)) {
          scheduleProviderPreflight(provider, authStore, ctx.modelRegistry, currentNow, ctx);
        }
      }
    });

    pi.on("session_shutdown", async (_event, _ctx) => {
      await projectAgentLifecycle.shutdown(() => {
        // Keep the facade continuation inside the lifecycle owner's final
        // currentness guard. This callback runs synchronously when shutdown
        // has no reference cleanup to await, preserving the original order.
        noDeveloperPolicyRuntime.clear();
        endModelSelectionSession();
        lastObservedModel = undefined;
        updateSessionOnlyModel(undefined);
        clearSessionThinkingOverride();
        restorePrimaryToolsIfAppropriate();
        // Clear session-scoped auth-notification state so that a new session
        // (which reuses this closure, because registerTlhPrimaryAgentRuntime runs
        // once per process) starts clean:
        //  • notifiedForReauth: a provider notified in the old session must be
        //    able to notify again in the new one.
        //  • pendingReauthNotifications: a stale intent from the old session must
        //    not fire a notification in the next session's turn_end.
        //  • preflightThrottle: inherited backoff can delay the new session's
        //    first probe by up to 300 s — the same class of bug as the above two.
        notifiedForReauth.clear();
        pendingReauthNotifications.clear();
        preflightThrottle.clear();
        preflightEpoch += 1;
      });
    });

    pi.on("before_agent_start", async (event, ctx) => {
      updateModelSelectionContext(ctx);
      const settings = getTlhGlobalSettings(ctx.cwd);
      syncPrimaryAgentState(ctx);
      activateTlhTicketRuntime(settings, getAgentDir(), ctx.cwd);
      await applyPrimaryDefaults(ctx);
      // Pi normalizes systemPromptOptions once when emitting this event, so an
      // in-handler model switch leaves the lazily rendered <model> section naming
      // the previous model. Refresh it from the (possibly switched) current model.
      if (ctx.model) {
        event.systemPromptOptions.model = {
          id: ctx.model.id,
          name: ctx.model.name,
          provider: ctx.model.provider,
        };
      }
      return {
        systemPrompt: buildActivePrimarySystemPrompt(event.systemPrompt, ctx.cwd, settings),
      };
    });

    pi.on("tool_call", async (event, ctx) => {
      if (event.toolName === "bash") {
        // `toolName` narrows this branch, but not the shared mutable `input` payload.
        // Keep a runtime guard so direct/custom tool-call objects cannot pass a non-string command.
        if (typeof event.input.command !== "string") {
          return undefined;
        }
        const commitAttributionState = resolveTlhCommitAttribution(
          getTlhGlobalSettings(ctx.cwd).tlh?.attribution,
        );
        const reason = getTlhGitCommitAttributionBlockReason(
          event.input.command,
          commitAttributionState,
        );
        return reason ? { block: true, reason } : undefined;
      }
      if (event.toolName !== "subagent") {
        return undefined;
      }
      const subagentOverrides = getTlhSubagentOverrides(ctx.cwd);
      applyProviderAwareModelsToNonProjectTargets(
        event.input,
        subagentsByName,
        getUnfilteredAvailableModels(ctx.modelRegistry),
        ctx.model?.provider,
        ctx.model,
        {
          agentOverrides: subagentOverrides,
          openaiSubscription: isUsingSubscriptionLogin(ctx.modelRegistry, "openai"),
          onWarning: ({ agent, message }) => {
            warnOnce(ctx, `subagent-override-warning-${agent}-${message}`, message);
          },
        },
      );
      syncPrimaryAgentState(ctx);
      const selection = currentPrimaryAgentSelection();
      const allowedSubagents = allowedSubagentsForExperimentalConfig();
      const projectTargets = collectSubagentCallTargetsMatching(event.input, (target) =>
        isEmbeddedSubagentTarget(target),
      );
      // Rush's resume/steer restriction (embedded targets only) is enforced by
      // the subagent executor against the exact persisted child records. Delegate
      // only when the in-process bridge guarantees the executor sees that
      // restriction; otherwise fail closed here (no file reads).
      if (
        selection === "rush" &&
        isRecord(event.input) &&
        (event.input.action === "resume" || event.input.action === "steer")
      ) {
        const access = getTlhProjectAgentAccess({
          cwd: ctx.cwd,
          sessionId: null,
          targetNames: [],
        });
        if (!isRecord(access) || access.controlRestrictedToEmbedded !== true) {
          return {
            block: true,
            reason:
              event.input.action === "resume"
                ? rushResumeDelegationReason()
                : rushSteerDelegationReason(),
          };
        }
      }
      if (selection === "rush" && subagentCallTargetsAgent(event.input, "developer")) {
        return { block: true, reason: rushDeveloperDelegationReason() };
      }
      const reason = validateSubagentToolInput(event.input, {
        allowedSubagents,
      });
      if (reason) {
        return { block: true, reason };
      }

      // OpenRouter is the one provider-specific project-agent exception: an
      // omitted model follows the live session model. All other providers
      // leave the captured frontmatter model untouched, and explicit caller
      // models remain authoritative on every provider.
      applyOpenRouterModelToProjectTargets(event.input, projectTargets, ctx.model);

      // Credential preflight — fire-and-forget, never blocks or delays dispatch.
      //
      // Called AFTER all block/authorization checks so we only preflight calls
      // that will actually run. On a confirmed hard failure the model selection
      // is deliberately left unchanged (warn, do not reroute — v1 deliberate decision).
      //
      // getProviderAuth in the pinned runtime can mutate auth.json and hold the
      // auth-file lock while rotating a near-expiry OAuth credential; this is
      // intentional and documented in the store (see provider-auth-health.ts).
      const authStore = getProviderAuthHealthStore?.();
      if (authStore) {
        const currentNow = nowFn();
        const providers = extractDispatchProviders(event.input);
        for (const provider of providers) {
          if (shouldPreflightAtDispatch(provider, authStore, currentNow)) {
            scheduleProviderPreflight(provider, authStore, ctx.modelRegistry, currentNow, ctx);
          }
        }
      }

      // LAST step before allowing: bind the Rush embedded-only restriction to
      // this invocation so the executor enforces it regardless of later
      // provider reads. Marking last keeps blocked calls from holding marks;
      // a later hook/extension block is cleared by start/end accounting
      // (pi-agent-core fires one start and one end per call).
      // Registry full or no usable id: fail closed.
      if (
        selection === "rush" &&
        isRecord(event.input) &&
        (event.input.action === "resume" || event.input.action === "steer") &&
        !markEmbeddedOnlyToolCall(event.toolCallId)
      ) {
        return {
          block: true,
          reason:
            event.input.action === "resume"
              ? rushResumeDelegationReason()
              : rushSteerDelegationReason(),
        };
      }

      return undefined;
    });

    // Start/end accounting for EVERY subagent call (see project-agent-access.mjs):
    // pi emits one start before validation/hooks and one end per call; an id's
    // Rush mark is cleared only when all same-id executions have ended.
    pi.on("tool_execution_start", (_event) => {
      const event = _event as ToolEventIdentity;
      if (event.toolName === "subagent") noteSubagentToolExecutionStart(event.toolCallId);
    });
    pi.on("tool_execution_end", (_event) => {
      const event = _event as ToolEventIdentity;
      if (event.toolName === "subagent") noteSubagentToolExecutionEnd(event.toolCallId);
    });

    // Result-time auth-health observation — foreground path.
    //
    // Read modelAttempts from the completed result, NOT the top-level error.
    // On a successful fallback the final result carries no auth error at all;
    // the failing attempt's error lives in details.results[*].modelAttempts[*].error.
    // Parsing is from unknown per the TypeScript boundaries skill.
    pi.on("tool_result", (_event, _ctx) => {
      const event = _event as ToolEventIdentity & { details?: unknown };
      if (event.toolName !== "subagent") return;
      const authStore = getProviderAuthHealthStore?.();
      if (!authStore) return;
      const prevReauthProviders = new Set(authStore.getReauthProviders());
      processSubagentRunDetails(event.details, authStore);
      // Notify for any provider that newly entered reauth-required via run-level observation.
      // Uses the descriptive message: the local probe cannot confirm the current state,
      // so the imperative "requires re-authentication now" would be misleading.
      for (const provider of authStore.getReauthProviders()) {
        if (!prevReauthProviders.has(provider)) {
          emitReauthNotificationIfNew(
            provider,
            _ctx,
            `A subagent run was rejected by ${provider} for credentials. ` +
              `Opposite-provider independence for code-reviewer, oracle, and contrarian ` +
              `was affected for that run. Run /login if this recurs.`,
          );
        }
      }
    });

    // Result-time auth-health observation — async path.
    //
    // An async launch's immediate tool_result deliberately carries results: [] so
    // tool_result alone can never observe an async run's fallback. Subscribe
    // read-only to subagent:async-complete (result-watcher.ts:299-319), whose
    // artifact carries the full attempt history.
    //
    // Uses pi.events as an EventBus (duck-typed for test compatibility).
    if (typeof pi.events?.on === "function") {
      void pi.events.on(SUBAGENT_ASYNC_COMPLETE_EVENT, (data: unknown) => {
        const authStore = getProviderAuthHealthStore?.();
        if (!authStore) return;
        const prevReauthProviders = new Set(authStore.getReauthProviders());
        processSubagentRunDetails(data, authStore);
        // We have no ctx here, so we cannot notify immediately. Record intent
        // for any provider that newly entered reauth-required; the next
        // turn_end will flush it before any clearing probe can reset the status.
        for (const provider of authStore.getReauthProviders()) {
          if (!prevReauthProviders.has(provider)) {
            pendingReauthNotifications.add(provider);
          }
        }
      });
    }
  }

  return {
    applySessionStart,
    projectAgentGuidanceSnapshot: () => projectAgentLifecycle.projectAgentGuidanceSnapshot(),
    currentPrimaryAgentLabel,
    activePrimaryAgentPrompt: activePrimaryAgent,
    recordUserThinkingLevel,
    primaryEffortPersistenceTarget,
    buildLaunchSystemPrompt,
    resetPrimaryAgentModelOverride,
    registerCommands,
    registerLifecycleHooks,
  };
}

export {
  clearPrimaryAgentModelOverrideByName,
  clearPrimaryAgentOverridesByName,
  extractDispatchProviders,
  isHighConfidenceAuthSignatureInAttemptError,
  processSubagentRunDetails,
};

export function registerTlhPrimaryAgentRuntime(
  pi: ExtensionAPI,
  options: TlhPrimaryAgentRuntimeOptions = {},
): TlhPrimaryAgentRuntime | undefined {
  // Extension reloads and child-process test harnesses can construct a new
  // runtime before the prior closure receives shutdown. Retire its access
  // bridge and active-generation reference immediately so no stale generation
  // can reach the new executor while run references remain protected.
  retireTlhPrimaryAgentResourceRuntime();
  const noDeveloperPolicyRuntime = createTlhNoDeveloperPolicyRuntime();
  const env = options.env ?? process.env;
  const childPromptBuilder = (): string => buildChildSubagentSystemPrompt();
  if (
    registerTlhStartupMode(pi, {
      env,
      buildChildSubagentSystemPrompt: childPromptBuilder,
      registerChild: () => {
        registerChildSubagentRuntime(pi, childPromptBuilder, env, noDeveloperPolicyRuntime);
      },
    }) === "child"
  ) {
    return undefined;
  }

  const runtime = createTlhPrimaryAgentRuntime(
    pi,
    options.primaryAgents ?? loadPrimaryAgents(),
    options.subagentMetadata ?? loadSubagentMetadata(),
    {
      getProviderAuthHealthStore: options.getProviderAuthHealthStore,
      now: options.now,
      argv: options.argv,
      noDeveloperPolicyRuntime,
    },
  );
  runtime.registerCommands();
  runtime.registerLifecycleHooks();
  // Register the process-wide compatibility shim only after this runtime has
  // completed all command and lifecycle registration. A failed registration
  // therefore cannot leave a setter wrapper behind for a later runtime. A
  // safe isolated profile must fail closed if the pinned bundled constructor
  // cannot be covered; the extension loader will then roll back these pending
  // registrations as one factory transaction.
  if (
    !installTlhModelSelectionPersistenceOverride(options.bundledAgentSessionConstructor) &&
    tlhSettingsPathForWrite()
  ) {
    throw new Error(
      "[TLH] Could not install the Pi AgentSession.setModel persistence seam for the isolated profile.",
    );
  }
  return runtime;
}
