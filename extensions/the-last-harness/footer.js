// Generated from extensions/the-last-harness/footer.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { keyText, } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PRIMARY_AGENT } from "../the-last-harness-primary-agent.mjs";
import { formatCompactTokenCount, formatHomePath, sanitizeStatusText } from "./common.js";
import { formatTlhInstallNoticeTrackLabel } from "./install-state.js";
import { composeTlhFooterFirstLine } from "./footer-first-line.js";
import { getTlhSubscriptionUsageFooterState, } from "./footer-subscription-usage.js";
import { getMcpToolKind, hasPersistedDirectMcpResultDetails } from "./mcp-tools.js";
const CHARS_PER_TOKEN = 4;
const ESTIMATED_IMAGE_CHARS = 4800;
const MCP_STATUS_PREFIX = /^MCP:\s/i;
const FAST_STATUS_KEY = "fast";
const NO_PROVIDER_WARNING_TEXT = "\u26a0 no provider \u2014 run /login";
const VIRTUAL_MODEL_API = "pi-virtual";
function formatCost(cost) {
    return cost < 0.001 ? "<$0.001" : `$${cost.toFixed(3)}`;
}
function getCurrentThinkingLevel(pi) {
    try {
        return pi.getThinkingLevel();
    }
    catch {
        return "off";
    }
}
function collectUsageTotals(ctx) {
    const totals = { cost: 0 };
    for (const entry of ctx.sessionManager.getEntries()) {
        const raw = entry;
        let usage;
        if (raw.type === "usage" || raw.type === "branch_summary" || raw.type === "compaction") {
            usage = raw.usage;
        }
        else if (raw.type === "message" &&
            (raw.message?.role === "assistant" || raw.message?.role === "toolResult")) {
            usage = raw.message.usage;
        }
        if (!usage || typeof usage !== "object") {
            continue;
        }
        totals.cost += Number(usage.cost?.total) || 0;
    }
    return totals;
}
function buildSessionStatsCacheKey(ctx, model) {
    const sessionManager = ctx.sessionManager;
    const entryCount = sessionManager.getEntryCount?.();
    if (entryCount === undefined || model?.api === VIRTUAL_MODEL_API) {
        return undefined;
    }
    return `${sessionManager.getSessionId()}::${sessionManager.getLeafId()}::${entryCount}::${model?.contextWindow}`;
}
function getSessionStats(ctx, model, cache) {
    const key = buildSessionStatsCacheKey(ctx, model);
    if (cache && key !== undefined && cache.key === key) {
        return cache;
    }
    return { key, totals: collectUsageTotals(ctx), contextUsage: ctx.getContextUsage() };
}
function safeJsonLength(value) {
    if (value == null) {
        return 0;
    }
    try {
        return JSON.stringify(value).length;
    }
    catch {
        return 0;
    }
}
function resultContentChars(content) {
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
        }
        else if (item.type === "image") {
            total += ESTIMATED_IMAGE_CHARS;
        }
    }
    return total;
}
function estimateTokensFromChars(charCount) {
    return charCount > 0 ? Math.ceil(charCount / CHARS_PER_TOKEN) : 0;
}
function estimateMcpDefinitionTokens(toolInfo) {
    return estimateTokensFromChars(safeJsonLength({
        name: toolInfo.name,
        description: toolInfo.description,
        parameters: toolInfo.parameters,
        promptGuidelines: toolInfo.promptGuidelines,
    }));
}
function buildMcpContextEstimateCacheKey(activeToolNames, ctx, contextTokens) {
    const leafId = ctx.sessionManager.getLeafId?.() ?? "";
    return `${leafId}::${contextTokens}::${activeToolNames.join("|")}`;
}
function getMcpContextEstimateSuffix(pi, ctx, contextUsage, cache) {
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
    const knownDirectMcpToolNames = new Set();
    const activeMcpTools = activeToolNames
        .map((toolName) => toolCatalogByName.get(toolName))
        .filter((toolInfo) => Boolean(toolInfo?.name))
        .filter((toolInfo) => {
        const kind = getMcpToolKind(toolInfo.name, toolInfo);
        if (kind === "direct") {
            knownDirectMcpToolNames.add(toolInfo.name);
        }
        return kind !== undefined;
    });
    const pendingToolCallsById = new Map();
    let mcpTokens = activeMcpTools.reduce((sum, toolInfo) => sum + estimateMcpDefinitionTokens(toolInfo), 0);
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
                const kind = catalogKind ?? (knownDirectMcpToolNames.has(block.name) ? "direct" : undefined);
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
            const pendingCall = typeof message.toolCallId === "string"
                ? pendingToolCallsById.get(message.toolCallId)
                : undefined;
            const hasPairedDirectResultProvenance = message.toolName !== "mcp" &&
                pendingCall?.toolName === message.toolName &&
                hasPersistedDirectMcpResultDetails(message.toolName, message.details);
            const kind = getMcpToolKind(message.toolName, toolCatalogByName.get(message.toolName)) ??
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
function appendMcpContextEstimate(statusText, suffix) {
    if (!suffix || !MCP_STATUS_PREFIX.test(statusText) || statusText.includes("% of context)")) {
        return statusText;
    }
    return `${statusText}${suffix}`;
}
function formatNoProviderWarningLine(width, theme) {
    const warningText = theme.fg("warning", NO_PROVIDER_WARNING_TEXT);
    return truncateToWidth(warningText, width, theme.fg("warning", "..."));
}
function wrapFooterSegments(segments, separator, width, theme) {
    const rows = [];
    let row = "";
    for (const segment of segments) {
        if (visibleWidth(segment) === 0)
            continue;
        const joined = row ? `${row}${separator}${segment}` : segment;
        if (visibleWidth(joined) <= width) {
            row = joined;
            continue;
        }
        if (row)
            rows.push(row);
        row = truncateToWidth(segment, width, theme.fg("dim", "..."));
    }
    if (row)
        rows.push(row);
    return rows;
}
export function formatReauthWarningLine(providers, width, theme) {
    if (providers.length === 0)
        return undefined;
    const fullText = `\u26a0 reauth: ${providers.join(", ")}`;
    const fullStyled = theme.fg("warning", fullText);
    if (visibleWidth(fullStyled) <= width)
        return fullStyled;
    const shortLabels = providers.map((p) => p.split("-").at(-1) ?? p);
    const shortText = `\u26a0 reauth: ${shortLabels.join(", ")}`;
    const shortStyled = theme.fg("warning", shortText);
    if (visibleWidth(shortStyled) <= width)
        return shortStyled;
    const countText = `\u26a0 reauth \u00d7${providers.length}`;
    const countStyled = theme.fg("warning", countText);
    return truncateToWidth(countStyled, width, theme.fg("warning", "..."));
}
function sanitizeCommitSubject(text) {
    return sanitizeStatusText(text.replace(/\p{Cc}/gu, (character) => character === "\r" || character === "\n" || character === "\t" ? " " : ""));
}
function formatTlhInstallNoticeRows(notice, width, theme, mainTrackBehindCount) {
    const label = formatTlhInstallNoticeTrackLabel(notice);
    const isMainRef = notice.kind === "ref" && label === "main";
    const hasMainTrackCommitSha = isMainRef &&
        typeof notice.commitSha === "string" &&
        /^[0-9a-f]{40}$/i.test(notice.commitSha.trim());
    const commitSubject = isMainRef && typeof notice.commitSubject === "string"
        ? sanitizeCommitSubject(notice.commitSubject)
        : "";
    const segments = [`${theme.fg("dim", "TLH ")}${theme.fg("warning", label)}`];
    if (commitSubject) {
        segments.push(theme.fg("dim", commitSubject));
    }
    if (hasMainTrackCommitSha &&
        typeof mainTrackBehindCount === "number" &&
        Number.isSafeInteger(mainTrackBehindCount) &&
        mainTrackBehindCount > 0) {
        segments.push(theme.fg("dim", `${mainTrackBehindCount} commit${mainTrackBehindCount === 1 ? "" : "s"} behind origin/main`));
    }
    return wrapFooterSegments(segments, theme.fg("dim", " • "), width, theme);
}
export function createTlhFooter(pi, ctx, theme, getPrimaryName, footerData, usageOptions = {}, gitCache, installNotice, providerAuthHealth, mainTrackFooterState) {
    let mcpContextEstimateCache;
    let sessionStatsCache;
    return {
        render(width) {
            const model = ctx.model;
            sessionStatsCache = getSessionStats(ctx, model, sessionStatsCache);
            const { totals, contextUsage } = sessionStatsCache;
            const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
            const contextPercentValue = contextUsage?.percent ?? 0;
            const contextPercent = contextUsage?.percent !== null ? contextPercentValue.toFixed(1) : "?";
            const pwdSegments = composeTlhFooterFirstLine({
                cwd: formatHomePath(ctx.sessionManager.getCwd()),
                sessionName: ctx.sessionManager.getSessionName(),
                status: gitCache?.getStatusSnapshot(),
                pullRequest: gitCache?.getPullRequestSnapshot(),
                fallbackBranch: footerData?.getGitBranch?.(),
            });
            const dimSep = theme.fg("dim", " • ");
            const pwdRows = wrapFooterSegments(pwdSegments.map((segment) => theme.fg("dim", segment)), dimSep, width, theme);
            const extensionStatuses = footerData?.getExtensionStatuses?.();
            const hasFastStatus = extensionStatuses?.has(FAST_STATUS_KEY) ?? false;
            const modelOrNoModel = model?.id ?? "no-model";
            const modelPart = modelOrNoModel;
            const primaryName = getPrimaryName();
            const nameSegment = primaryName === DEFAULT_PRIMARY_AGENT
                ? theme.fg("dim", primaryName)
                : theme.fg("accent", primaryName);
            const agentSegments = [theme.fg("dim", "agent: ") + nameSegment, theme.fg("dim", modelPart)];
            if (model?.reasoning) {
                const thinkingLevel = getCurrentThinkingLevel(pi);
                agentSegments.push(theme.fg("dim", thinkingLevel === "off" ? "thinking off" : thinkingLevel));
            }
            const contextPercentDisplay = contextPercent === "?"
                ? `?/${formatCompactTokenCount(contextWindow)}`
                : `${contextPercent}%/${formatCompactTokenCount(contextWindow)}`;
            let contextPercentStr;
            if (contextPercentValue > 90) {
                contextPercentStr = theme.fg("error", contextPercentDisplay);
            }
            else if (contextPercentValue > 70) {
                contextPercentStr = theme.fg("warning", contextPercentDisplay);
            }
            else {
                contextPercentStr = theme.fg("dim", contextPercentDisplay);
            }
            agentSegments.push(contextPercentStr);
            if (hasFastStatus) {
                agentSegments.push(theme.fg("dim", FAST_STATUS_KEY));
            }
            const agentRows = wrapFooterSegments(agentSegments, dimSep, width, theme);
            const subscriptionUsageState = getTlhSubscriptionUsageFooterState(ctx, model, usageOptions);
            const costStr = totals.cost > 0 && !subscriptionUsageState.suppressCost
                ? formatCost(totals.cost)
                : undefined;
            const line3Parts = [];
            if (costStr)
                line3Parts.push(costStr);
            line3Parts.push(...(subscriptionUsageState.segments ?? []));
            const lines = [...pwdRows, ...agentRows];
            if (footerData?.getAvailableProviderCount?.() === 0) {
                lines.push(formatNoProviderWarningLine(width, theme));
            }
            if (providerAuthHealth) {
                const reauthProviders = providerAuthHealth.getReauthProviders();
                const warningLine = formatReauthWarningLine(reauthProviders, width, theme);
                if (warningLine !== undefined)
                    lines.push(warningLine);
            }
            const hasMcpStatus = extensionStatuses
                ? Array.from(extensionStatuses.values()).some((status) => MCP_STATUS_PREFIX.test(sanitizeStatusText(status)))
                : false;
            if (hasMcpStatus) {
                mcpContextEstimateCache = getMcpContextEstimateSuffix(pi, ctx, contextUsage, mcpContextEstimateCache);
            }
            lines.push(...wrapFooterSegments(line3Parts.map((part) => theme.fg("dim", part)), theme.fg("dim", " · "), width, theme));
            const editorText = ctx.ui.getEditorText();
            if (editorText.length > 0 && !ctx.isIdle()) {
                const steerKey = keyText("tui.input.submit") || "enter";
                const queueKey = keyText("app.message.followUp") || "alt+enter";
                const steeringHint = `${theme.fg("dim", steerKey)}${theme.fg("muted", " steer")}`;
                const queueHint = `${theme.fg("dim", queueKey)}${theme.fg("muted", " queue follow-up")}`;
                lines.push(truncateToWidth(`${steeringHint}${theme.fg("muted", " · ")}${queueHint}`, width, theme.fg("dim", "...")));
            }
            if (extensionStatuses && extensionStatuses.size > 0) {
                const visibleStatuses = Array.from(extensionStatuses.entries())
                    .filter(([key]) => key !== FAST_STATUS_KEY)
                    .sort(([a], [b]) => a.localeCompare(b));
                const statusSegments = visibleStatuses
                    .map(([, text]) => appendMcpContextEstimate(sanitizeStatusText(text), mcpContextEstimateCache?.suffix))
                    .filter(Boolean)
                    .map((status) => theme.fg("dim", status));
                lines.push(...wrapFooterSegments(statusSegments, theme.fg("dim", " "), width, theme));
            }
            if (installNotice) {
                lines.push(...formatTlhInstallNoticeRows(installNotice, width, theme, mainTrackFooterState?.behindCount));
            }
            return lines;
        },
        invalidate() { },
        dispose() {
            gitCache?.dispose();
        },
    };
}
