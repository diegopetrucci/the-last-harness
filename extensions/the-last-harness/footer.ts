import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  keyText,
  type ExtensionAPI,
  type ExtensionContext,
  type ReadonlyFooterDataProvider,
  type SessionManager,
  type Theme,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_PRIMARY_AGENT } from "../the-last-harness-primary-agent.mjs";
import { formatCompactTokenCount, formatHomePath, sanitizeStatusText } from "./common.js";
import type { FooterGitCache } from "./footer-git-cache.js";
import { formatTlhInstallNoticeTrackLabel } from "./install-state.js";
import { composeTlhFooterFirstLine } from "./footer-first-line.js";
import {
  getTlhSubscriptionUsageFooterState,
  type TlhFooterSubscriptionUsageOptions,
} from "./footer-subscription-usage.js";
import type { TlhInstallNotice } from "./types.js";
import { getMcpToolKind, hasPersistedDirectMcpResultDetails } from "./mcp-tools.js";
import type { ProviderAuthHealthStore } from "./provider-auth-health.js";

const CHARS_PER_TOKEN = 4;
const ESTIMATED_IMAGE_CHARS = 4800;
const MCP_STATUS_PREFIX = /^MCP:\s/i;
const FAST_STATUS_KEY = "fast";
const NO_PROVIDER_WARNING_TEXT = "\u26a0 no provider \u2014 run /login";
const VIRTUAL_MODEL_API = "pi-virtual";

type McpFooterContextEstimateCache = {
  key: string;
  suffix: string | undefined;
};

type FooterSessionStatsCache = {
  key: string | undefined;
  totals: ReturnType<typeof collectUsageTotals>;
  contextUsage: ReturnType<ExtensionContext["getContextUsage"]>;
};

function formatCost(cost: number): string {
  return cost < 0.001 ? "<$0.001" : `$${cost.toFixed(3)}`;
}

function getCurrentThinkingLevel(pi: ExtensionAPI): string {
  try {
    return pi.getThinkingLevel();
  } catch {
    return "off";
  }
}

function collectUsageTotals(ctx: ExtensionContext) {
  // Mirror upstream Pi footer getSessionStats: assistant + toolResult messages,
  // standalone "usage" entries (e.g. cache_warm), and compaction/branch_summary usage.
  const totals = { cost: 0 };
  for (const entry of ctx.sessionManager.getEntries()) {
    const raw = entry as {
      type: string;
      message?: { role?: string; usage?: unknown };
      usage?: unknown;
    };
    let usage: unknown;
    if (raw.type === "usage" || raw.type === "branch_summary" || raw.type === "compaction") {
      usage = raw.usage;
    } else if (
      raw.type === "message" &&
      (raw.message?.role === "assistant" || raw.message?.role === "toolResult")
    ) {
      usage = raw.message.usage;
    }
    if (!usage || typeof usage !== "object") {
      continue;
    }
    totals.cost += Number((usage as { cost?: { total?: unknown } }).cost?.total) || 0;
  }
  return totals;
}

/**
 * Both stats walk the whole session and the footer renders on every frame, so they are reused until
 * one of their inputs changes. Every append moves the leaf; the entry count covers an append followed
 * by a move back to the same leaf. The context cap changes contextWindow in place, so the model object
 * is not enough. A virtual model is measured against the model it last routed to, which ctx does not
 * expose, so its stats are never reused.
 */
function buildSessionStatsCacheKey(
  ctx: ExtensionContext,
  model: ExtensionContext["model"],
): string | undefined {
  const sessionManager: ExtensionContext["sessionManager"] &
    Partial<Pick<SessionManager, "getEntryCount">> = ctx.sessionManager;
  const entryCount = sessionManager.getEntryCount?.();
  if (entryCount === undefined || model?.api === VIRTUAL_MODEL_API) {
    return undefined;
  }
  return `${sessionManager.getSessionId()}::${sessionManager.getLeafId()}::${entryCount}::${model?.contextWindow}`;
}

function getSessionStats(
  ctx: ExtensionContext,
  model: ExtensionContext["model"],
  cache: FooterSessionStatsCache | undefined,
): FooterSessionStatsCache {
  const key = buildSessionStatsCacheKey(ctx, model);
  if (cache && key !== undefined && cache.key === key) {
    return cache;
  }
  return { key, totals: collectUsageTotals(ctx), contextUsage: ctx.getContextUsage() };
}

function safeJsonLength(value: unknown): number {
  if (value == null) {
    return 0;
  }
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}

function resultContentChars(content: unknown): number {
  if (!Array.isArray(content)) {
    return 0;
  }
  let total = 0;
  for (const item of content) {
    if (!item || typeof item !== "object" || !("type" in item)) {
      continue;
    }
    if (item.type === "text" && "text" in item && typeof item.text === "string") {
      total += item.text.length;
    } else if (item.type === "image") {
      total += ESTIMATED_IMAGE_CHARS;
    }
  }
  return total;
}

function estimateTokensFromChars(charCount: number): number {
  return charCount > 0 ? Math.ceil(charCount / CHARS_PER_TOKEN) : 0;
}

function estimateMcpDefinitionTokens(toolInfo: ToolInfo): number {
  return estimateTokensFromChars(
    safeJsonLength({
      name: toolInfo.name,
      description: toolInfo.description,
      parameters: toolInfo.parameters,
      promptGuidelines: toolInfo.promptGuidelines,
    }),
  );
}

function buildMcpContextEstimateCacheKey(
  activeToolNames: string[],
  ctx: ExtensionContext,
  contextTokens: number,
): string {
  const leafId = ctx.sessionManager.getLeafId?.() ?? "";
  return `${leafId}::${contextTokens}::${activeToolNames.join("|")}`;
}

function getMcpContextEstimateSuffix(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  contextUsage: ReturnType<ExtensionContext["getContextUsage"]>,
  cache: McpFooterContextEstimateCache | undefined,
): McpFooterContextEstimateCache {
  const contextTokens = contextUsage?.tokens;
  if (typeof contextTokens !== "number" || !Number.isFinite(contextTokens) || contextTokens <= 0) {
    return { key: "no-context", suffix: undefined };
  }

  const activeToolNames = pi.getActiveTools();
  const cacheKey = buildMcpContextEstimateCacheKey(activeToolNames, ctx, contextTokens);
  if (cache?.key === cacheKey) {
    return cache;
  }

  const allTools = pi.getAllTools();
  const toolCatalogByName = new Map(allTools.map((toolInfo) => [toolInfo.name, toolInfo]));
  const knownDirectMcpToolNames = new Set<string>();
  const activeMcpTools = activeToolNames
    .map((toolName) => toolCatalogByName.get(toolName))
    .filter((toolInfo): toolInfo is ToolInfo => Boolean(toolInfo?.name))
    .filter((toolInfo) => {
      const kind = getMcpToolKind(toolInfo.name, toolInfo);
      if (kind === "direct") {
        knownDirectMcpToolNames.add(toolInfo.name);
      }
      return kind !== undefined;
    });
  const pendingToolCallsById = new Map<string, { toolName: string; tokens: number }>();

  let mcpTokens = activeMcpTools.reduce(
    (sum, toolInfo) => sum + estimateMcpDefinitionTokens(toolInfo),
    0,
  );
  for (const entry of ctx.sessionManager.buildContextEntries()) {
    if (entry.type !== "message") {
      continue;
    }
    const message = entry.message;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type !== "toolCall" || typeof block.name !== "string") {
          continue;
        }
        const catalogKind = getMcpToolKind(block.name, toolCatalogByName.get(block.name));
        if (catalogKind === "direct") {
          knownDirectMcpToolNames.add(block.name);
        }
        const kind =
          catalogKind ?? (knownDirectMcpToolNames.has(block.name) ? "direct" : undefined);
        const argumentTokens = estimateTokensFromChars(safeJsonLength(block.arguments));
        if (kind) {
          mcpTokens += argumentTokens;
          continue;
        }
        if (typeof block.id === "string") {
          pendingToolCallsById.set(block.id, { toolName: block.name, tokens: argumentTokens });
        }
      }
      continue;
    }
    if (message.role === "toolResult" && typeof message.toolName === "string") {
      const pendingCall =
        typeof message.toolCallId === "string"
          ? pendingToolCallsById.get(message.toolCallId)
          : undefined;
      const hasPairedDirectResultProvenance =
        message.toolName !== "mcp" &&
        pendingCall?.toolName === message.toolName &&
        hasPersistedDirectMcpResultDetails(message.toolName, message.details);
      const kind =
        getMcpToolKind(message.toolName, toolCatalogByName.get(message.toolName)) ??
        (knownDirectMcpToolNames.has(message.toolName) || hasPairedDirectResultProvenance
          ? "direct"
          : undefined);
      if (!kind) {
        continue;
      }
      if (kind === "direct") {
        knownDirectMcpToolNames.add(message.toolName);
        if (pendingCall?.toolName === message.toolName && typeof message.toolCallId === "string") {
          mcpTokens += pendingCall.tokens;
          pendingToolCallsById.delete(message.toolCallId);
        }
      }
      mcpTokens += estimateTokensFromChars(resultContentChars(message.content));
    }
  }

  const rawPercent = (mcpTokens / contextTokens) * 100;
  const percent = Number.isFinite(rawPercent) ? Math.min(100, Math.max(0, rawPercent)) : 0;
  return {
    key: cacheKey,
    suffix: ` • (${percent.toFixed(1)}% of context)`,
  };
}

function appendMcpContextEstimate(statusText: string, suffix: string | undefined): string {
  if (!suffix || !MCP_STATUS_PREFIX.test(statusText) || statusText.includes("% of context)")) {
    return statusText;
  }
  return `${statusText}${suffix}`;
}

function formatNoProviderWarningLine(width: number, theme: Theme): string {
  const warningText = theme.fg("warning", NO_PROVIDER_WARNING_TEXT);
  return truncateToWidth(warningText, width, theme.fg("warning", "..."));
}

type TlhFooterUsageOptions = TlhFooterSubscriptionUsageOptions;

/**
 * Greedily pack already-styled segments into rows no wider than `width`.
 * A segment that does not fit moves whole to the next row; only a segment wider
 * than `width` is truncated. Each segment must carry its own styling so colours
 * cannot bleed across rows.
 */
function wrapFooterSegments(
  segments: readonly string[],
  separator: string,
  width: number,
  theme: Theme,
): string[] {
  const rows: string[] = [];
  let row = "";
  for (const segment of segments) {
    if (visibleWidth(segment) === 0) continue;
    const joined = row ? `${row}${separator}${segment}` : segment;
    if (visibleWidth(joined) <= width) {
      row = joined;
      continue;
    }
    if (row) rows.push(row);
    row = truncateToWidth(segment, width, theme.fg("dim", "..."));
  }
  if (row) rows.push(row);
  return rows;
}

/**
 * Choose the widest reauth warning text that fits within `width` visible columns.
 * Progressive degradation avoids truncating provider names into unreadable fragments:
 *   1. "\u26a0 reauth: anthropic, openai-codex" — full names
 *   2. "\u26a0 reauth: anthropic, codex"        — last hyphen-segment of each name
 *   3. "\u26a0 reauth \u00d7N"                       — count only (always renders)
 *
 * Exported for testing only; use createTlhFooter in production.
 */
export function formatReauthWarningLine(
  providers: readonly string[],
  width: number,
  theme: Theme,
): string | undefined {
  if (providers.length === 0) return undefined;

  // Variant 1: full provider names
  const fullText = `\u26a0 reauth: ${providers.join(", ")}`;
  const fullStyled = theme.fg("warning", fullText);
  if (visibleWidth(fullStyled) <= width) return fullStyled;

  // Variant 2: last hyphen-segment of each name (e.g. openai-codex → codex)
  const shortLabels = providers.map((p) => p.split("-").at(-1) ?? p);
  const shortText = `\u26a0 reauth: ${shortLabels.join(", ")}`;
  const shortStyled = theme.fg("warning", shortText);
  if (visibleWidth(shortStyled) <= width) return shortStyled;

  // Variant 3: count only — truncated to width for layout consistency.
  // The count property (how many providers need attention) yields at extreme
  // widths (below ~11 columns); nothing is legible there anyway, and silently
  // overflowing the render width would corrupt the whole footer layout.
  const countText = `\u26a0 reauth \u00d7${providers.length}`;
  const countStyled = theme.fg("warning", countText);
  return truncateToWidth(countStyled, width, theme.fg("warning", "..."));
}

function sanitizeCommitSubject(text: string): string {
  return sanitizeStatusText(
    text.replace(/\p{Cc}/gu, (character) =>
      character === "\r" || character === "\n" || character === "\t" ? " " : "",
    ),
  );
}

type TlhMainTrackFooterState = {
  behindCount?: number;
};

function formatTlhInstallNoticeRows(
  notice: TlhInstallNotice,
  width: number,
  theme: Theme,
  mainTrackBehindCount?: number,
): string[] {
  const label = formatTlhInstallNoticeTrackLabel(notice);
  const isMainRef = notice.kind === "ref" && label === "main";
  const hasMainTrackCommitSha =
    isMainRef &&
    typeof notice.commitSha === "string" &&
    /^[0-9a-f]{40}$/i.test(notice.commitSha.trim());
  const commitSubject =
    isMainRef && typeof notice.commitSubject === "string"
      ? sanitizeCommitSubject(notice.commitSubject)
      : "";
  const segments = [`${theme.fg("dim", "TLH ")}${theme.fg("warning", label)}`];
  if (commitSubject) {
    segments.push(theme.fg("dim", commitSubject));
  }
  if (
    hasMainTrackCommitSha &&
    typeof mainTrackBehindCount === "number" &&
    Number.isSafeInteger(mainTrackBehindCount) &&
    mainTrackBehindCount > 0
  ) {
    segments.push(
      theme.fg(
        "dim",
        `${mainTrackBehindCount} commit${mainTrackBehindCount === 1 ? "" : "s"} behind origin/main`,
      ),
    );
  }
  return wrapFooterSegments(segments, theme.fg("dim", " • "), width, theme);
}

export function createTlhFooter(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  theme: Theme,
  getPrimaryName: () => string,
  footerData?: ReadonlyFooterDataProvider,
  usageOptions: TlhFooterUsageOptions = {},
  gitCache?: FooterGitCache | null,
  installNotice?: TlhInstallNotice,
  providerAuthHealth?: ProviderAuthHealthStore,
  mainTrackFooterState?: TlhMainTrackFooterState,
) {
  let mcpContextEstimateCache: McpFooterContextEstimateCache | undefined;
  let sessionStatsCache: FooterSessionStatsCache | undefined;
  return {
    render(width: number): string[] {
      const model = ctx.model;
      sessionStatsCache = getSessionStats(ctx, model, sessionStatsCache);
      const { totals, contextUsage } = sessionStatsCache;
      const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
      const contextPercentValue = contextUsage?.percent ?? 0;
      const contextPercent = contextUsage?.percent !== null ? contextPercentValue.toFixed(1) : "?";

      // Line 1: cwd • branch • git-status • PR • sessionName
      const pwdSegments = composeTlhFooterFirstLine({
        cwd: formatHomePath(ctx.sessionManager.getCwd()),
        sessionName: ctx.sessionManager.getSessionName(),
        status: gitCache?.getStatusSnapshot(),
        pullRequest: gitCache?.getPullRequestSnapshot(),
        fallbackBranch: footerData?.getGitBranch?.(),
      });
      const dimSep = theme.fg("dim", " • ");
      const pwdRows = wrapFooterSegments(
        pwdSegments.map((segment) => theme.fg("dim", segment)),
        dimSep,
        width,
        theme,
      );
      const extensionStatuses = footerData?.getExtensionStatuses?.();
      const hasFastStatus = extensionStatuses?.has(FAST_STATUS_KEY) ?? false;

      // Line 2 (flowing left-justified segments):
      //   agent: <primaryName> • <model|no-model> [• thinking] • context% [• fast]
      // Each segment is explicitly themed to avoid ANSI foreground-reset bleed from nested
      // theme.fg() calls. Non-default agent names are highlighted with the accent color.
      const modelOrNoModel = model?.id ?? "no-model";
      const modelPart: string = modelOrNoModel;

      const primaryName = getPrimaryName();
      const nameSegment =
        primaryName === DEFAULT_PRIMARY_AGENT
          ? theme.fg("dim", primaryName)
          : theme.fg("accent", primaryName);

      const agentSegments = [theme.fg("dim", "agent: ") + nameSegment, theme.fg("dim", modelPart)];

      if (model?.reasoning) {
        const thinkingLevel = getCurrentThinkingLevel(pi);
        agentSegments.push(
          theme.fg("dim", thinkingLevel === "off" ? "thinking off" : thinkingLevel),
        );
      }

      const contextPercentDisplay =
        contextPercent === "?"
          ? `?/${formatCompactTokenCount(contextWindow)}`
          : `${contextPercent}%/${formatCompactTokenCount(contextWindow)}`;
      let contextPercentStr: string;
      if (contextPercentValue > 90) {
        contextPercentStr = theme.fg("error", contextPercentDisplay);
      } else if (contextPercentValue > 70) {
        contextPercentStr = theme.fg("warning", contextPercentDisplay);
      } else {
        contextPercentStr = theme.fg("dim", contextPercentDisplay);
      }
      agentSegments.push(contextPercentStr);
      if (hasFastStatus) {
        agentSegments.push(theme.fg("dim", FAST_STATUS_KEY));
      }
      const agentRows = wrapFooterSegments(agentSegments, dimSep, width, theme);

      // Line 3 (optional): [<cost> · ]<subscription usage segments>
      // Omitted entirely when both parts are absent.
      const subscriptionUsageState = getTlhSubscriptionUsageFooterState(ctx, model, usageOptions);
      const costStr =
        totals.cost > 0 && !subscriptionUsageState.suppressCost
          ? formatCost(totals.cost)
          : undefined;
      const line3Parts: string[] = [];
      if (costStr) line3Parts.push(costStr);
      line3Parts.push(...(subscriptionUsageState.segments ?? []));

      const lines: string[] = [...pwdRows, ...agentRows];

      // Read the upstream cached count on every render so the warning dismisses after login.
      // This is intentionally limited to footer data; it does not inspect credentials or probe.
      if (footerData?.getAvailableProviderCount?.() === 0) {
        lines.push(formatNoProviderWarningLine(width, theme));
      }

      // Reauth warning line: rendered before cost/status lines so it is not the first
      // segment lost to truncation at narrow widths.
      // Only 'reauth-required' providers render; transient-unavailable and unknown are silent.
      // Progressive degradation ensures both provider names are always distinguishable:
      //   1. full names    "⚠ reauth: anthropic, openai-codex"
      //   2. short labels  "⚠ reauth: anthropic, codex"  (last hyphen-segment)
      //   3. count only    "⚠ reauth ×2"                 (always fits)
      if (providerAuthHealth) {
        const reauthProviders = providerAuthHealth.getReauthProviders();
        const warningLine = formatReauthWarningLine(reauthProviders, width, theme);
        if (warningLine !== undefined) lines.push(warningLine);
      }

      const hasMcpStatus = extensionStatuses
        ? Array.from(extensionStatuses.values()).some((status) =>
            MCP_STATUS_PREFIX.test(sanitizeStatusText(status)),
          )
        : false;
      if (hasMcpStatus) {
        mcpContextEstimateCache = getMcpContextEstimateSuffix(
          pi,
          ctx,
          contextUsage,
          mcpContextEstimateCache,
        );
      }
      lines.push(
        ...wrapFooterSegments(
          line3Parts.map((part) => theme.fg("dim", part)),
          theme.fg("dim", " · "),
          width,
          theme,
        ),
      );

      // Hint line (conditional on pending editor text during an active turn)
      const editorText = ctx.ui.getEditorText();
      if (editorText.length > 0 && !ctx.isIdle()) {
        const steerKey = keyText("tui.input.submit") || "enter";
        const queueKey = keyText("app.message.followUp") || "alt+enter";
        const steeringHint = `${theme.fg("dim", steerKey)}${theme.fg("muted", " steer")}`;
        const queueHint = `${theme.fg("dim", queueKey)}${theme.fg("muted", " queue follow-up")}`;
        lines.push(
          truncateToWidth(
            `${steeringHint}${theme.fg("muted", " · ")}${queueHint}`,
            width,
            theme.fg("dim", "..."),
          ),
        );
      }

      // Extension status line (conditional on registered extension statuses)
      if (extensionStatuses && extensionStatuses.size > 0) {
        const visibleStatuses = Array.from(extensionStatuses.entries())
          .filter(([key]) => key !== FAST_STATUS_KEY)
          .sort(([a], [b]) => a.localeCompare(b));
        const statusSegments = visibleStatuses
          .map(([, text]) =>
            appendMcpContextEstimate(sanitizeStatusText(text), mcpContextEstimateCache?.suffix),
          )
          .filter(Boolean)
          .map((status) => theme.fg("dim", status));
        lines.push(...wrapFooterSegments(statusSegments, theme.fg("dim", " "), width, theme));
      }

      // Install notice rows (always last): shown when running from a non-release track.
      // render() reads only in-memory session state — no file I/O.
      if (installNotice) {
        lines.push(
          ...formatTlhInstallNoticeRows(
            installNotice,
            width,
            theme,
            mainTrackFooterState?.behindCount,
          ),
        );
      }

      return lines;
    },
    invalidate() {},
    dispose() {
      gitCache?.dispose();
      // providerAuthHealth is session-owned; its lifecycle is managed by the session,
      // not the footer. Do not dispose here.
    },
  };
}
