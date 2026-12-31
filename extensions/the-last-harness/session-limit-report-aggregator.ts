import { hasStandaloneUsage } from "../shared/usage.js";
import { basename, dirname, isAbsolute, relative } from "node:path";

import type { TlhUsageCoverage, TlhUsageTotals } from "./tokens-analyzer.js";
import { addUsage, createUsageTotals, normalizeUsage } from "./tokens-analyzer.js";
import type { ParsedSessionFile, SessionLimitWindow } from "./session-limit-report-scan.js";

type AggregationWindow = Pick<SessionLimitWindow, "startMs" | "endMs">;

export type ParsedSessionFileInput = ParsedSessionFile & { filePath: string };

type SessionProviderTotals = {
  /** Per-message `provider`, else the latest `model_change`, else `"unknown"`. */
  provider: string;
  modelId?: string;
  usage: TlhUsageTotals;
};

export type SessionAggregateRow = {
  filePath: string;
  /**
   * `primary` at depth 2 (`<proj>/<file>.jsonl`); `subagent-child` when deeper.
   */
  fileKind: "primary" | "subagent-child";
  /**
   * `basename(cwd)` from the session header or `session_info` when present.
   * Otherwise the Pi-escaped project directory (`--Users-foo-my-project--` → `my-project`).
   * That encoding is lossy: hyphens in path components are indistinguishable from
   * separators, so the fallback keeps the last non-empty segment after replacing `-` with `/`.
   */
  projectLabel: string;
  sessionId?: string;
  /**
   * Latest `session_info.name`, otherwise the session header `name`.
   */
  sessionName?: string;
  providerTotals: SessionProviderTotals[];
  windowTotals: TlhUsageTotals;
  coverage: TlhUsageCoverage;
  malformedLineCount: number;
};

export type SessionAggregateResult = {
  /** Zero-usage files stay so coverage is preserved. */
  rows: SessionAggregateRow[];
  perProviderTotals: SessionProviderTotals[];
  grandTotals: TlhUsageTotals;
  caveats: string[];
};

/**
 * Usage is counted only from entries in the provided files. Discovered-subagent
 * totals embedded in tokens-analyzer output are not included, which prevents
 * double-counting of child session usage. Entries copied into forked sessions
 * (same id and timestamp) count once, with ancestry breaking header time ties.
 */
export function aggregateSessionUsage(
  window: AggregationWindow,
  sessionsRoot: string,
  parsedFiles: ParsedSessionFileInput[],
  scanCaveats: string[] = [],
): SessionAggregateResult {
  const caveats: string[] = [...scanCaveats];
  const providerTotalsMap = new Map<string, SessionProviderTotals>();
  const grandTotals = createUsageTotals();
  const seenEntries = new Set<string>();

  // Restore caller order for caveats and rows with equal token totals.
  const visited = sessionVisitOrder(parsedFiles)
    .map(({ file, index }) => {
      const fileCaveats: string[] = [];
      const row = aggregateFile(window, sessionsRoot, file, fileCaveats, seenEntries);
      return { index, row, fileCaveats };
    })
    .sort((a, b) => a.index - b.index);
  const rows = visited.map(({ row }) => row);
  caveats.push(...visited.flatMap(({ fileCaveats }) => fileCaveats));

  for (const row of rows) {
    for (const pt of row.providerTotals) {
      const existing = providerTotalsMap.get(pt.provider);
      if (existing) {
        addUsage(existing.usage, pt.usage);
      } else {
        providerTotalsMap.set(pt.provider, {
          provider: pt.provider,
          modelId: pt.modelId,
          usage: { ...pt.usage },
        });
      }
    }

    addUsage(grandTotals, row.windowTotals);
  }

  rows.sort((a, b) => b.windowTotals.totalTokens - a.windowTotals.totalTokens);

  const perProviderTotals = [...providerTotalsMap.values()].sort(
    (a, b) => b.usage.totalTokens - a.usage.totalTokens,
  );

  return { rows, perProviderTotals, grandTotals, caveats };
}

type SessionVisit = { file: ParsedSessionFileInput; index: number; parentSession?: string };

function sessionVisitOrder(files: ParsedSessionFileInput[]): SessionVisit[] {
  const byStart = new Map<number, SessionVisit[]>();
  for (const [index, file] of files.entries()) {
    const header = file.entries.find((entry) => entry.type === "session");
    const ms = typeof header?.timestamp === "string" ? Date.parse(header.timestamp) : NaN;
    const start = Number.isFinite(ms) ? ms : Infinity;
    const parentSession =
      typeof header?.parentSession === "string" ? header.parentSession : undefined;
    const group = byStart.get(start) ?? [];
    group.push({ file, index, parentSession });
    byStart.set(start, group);
  }

  return [...byStart].sort(([a], [b]) => a - b).flatMap(([, group]) => ancestorsFirst(group));
}

function ancestorsFirst(group: SessionVisit[]): SessionVisit[] {
  if (group.length < 2 || !group.some((visit) => visit.parentSession)) return group;

  // Pick the first file in caller order whose parent isn't waiting in this group.
  const pending = new Set(group.map(({ file }) => file.filePath));
  const ordered: SessionVisit[] = [];
  while (group.length > 0) {
    const next = group.findIndex(
      ({ parentSession }) => !parentSession || !pending.has(parentSession),
    );
    if (next === -1) return ordered.concat(group); // Cyclic ancestry: keep the remaining order.
    const [visit] = group.splice(next, 1);
    pending.delete(visit.file.filePath);
    ordered.push(visit);
  }
  return ordered;
}

/** Records a spend-bearing entry; true when an earlier file or line already had it. */
function isCopiedEntry(entry: Record<string, unknown>, seenEntries: Set<string>): boolean {
  if (typeof entry.id !== "string") return false;
  const key = JSON.stringify([entry.id, entry.timestamp]);
  if (seenEntries.has(key)) return true;
  seenEntries.add(key);
  return false;
}

function aggregateFile(
  window: AggregationWindow,
  sessionsRoot: string,
  file: ParsedSessionFileInput,
  caveats: string[],
  seenEntries: Set<string>,
): SessionAggregateRow {
  const { filePath, entries, malformedLineCount } = file;

  const fileKind = classifyFileKind(filePath, sessionsRoot);

  let sessionId: string | undefined;
  let sessionHeaderName: string | undefined;
  let sessionInfoName: string | undefined;
  let sessionCwd: string | undefined;
  let currentProvider = "unknown";
  let currentModelId: string | undefined;

  const providerUsageMap = new Map<string, SessionProviderTotals>();
  const windowTotals = createUsageTotals();
  const coverage: TlhUsageCoverage = { assistantMessages: 0, withUsage: 0, withoutUsage: 0 };

  for (const entry of entries) {
    if (entry.type === "session") {
      if (sessionId === undefined && typeof entry.id === "string") {
        sessionId = entry.id;
      }
      if (sessionHeaderName === undefined && typeof entry.name === "string") {
        sessionHeaderName = entry.name;
      }
      if (sessionCwd === undefined && typeof entry.cwd === "string" && entry.cwd.length > 0) {
        sessionCwd = entry.cwd;
      }
      continue;
    }

    if (entry.type === "session_info") {
      // session_info records user-visible renames; later entry wins.
      if (typeof entry.name === "string" && entry.name.length > 0) {
        sessionInfoName = entry.name;
      }
      if (sessionCwd === undefined && typeof entry.cwd === "string" && entry.cwd.length > 0) {
        sessionCwd = entry.cwd;
      }
      continue;
    }

    if (entry.type === "model_change") {
      if (typeof entry.provider === "string" && entry.provider.length > 0) {
        currentProvider = entry.provider;
      }
      currentModelId = typeof entry.modelId === "string" ? entry.modelId : undefined;
      continue;
    }

    // Non-turn spend (matches upstream Pi footer): usage entries, toolResult
    // messages, compaction/branch_summary. Adds tokens/cost but no turn counts.
    let nonTurnSource: Record<string, unknown> | undefined;
    if (hasStandaloneUsage(entry.type)) {
      nonTurnSource = entry;
    } else if (
      entry.type === "message" &&
      isRecord(entry.message) &&
      entry.message.role === "toolResult"
    ) {
      nonTurnSource = entry.message;
    }
    if (nonTurnSource) {
      const entryTs = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
      if (!Number.isFinite(entryTs) || entryTs < window.startMs || entryTs > window.endMs) {
        continue;
      }
      if (isCopiedEntry(entry, seenEntries)) continue;
      const usage = normalizeUsage(nonTurnSource.usage);
      if (usage) {
        const src = nonTurnSource;
        const provider =
          typeof src.provider === "string" && src.provider.length > 0
            ? src.provider
            : currentProvider;
        const modelId =
          typeof src.model === "string" && src.model.length > 0 ? src.model : currentModelId;
        const counts = { turns: 0, assistantMessages: 0 };
        const existing = providerUsageMap.get(provider);
        if (existing) {
          addUsage(existing.usage, usage, counts);
        } else {
          const providerTotals = createUsageTotals();
          addUsage(providerTotals, usage, counts);
          providerUsageMap.set(provider, { provider, modelId, usage: providerTotals });
        }
        addUsage(windowTotals, usage, counts);
      }
      continue;
    }

    if (entry.type !== "message") {
      continue;
    }

    const message = entry.message;
    if (!isRecord(message) || message.role !== "assistant") {
      continue;
    }

    const entryTs = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    if (!Number.isFinite(entryTs) || entryTs < window.startMs || entryTs > window.endMs) {
      continue;
    }
    if (isCopiedEntry(entry, seenEntries)) continue;

    coverage.assistantMessages += 1;

    const usage = normalizeUsage(message.usage);
    if (usage) {
      coverage.withUsage += 1;

      // Prefer per-message provider/model (authoritative, branch-aware); fall back
      // to the most recent model_change tracking when the message fields are absent.
      const msgProvider =
        typeof message.provider === "string" && (message.provider as string).length > 0
          ? (message.provider as string)
          : undefined;
      const msgModel =
        typeof message.model === "string" && (message.model as string).length > 0
          ? (message.model as string)
          : undefined;
      const turnProvider = msgProvider ?? currentProvider;
      const turnModelId = msgModel ?? currentModelId;

      const existing = providerUsageMap.get(turnProvider);
      if (existing) {
        addUsage(existing.usage, usage, { turns: 1, assistantMessages: 1 });
        existing.modelId = turnModelId;
      } else {
        const providerTotals = createUsageTotals();
        addUsage(providerTotals, usage, { turns: 1, assistantMessages: 1 });
        providerUsageMap.set(turnProvider, {
          provider: turnProvider,
          modelId: turnModelId,
          usage: providerTotals,
        });
      }

      addUsage(windowTotals, usage, { turns: 1, assistantMessages: 1 });
    } else {
      coverage.withoutUsage += 1;
      windowTotals.turns += 1;
      windowTotals.assistantMessages += 1;
    }
  }

  if (coverage.withoutUsage > 0) {
    caveats.push(
      `${basename(filePath)}: ${coverage.withoutUsage} of ${coverage.assistantMessages} in-window assistant message(s) had no usage data`,
    );
  }
  if (malformedLineCount > 0) {
    caveats.push(`${basename(filePath)}: ${malformedLineCount} malformed line(s) skipped`);
  }

  const providerTotals = [...providerUsageMap.values()].sort(
    (a, b) => b.usage.totalTokens - a.usage.totalTokens,
  );

  const projectLabel = sessionCwd
    ? basename(sessionCwd)
    : deriveProjectLabel(filePath, sessionsRoot);

  const sessionName = sessionInfoName ?? sessionHeaderName;

  return {
    filePath,
    fileKind,
    projectLabel,
    sessionId,
    sessionName,
    providerTotals,
    windowTotals,
    coverage,
    malformedLineCount,
  };
}

function isOutsideRoot(rel: string): boolean {
  return rel === ".." || rel.startsWith("../") || isAbsolute(rel);
}

function classifyFileKind(filePath: string, sessionsRoot: string): SessionAggregateRow["fileKind"] {
  const rel = relative(sessionsRoot, filePath);
  // Files outside the sessions root (e.g. `--session <path>`) are standalone primary sessions.
  if (isOutsideRoot(rel)) return "primary";
  // Supported sessions roots are POSIX paths; splitting on `/` is intentional.
  const parts = rel.split("/").filter((p) => p.length > 0);
  return parts.length <= 2 ? "primary" : "subagent-child";
}

function deriveProjectLabel(filePath: string, sessionsRoot: string): string {
  const rel = relative(sessionsRoot, filePath);
  if (isOutsideRoot(rel)) return basename(dirname(filePath));
  const parts = rel.split("/").filter((p) => p.length > 0);
  const projDir = parts[0] ?? "";
  return decodeProjectDirName(projDir);
}

export function decodeProjectDirName(dirName: string): string {
  if (dirName.startsWith("--") && dirName.endsWith("--") && dirName.length > 4) {
    const inner = dirName.slice(2, -2);
    const segments = inner.split("-").filter((s) => s.length > 0);
    const lastSegment = segments[segments.length - 1];
    return lastSegment ?? dirName;
  }
  return dirName;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
