import type { PackagedPrimaryAgentRole } from "../shared/project-agent-provenance.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../shared/thinking-levels.js";
export type { ThinkingLevel };

export type ProviderModelReference = Pick<
  NonNullable<ExtensionContext["model"]>,
  "provider" | "id"
>;
export type ReasoningProviderModelReference = ProviderModelReference & ReasoningModel;

export type StartupResources = {
  context: string[];
  skills: string[];
  prompts: string[];
  extensions: string[];
  themes: string[];
  projectGuidance?: string[];
};

export type StartupPromptResourceMetadata = {
  contextFiles: Array<{ path: string; content: string }>;
  skills: Array<{ name: string; description: string; filePath: string }>;
};

export type StartupResourceSnapshot = {
  resources: StartupResources;
  promptMetadata: StartupPromptResourceMetadata;
};

export type TlhLaunchContextTokenAllocation = {
  tlh: number;
  agentsClaude: number;
  skills: number;
  tools: number;
  mcp: number;
  other: number;
};

export type TlhLaunchContextAllocation = {
  contextWindow: number;
  estimatedTokens: TlhLaunchContextTokenAllocation;
};

export type TlhUsageLimitsConfig = {
  showWeekly?: boolean;
};

export type TlhUsageWeeklyAction = "on" | "off" | "toggle";

export type TlhAttributionConfig = {
  commit?: boolean;
};

export type TlhCommitAttributionState = {
  enabled: boolean;
  footer?: string;
};

export type TlhSubscriptionUsageProvider =
  (typeof import("../shared/usage.js").SUBSCRIPTION_USAGE_PROVIDERS)[number];

export type TlhSubscriptionUsageWindow = {
  key: string;
  label: string;
  used?: number;
  limit?: number;
  remaining?: number;
  percent?: number;
  resetsAt?: string;
  durationMs?: number;
};

export type TlhSubscriptionUsageSnapshot = {
  provider: TlhSubscriptionUsageProvider;
  fetchedAt: number;
  windows: {
    session: TlhSubscriptionUsageWindow;
    weekly?: TlhSubscriptionUsageWindow;
  };
};

export type TlhSubscriptionUsageSnapshotProvider = {
  getSnapshot(provider?: string): TlhSubscriptionUsageSnapshot | undefined;
  getSnapshotForContext?(ctx: unknown): TlhSubscriptionUsageSnapshot | undefined;
  isEligible?(target?: unknown): boolean;
};

export type TlhUsageRefreshOptions = {
  force?: boolean;
};

export type TlhSettingsWriteResult = {
  settingsPath: string;
  backupPath?: string;
  changed: boolean;
};

export type TlhUsageLimitsWriteResult = TlhSettingsWriteResult;

export type TlhAttributionWriteResult = TlhSettingsWriteResult & {
  state: TlhCommitAttributionState;
};

export type TlhTelemetryConfig = {
  enabled?: boolean;
};

export type TlhTicketsConfig = {
  enabled?: boolean;
  installPath?: string;
  installedSha256?: string;
};

export type TlhPrimaryAgentConfig = {
  enabled?: boolean;
  selected?: string;
  applyModel?: boolean;
  applyThinking?: boolean;
  modelOverrides?: Record<string, string>;
  /** Per-primary persisted effort (thinking level) overrides keyed by primary name. */
  effortOverrides?: Record<string, ThinkingLevel>;
};

export type TlhExperimentalFeatureId = string;

export type TlhExperimentalConfig = {
  enabledFeatures?: string[];
};

export type TlhPrimaryAgentSelection = PackagedPrimaryAgentRole;

export type TlhPrimaryAgentSessionState = {
  enabled?: boolean;
  selected?: TlhPrimaryAgentSelection;
};

export type TlhPrimaryAgentWriteResult = TlhSettingsWriteResult;

type TlhContextCapConfig = {
  disabled?: boolean;
};

export type TlhModelVisibilityConfig = {
  disabled?: boolean;
  hidden?: string[];
  visible?: string[];
  unhide?: string[];
};

/** A false value explicitly clears the field and suppresses the frontmatter default. */
export type TlhSubagentOverride = {
  model?: string | false;
  thinking?: string | false;
};

type TlhSubagentsConfig = {
  agentOverrides?: Record<string, TlhSubagentOverride>;
};

export type TlhSettings = {
  /** Upstream's durable thinking choice, when explicitly written by the user. */
  defaultThinkingLevel?: ThinkingLevel;
  subagents?: TlhSubagentsConfig;
  tlh?: {
    usageLimits?: TlhUsageLimitsConfig;
    attribution?: TlhAttributionConfig;
    telemetry?: TlhTelemetryConfig;
    tickets?: TlhTicketsConfig;
    primaryAgent?: TlhPrimaryAgentConfig;
    experimental?: TlhExperimentalConfig;
    contextCap?: TlhContextCapConfig;
    modelVisibility?: TlhModelVisibilityConfig;
  };
};

export type TlhStartupState = {
  lastSeenVersion?: string;
  /** Whether the one-off legacy-theme migration notice was displayed. */
  legacyThemeNoticeDisplayed?: boolean;
  updateCheck?: {
    checkedAt?: string;
    latestVersion?: string;
    latestTagName?: string;
    latestReleaseUrl?: string;
    lastNotifiedVersion?: string;
    /** Installed official-main commit used for the cached GitHub comparison. */
    mainTrackCommitSha?: string;
    /** GitHub compare status for the cached official-main commit. */
    mainTrackStatus?: TlhMainTrackComparisonStatus;
    /** Number of commits by which main is ahead when status is `behind`. */
    mainTrackBehindBy?: number;
  };
};

export type TlhInstallState = {
  schemaVersion?: number;
  repo?: string;
  ref?: string;
  track?: string;
  packageSource?: string;
  packageSourceIsDefault?: boolean;
  commitSubject?: string;
  commitSha?: string;
  rawBase?: string;
  agentDir?: string;
  binDir?: string;
  wrapperName?: string;
  installedAt?: string;
};

type TlhInstallNoticeKind =
  | "pinned-tag"
  | "ref"
  | "custom-track"
  | "custom-package-source"
  | "non-default-repo"
  | "unknown";

export type TlhInstallNotice = Pick<TlhInstallState, "commitSubject" | "commitSha"> & {
  kind: TlhInstallNoticeKind;
  summary: string;
  detail?: string;
};

export type TlhTelemetryState = {
  schemaVersion?: number;
  installId?: string;
};

export type TlhTelemetrySnapshot = {
  version: string;
  providerId?: string;
  modelId?: string;
  primaryAgentName?: string;
  /** Primary-agent thinking level, captured from ctx.thinkingLevel at schedule time (after applySessionStart). */
  thinkingLevel?: string;
  /**
   * Available models captured from ctx.modelRegistry at schedule time via getUnfilteredAvailableModels.
   * Used to resolve the effective model for each bundled subagent against the real registry.
   * When absent or empty the subagent model fields are resolved as-is (bare model names only).
   */
  availableModels?: readonly ProviderModelReference[];
  /** Whether `openai` used a ChatGPT subscription login at schedule time. */
  openaiSubscription?: boolean;
  /**
   * Working directory captured from ctx.cwd at schedule time (an in-memory read, no I/O).
   * Used inside the deferred send to locate the nearest project settings.json so reported
   * subagent overrides honour the runtime's project-over-user precedence. Falls back to
   * process.cwd() when absent.
   */
  cwd?: string;
};

export type TlhTelemetryEnvelope = {
  type: string;
  payload: Record<string, string>;
};

export type TlhOsMetadata = {
  osName: string;
  osVersion: string;
  osArch: string;
};

export type TlhHeaderUpdate = {
  version: string;
  releasesUrl: string;
};

export type TlhLatestRelease = {
  version: string;
  tagName: string;
  releaseUrl: string;
};

/**
 * One provider's normalized model defaults. The new frontmatter parser keeps the
 * first valid entry for each provider and ignores later valid duplicates; the
 * legacy normalizer may emit repeated provider entries to preserve source order.
 */
export type TlhModelDefault = {
  provider: string;
  models?: ProviderModelReference[];
  effort?: ThinkingLevel;
};

/** Whether normalized defaults came from the new block or legacy frontmatter. */
export type TlhModelDefaultsSource = "frontmatter" | "legacy";

export type NormalizedAgentModelDefaults = {
  model?: string;
  /** Primary-only normalized preferred model. Legacy defaults derive it from model. */
  preferredModel?: ProviderModelReference;
  tlhModelDefaults: TlhModelDefault[];
  /** Required so callers preserve the precedence of legacy defaults. */
  tlhModelDefaultsSource: TlhModelDefaultsSource;
  thinking?: ThinkingLevel;
};

export type AgentPrompt = NormalizedAgentModelDefaults & {
  name: string;
  description: string;
  preferCurrentOpenaiModel?: boolean;
  preferOppositeProvider?: boolean;
  applyModel?: boolean;
  applyThinking?: boolean;
  tools: string[];
  systemPrompt: string;
  filePath: string;
};

export type SubagentMetadata = Pick<
  AgentPrompt,
  | "name"
  | "description"
  | "model"
  | "tlhModelDefaults"
  | "tlhModelDefaultsSource"
  | "thinking"
  | "preferOppositeProvider"
>;

export type ReasoningModel = {
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
};

export type SettingsStorageLike = {
  withLock(
    scope: "global" | "project",
    fn: (current: string | undefined) => string | undefined,
  ): void;
};

export type TlhMainTrackComparisonStatus =
  (typeof import("./constants.js").MAIN_TRACK_STATUSES)[number];
