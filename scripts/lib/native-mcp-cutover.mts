// One-time cutover from the pi-mcp-adapter to Pi built-in MCP. `planNativeMcpCutover`
// reads files but never writes; `applyNativeMcpWrite` performs the global
// `<agent-dir>/mcp.json` write (backup first). Called from merge-settings, which
// commits the settings change (adapter removal + completion marker) afterwards.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";

import {
  packageEntryDisablesExtensions,
  packageIdentity,
  packageSourceOf,
} from "./default-extensions.mjs";
import { convertGlobalAdapterConfig } from "./native-mcp-convert.mjs";
import type { AdapterFormat, NativeMcpConversionReport } from "./native-mcp-convert.mjs";
import { backupPathWithTimestamp, readRegularFileForBackup } from "./tlh-install-utils.mjs";
import { writeSafeProfileFile } from "./tlh-safe-profile-write.mjs";

type JsonObject = Record<string, unknown>;

export const NATIVE_MCP_CUTOVER_DOCS_URL =
  "https://github.com/diegopetrucci/the-last-harness/blob/main/docs/install.md#native-mcp-cutover";

const ADAPTER_IDENTITIES = new Set(
  [
    "npm:@diegopetrucci/pi-mcp-adapter",
    "npm:pi-mcp-adapter",
    "git:github.com/diegopetrucci/pi-mcp-adapter",
    "git:github.com/nicobailon/pi-mcp-adapter",
  ].map((source) => packageIdentity(source)),
);
const ADAPTER_DISABLED_ALIASES = new Set(["mcporter", "pi-mcp-adapter", "mcp-adapter"]);
export const BUILTIN_MCP_EXCLUSION = "-builtin:mcp";

/** `none`: no adapter selection was active, so nothing is converted (never widen MCP access). */
export type RecordedAdapterFormat = AdapterFormat | "none";

export const NATIVE_MCP_PENDING_FILE = ".tlh-native-mcp-cutover.pending.json";

/** Recorded before `mcp.json` is written so a retry never converts its own output. */
export interface NativeMcpPendingState {
  adapterFormat: AdapterFormat;
  /** sha256 of mcp.json before the write, or "absent". */
  sourceSha256: string;
  writtenSha256: string;
  backupPath?: string;
}

export interface NativeMcpWrite {
  path: string;
  text: string;
  pending: NativeMcpPendingState;
  /** Existing file mode, or 0600 when the file is created. */
  mode: number;
  backupPath?: string;
}

export interface NativeMcpCutoverPlan {
  /** Human-readable settings changes, in the `changes` list format. */
  changes: string[];
  write?: NativeMcpWrite;
  adapterFormat: RecordedAdapterFormat;
  removedAdapterEntries: number;
  report?: NativeMcpConversionReport;
  skipReason?: string;
  /** Cutover deferred for this run (no marker, adapter kept); the message is the full warning. */
  deferred?: string;
  /** Set when a pending file from an interrupted earlier run decided the outcome. */
  previousRun?: { kind: "completed" | "user-edited" | "malformed"; backupPath?: string };
  withdrewBuiltinMcpExclusion: boolean;
  unmarkedBuiltinMcpExclusion: boolean;
}

function isPlainObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isAdapterEntry(entry: unknown): boolean {
  const identity = packageIdentity(entry);
  return identity !== undefined && ADAPTER_IDENTITIES.has(identity);
}

type VersionClass = "v5" | "pre-v5";

function classify(major: number): VersionClass {
  return major >= 5 ? "v5" : "pre-v5";
}

function declaredClass(source: string): VersionClass | undefined {
  const trimmed = source.trim();
  let raw: string | undefined;
  if (trimmed.startsWith("npm:")) {
    const identity = packageIdentity(trimmed);
    if (!identity) return undefined;
    const name = identity.slice("npm:".length);
    const spec = trimmed.slice("npm:".length);
    if (spec.startsWith(`${name}@`)) raw = spec.slice(name.length + 1);
  } else {
    raw = trimmed.match(/@([^@/]+)$/)?.[1];
    raw = raw?.replace(/^tlh-/, "");
  }
  const match = raw?.match(/^v?(\d+)\.\d+\.\d+(?:-\d+)?$/);
  return match ? classify(Number(match[1])) : undefined;
}

function installedClass(agentDir: string, source: string): VersionClass | undefined {
  const identity = packageIdentity(source);
  if (!identity?.startsWith("npm:")) return undefined;
  const name = identity.slice("npm:".length);
  const path = join(agentDir, "npm", "node_modules", name, "package.json");
  try {
    if (lstatSync(path).isSymbolicLink()) return undefined;
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isPlainObject(raw) || raw.name !== name || typeof raw.version !== "string") {
      return undefined;
    }
    const match = raw.version.match(/^v?(\d+)\.\d+\.\d+/);
    return match ? classify(Number(match[1])) : undefined;
  } catch {
    return undefined;
  }
}

/** Adapter package entries the profile actually loaded: present, not opted out, not filtered off. */
export function activeAdapterSelections(settings: JsonObject): unknown[] {
  const tlh = isPlainObject(settings.tlh) ? settings.tlh : {};
  const optedOut =
    Array.isArray(tlh.disabledDefaultExtensions) &&
    tlh.disabledDefaultExtensions.some(
      (id: unknown) => typeof id === "string" && ADAPTER_DISABLED_ALIASES.has(id.trim()),
    );
  if (optedOut || !Array.isArray(settings.packages)) return [];
  return settings.packages.filter(
    (entry: unknown) => isAdapterEntry(entry) && !packageEntryDisablesExtensions(entry),
  );
}

/** Declared exact version, else installed version; anything unresolved or conflicting is unknown. */
export function detectAdapterFormat(
  selections: readonly unknown[],
  agentDir: string,
): AdapterFormat {
  if (selections.length === 0) return "unknown";
  const classes = new Set<VersionClass>();
  for (const entry of selections) {
    const source = packageSourceOf(entry);
    if (!source) return "unknown";
    const declared = declaredClass(source);
    const installed = installedClass(agentDir, source);
    if (declared && installed && declared !== installed) return "unknown";
    const resolved = declared ?? installed;
    if (!resolved) return "unknown";
    classes.add(resolved);
  }
  return classes.size === 1 ? [...classes][0]! : "unknown";
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function currentSha(path: string): string {
  if (!existsSync(path)) return "absent";
  try {
    return sha256(readFileSync(path));
  } catch {
    return "unreadable";
  }
}

const FORMATS: readonly string[] = ["v5", "pre-v5", "unknown"];

function readPending(agentDir: string): NativeMcpPendingState | "malformed" | undefined {
  const path = join(agentDir, NATIVE_MCP_PENDING_FILE);
  try {
    lstatSync(path);
  } catch {
    return undefined;
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      isPlainObject(raw) &&
      typeof raw.adapterFormat === "string" &&
      FORMATS.includes(raw.adapterFormat) &&
      typeof raw.sourceSha256 === "string" &&
      typeof raw.writtenSha256 === "string" &&
      (raw.backupPath === undefined || typeof raw.backupPath === "string")
    ) {
      return {
        adapterFormat: raw.adapterFormat as AdapterFormat,
        sourceSha256: raw.sourceSha256,
        writtenSha256: raw.writtenSha256,
        ...(raw.backupPath === undefined ? {} : { backupPath: raw.backupPath }),
      };
    }
  } catch {
    // fall through
  }
  return "malformed";
}

/** Remove a leftover pending file (after the marker commit, or when the marker already exists). */
export function clearNativeMcpPending(agentDir: string): void {
  try {
    unlinkSync(join(agentDir, NATIVE_MCP_PENDING_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(
        `merge-settings: could not remove ${NATIVE_MCP_PENDING_FILE}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export function isNativeMcpCutoverComplete(settings: unknown): boolean {
  return (
    isPlainObject(settings) &&
    isPlainObject(settings.tlh) &&
    isPlainObject(settings.tlh.nativeMcpCutover) &&
    settings.tlh.nativeMcpCutover.completed === true
  );
}

/**
 * Plan the cutover. `existing` is the pre-merge settings (used for detection);
 * `next` is the merged settings, mutated in place when the cutover applies.
 * Returns undefined when the marker is present or settings cannot carry one.
 */
export function planNativeMcpCutover({
  existing,
  next,
  agentDir,
  homeDir,
  env,
  applied,
}: {
  /** Conversion already applied earlier in this process; reuse it, never re-convert. */
  applied?: {
    adapterFormat: RecordedAdapterFormat;
    report?: NativeMcpConversionReport | undefined;
  };
  existing: JsonObject;
  next: JsonObject;
  agentDir: string;
  homeDir: string;
  env: Record<string, string | undefined>;
}): NativeMcpCutoverPlan | undefined {
  if (isNativeMcpCutoverComplete(existing)) return undefined;
  if (next.tlh !== undefined && !isPlainObject(next.tlh)) return undefined;

  const selections = activeAdapterSelections(existing);
  let adapterFormat: RecordedAdapterFormat =
    selections.length === 0 ? "none" : detectAdapterFormat(selections, agentDir);

  const targetPath = join(agentDir, "mcp.json");
  let convert = adapterFormat !== "none";
  let previousRun: NativeMcpCutoverPlan["previousRun"];
  if (applied) {
    adapterFormat = applied.adapterFormat;
    convert = false;
  } else {
    const pending = readPending(agentDir);
    if (pending === "malformed") {
      convert = false;
      previousRun = { kind: "malformed" };
    } else if (pending) {
      adapterFormat = pending.adapterFormat;
      const current = currentSha(targetPath);
      const backup = pending.backupPath === undefined ? {} : { backupPath: pending.backupPath };
      if (current === pending.writtenSha256) {
        convert = false;
        previousRun = { kind: "completed", ...backup };
      } else if (current !== pending.sourceSha256) {
        convert = false;
        previousRun = { kind: "user-edited", ...backup };
      }
    }
  }

  let targetKind: "absent" | "regular" | "other" = "absent";
  try {
    targetKind = lstatSync(targetPath).isFile() ? "regular" : "other";
  } catch {
    // absent
  }
  const deferredPlan = (deferred: string): NativeMcpCutoverPlan => ({
    changes: [],
    adapterFormat,
    removedAdapterEntries: 0,
    withdrewBuiltinMcpExclusion: false,
    unmarkedBuiltinMcpExclusion: false,
    deferred,
  });
  if (convert && targetKind === "other") {
    return deferredPlan(
      `${targetPath} is a symlink or not a regular file, so the MCP cutover was skipped and the adapter was kept. Replace it with a regular file and run install or update again. See ${NATIVE_MCP_CUTOVER_DOCS_URL}`,
    );
  }

  const plan: NativeMcpCutoverPlan = {
    changes: [],
    adapterFormat,
    removedAdapterEntries: 0,
    withdrewBuiltinMcpExclusion: false,
    unmarkedBuiltinMcpExclusion: false,
    ...(previousRun ? { previousRun } : {}),
  };
  if (applied?.report) plan.report = applied.report;

  let converted: ReturnType<typeof convertGlobalAdapterConfig> | undefined;
  if (convert) {
    try {
      converted = convertGlobalAdapterConfig({
        agentDir,
        homeDir,
        adapterFormat: adapterFormat as AdapterFormat,
        env,
      });
    } catch (error) {
      // Name only the path and error code; never file contents.
      const { code, path } = error as NodeJS.ErrnoException;
      return deferredPlan(
        `MCP cutover skipped for this run: could not read MCP config${typeof path === "string" ? ` ${path}` : ""} (${code ?? "unknown error"}); the adapter was kept. Fix the file's permissions or type and run install or update again. See ${NATIVE_MCP_CUTOVER_DOCS_URL}`,
      );
    }
  }
  if (converted?.kind === "skip") {
    plan.skipReason = converted.reason;
  } else if (converted) {
    plan.report = converted.report;
    const target = converted.targetPath;
    const present = existsSync(target);
    const r = converted.report;
    // Skip formatting-only rewrites (and never create an empty mcp.json): write only when
    // something was converted/disabled/omitted, adapter-only keys were dropped, or a new
    // file must carry kept servers.
    const hasChanges =
      r.serversConverted + r.serversDisabledForSafety + r.serversOmitted > 0 ||
      r.adapterOnlyTopLevelKeys.length > 0 ||
      Object.keys(r.droppedFields).length > 0 ||
      (!present && r.serversKeptVerbatim > 0);
    if (converted.changed && hasChanges) {
      const backupPath = present ? backupPathWithTimestamp(target) : undefined;
      plan.write = {
        path: target,
        text: converted.text,
        mode: present ? lstatSync(target).mode & 0o777 : 0o600,
        pending: {
          adapterFormat: adapterFormat as AdapterFormat,
          sourceSha256: currentSha(target),
          writtenSha256: sha256(converted.text),
          ...(backupPath ? { backupPath } : {}),
        },
        ...(backupPath ? { backupPath } : {}),
      };
      plan.changes.push(`convert MCP adapter config into ${target}`);
    }
  }

  if (Array.isArray(next.packages)) {
    const kept = next.packages.filter((entry: unknown) => !isAdapterEntry(entry));
    plan.removedAdapterEntries = next.packages.length - kept.length;
    if (plan.removedAdapterEntries > 0) {
      next.packages = kept;
      plan.changes.push(`remove ${plan.removedAdapterEntries} MCP adapter package entries`);
    }
  }

  const tlh: JsonObject = isPlainObject(next.tlh) ? next.tlh : {};
  next.tlh = tlh;
  if (Array.isArray(tlh.disabledDefaultExtensions)) {
    const before = tlh.disabledDefaultExtensions;
    const kept = before.filter(
      (id: unknown) => !(typeof id === "string" && ADAPTER_DISABLED_ALIASES.has(id.trim())),
    );
    if (kept.length !== before.length) {
      if (kept.length === 0) delete tlh.disabledDefaultExtensions;
      else tlh.disabledDefaultExtensions = kept;
      plan.changes.push("prune retired MCP adapter default-extension opt-outs");
    }
  }
  if (isPlainObject(tlh.defaultExtensionProvenance)) {
    const provenance = tlh.defaultExtensionProvenance;
    if (Array.isArray(provenance.managedPackageIdentities)) {
      const before = provenance.managedPackageIdentities;
      const kept = before.filter(
        (identity: unknown) =>
          !(
            typeof identity === "string" &&
            (ADAPTER_IDENTITIES.has(identity) || ADAPTER_IDENTITIES.has(packageIdentity(identity)))
          ),
      );
      if (kept.length !== before.length) {
        provenance.managedPackageIdentities = kept;
        plan.changes.push("drop MCP adapter default-extension provenance");
      }
    }
  }
  if (Object.hasOwn(tlh, "mcpAdapter")) {
    delete tlh.mcpAdapter;
    plan.changes.push("remove tlh.mcpAdapter settings");
  }

  tlh.nativeMcpCutover = { completed: true, adapterFormat };
  plan.changes.push(`record native MCP cutover completion (adapter format: ${adapterFormat})`);
  return plan;
}

/** After a failed write: drop the pending file if mcp.json is still what it recorded, so the next run converts normally. */
export function discardPendingIfSourceUnchanged(write: NativeMcpWrite): void {
  if (currentSha(write.path) === write.pending.sourceSha256) {
    clearNativeMcpPending(join(write.path, ".."));
  }
}

/** Write the converted global config, backing up an existing file first. Throws on failure. */
export function applyNativeMcpWrite(write: NativeMcpWrite): void {
  const dir = join(write.path, "..");
  mkdirSync(dir, { recursive: true });
  const config = { agentDir: dir };
  if (write.backupPath) {
    const previous = readRegularFileForBackup(write.path, "MCP config");
    writeSafeProfileFile(
      config,
      basename(write.backupPath),
      previous.content,
      "MCP config backup",
      {
        mode: previous.mode,
      },
    );
  }
  // Recorded before the write so an interrupted run never converts its own output.
  writeSafeProfileFile(
    config,
    NATIVE_MCP_PENDING_FILE,
    `${JSON.stringify(write.pending, null, 2)}\n`,
    "MCP cutover pending state",
    { mode: 0o600 },
  );
  // Known limit: no lock covers this write; two concurrent installs could interleave.
  writeSafeProfileFile(config, basename(write.path), write.text, "MCP config", {
    mode: write.mode,
  });
}

/** Concise, count-only summary lines. `dryRun` switches to "would" wording. */
export function summarizeNativeMcpCutover(
  plan: NativeMcpCutoverPlan,
  { dryRun, settingsBackupPath }: { dryRun: boolean; settingsBackupPath?: string | undefined },
): { info: string[]; warnings: string[] } {
  const info: string[] = [];
  const warnings: string[] = [];
  const will = dryRun ? "Would" : "";
  const word = (past: string, present: string) => (dryRun ? present : past);
  const report = plan.report;
  if (plan.write && report) {
    info.push(
      `${will ? "Would convert" : "Converted"} MCP config into ${plan.write.path}: ` +
        `${report.serversConverted} converted, ${report.serversKeptVerbatim} kept, ` +
        `${report.serversDisabledForSafety} disabled for safety, ${report.serversOmitted} omitted.`,
    );
    if (plan.write.backupPath) {
      info.push(
        `${dryRun ? "Would back up" : "Backed up"} previous MCP config to: ${plan.write.backupPath}`,
      );
    }
  }
  if (plan.deferred) warnings.push(plan.deferred);
  const prev = plan.previousRun;
  const backupNote = prev?.backupPath ? ` Backup of the original: ${prev.backupPath}.` : "";
  if (prev?.kind === "completed") {
    info.push(
      `MCP config was already converted by a previous run; finishing the adapter removal.${backupNote}`,
    );
  } else if (prev?.kind === "user-edited") {
    warnings.push(
      `mcp.json differs from what an interrupted MCP cutover recorded (edited or replaced since), so it was left as-is and not converted.${backupNote} See ${NATIVE_MCP_CUTOVER_DOCS_URL}`,
    );
  } else if (prev?.kind === "malformed") {
    warnings.push(
      `${NATIVE_MCP_PENDING_FILE} is unreadable, so MCP config was not converted again; check mcp.json against its latest backup. See ${NATIVE_MCP_CUTOVER_DOCS_URL}`,
    );
  }
  if (plan.removedAdapterEntries > 0) {
    info.push(
      `${word("Removed", "Would remove")} ${plan.removedAdapterEntries} MCP adapter package ` +
        `${plan.removedAdapterEntries === 1 ? "entry" : "entries"} from settings.`,
    );
  }
  const removed = plan.removedAdapterEntries > 0;
  if (removed && settingsBackupPath) {
    info.push(`Backed up previous settings to: ${settingsBackupPath}`);
  }
  if (plan.withdrewBuiltinMcpExclusion) {
    info.push(
      `${word("Withdrew", "Would withdraw")} the TLH-managed ${BUILTIN_MCP_EXCLUSION} exclusion.`,
    );
  }
  if (report && report.serversNeedingOAuthSignIn > 0) {
    info.push("OAuth servers need sign-in again: run `/mcp login <server>` in tlh.");
  }
  if (plan.skipReason) {
    warnings.push(
      `MCP config was not converted (${plan.skipReason}, adapter format: ${plan.adapterFormat}); ` +
        `your existing MCP files were left untouched. See ${NATIVE_MCP_CUTOVER_DOCS_URL}`,
    );
  }
  if (plan.unmarkedBuiltinMcpExclusion) {
    warnings.push(
      `settings.json extensions contains "${BUILTIN_MCP_EXCLUSION}", which disables Pi MCP. ` +
        `Remove that entry from the isolated settings.json to use MCP servers.`,
    );
  }
  if (info.length > 0) info.push(`Details: ${NATIVE_MCP_CUTOVER_DOCS_URL}`);
  return { info, warnings };
}
