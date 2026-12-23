// Project-scope conversion of the pi-mcp-adapter's project layers into Pi native
// `<project>/.pi/mcp.json`. `planProjectConversion` reads files only;
// `applyProjectConversion` writes (backup first, atomic, mode preserved). Root
// `.mcp.json` (shared with other clients) and `.pi/mcp-adapter.json` are never
// written. Output is count-only: no server names, URLs, or values.
import { lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import {
  ADAPTER_ONLY_KEYS,
  convertAdapterLayers,
  parseLoose,
  type AdapterFormat,
  type ConfigLayer,
  type NativeMcpConversionReport,
  type ProjectOverrideStats,
} from "./native-mcp-convert.mjs";
import { NATIVE_MCP_CUTOVER_DOCS_URL } from "./native-mcp-cutover.mjs";
import { backupPathWithTimestamp, readRegularFileForBackup } from "./tlh-install-utils.mjs";
import { writeSafeProfileFile } from "./tlh-safe-profile-write.mjs";

type Rec = Record<string, unknown>;

const isRec = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface ProjectConversionPlan {
  projectDir: string;
  targetPath: string;
  adapterFormat: AdapterFormat;
  /** Project config files found, relative to the project directory. */
  sources: string[];
  status: "convert" | "unchanged" | "no-config" | "unknown-format";
  text?: string;
  mode: number;
  backupPath?: string;
  report?: NativeMcpConversionReport;
  /** Transport-less overrides of user-level servers (counts only). */
  overrides?: ProjectOverrideStats;
  /** Servers only defined in root `.mcp.json` that an adapter overlay changes (manual step). */
  rootOverlayServers: number;
  /** Adapter-only top-level keys found in `.pi/mcp-adapter.json` (names only). */
  adapterKeys: string[];
}

export interface PlanProjectInput {
  projectDir: string;
  adapterFormat: AdapterFormat;
  homeDir: string;
  agentDir: string;
}

function refuse(path: string, what: string): never {
  throw new Error(`refusing to use ${what} that is a symlink or not a regular file: ${path}`);
}

/** Read a regular file; undefined when absent. Symlinks and other types are refused. */
function readProjectFile(path: string, what: string): string | undefined {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!stats.isFile()) refuse(path, what);
  return readFileSync(path, "utf8");
}

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function parseOrUndefined(text: string): Rec | undefined {
  try {
    return parseLoose(text);
  } catch {
    return undefined;
  }
}

function serverMap(value: Rec | undefined): Rec {
  const servers = value?.mcpServers ?? value?.["mcp-servers"];
  return isRec(servers) ? servers : {};
}

function hasTransport(entry: unknown): boolean {
  return (
    isRec(entry) &&
    (typeof entry.command === "string" ||
      typeof entry.url === "string" ||
      typeof entry.socket === "string")
  );
}

function adapterKeysOf(value: Rec | undefined): string[] {
  return value ? ADAPTER_ONLY_KEYS.filter((key) => value[key] !== undefined) : [];
}

/** Global adapter `settings.approveTools` also applied to project servers; carry it so the result never widens. */
function globalApproveToolsLayer(
  homeDir: string,
  agentDir: string,
  v5: boolean,
): ConfigLayer | undefined {
  const paths = [join(homeDir, ".config", "mcp", "mcp.json")];
  if (v5) paths.push(join(agentDir, "mcp-adapter.json"));
  let approve: unknown;
  for (const path of paths) {
    const text = readOptional(path);
    const value = text === undefined ? undefined : parseOrUndefined(text);
    if (isRec(value?.settings) && value.settings.approveTools !== undefined) {
      approve = value.settings.approveTools;
    }
  }
  return approve === undefined
    ? undefined
    : {
        id: "global-settings",
        format: "adapter",
        value: { settings: { approveTools: approve } },
      };
}

/** Plan the conversion for one project. Throws on refusal (symlink/non-regular files, unreadable target). */
export function planProjectConversion(input: PlanProjectInput): ProjectConversionPlan {
  const projectDir = resolve(input.projectDir);
  let dirStats;
  try {
    dirStats = statSync(projectDir);
  } catch {
    throw new Error(`project directory not found: ${projectDir}`);
  }
  if (!dirStats.isDirectory()) throw new Error(`project path is not a directory: ${projectDir}`);

  const piDir = join(projectDir, ".pi");
  const targetPath = join(piDir, "mcp.json");
  const overlayPath = join(piDir, "mcp-adapter.json");
  const v5 = input.adapterFormat === "v5";
  const plan: ProjectConversionPlan = {
    projectDir,
    targetPath,
    adapterFormat: input.adapterFormat,
    sources: [],
    status: "no-config",
    mode: 0o600,
    rootOverlayServers: 0,
    adapterKeys: [],
  };

  const targetText = readProjectFile(targetPath, ".pi/mcp.json");
  // Pre-v5 adapters never read `.pi/mcp-adapter.json`; it is ignored there.
  const overlayText = v5 ? readProjectFile(overlayPath, ".pi/mcp-adapter.json") : undefined;
  if (targetText !== undefined) plan.sources.push(".pi/mcp.json");
  if (overlayText !== undefined) plan.sources.push(".pi/mcp-adapter.json");
  if (plan.sources.length === 0) return plan;
  if (input.adapterFormat === "unknown") {
    plan.status = "unknown-format";
    return plan;
  }

  const targetBlank = targetText === undefined || targetText.trim() === "";
  const target = targetBlank ? undefined : parseOrUndefined(targetText);
  if (!targetBlank && !target) {
    throw new Error(`${targetPath} could not be parsed as JSON; fix it before converting`);
  }
  const overlayBlank = overlayText === undefined || overlayText.trim() === "";
  const overlay = overlayBlank ? undefined : parseOrUndefined(overlayText);
  const unreadableLayers = !overlayBlank && !overlay ? 1 : 0;
  plan.adapterKeys = adapterKeysOf(overlay);

  const layers: ConfigLayer[] = [];
  const approveLayer = globalApproveToolsLayer(input.homeDir, input.agentDir, v5);
  if (approveLayer) layers.push(approveLayer);
  if (target) {
    layers.push({
      id: "project-native",
      format: v5 ? "native" : "adapter",
      value: target,
    });
  }
  if (overlay) layers.push({ id: "project-adapter", format: "adapter", value: overlay });

  // User-level native servers a transport-less project entry may override (read only).
  const userText = readOptional(join(input.agentDir, "mcp.json"));
  const userServers = serverMap(userText === undefined ? undefined : parseOrUndefined(userText));

  // Servers that only root `.mcp.json` defines cannot be converted (it is never written).
  const rootText = readOptional(join(projectDir, ".mcp.json"));
  const root = rootText === undefined ? undefined : parseOrUndefined(rootText);
  if (root) {
    const rootNames = new Set(Object.keys(serverMap(root)));
    const nativeNames = new Set(v5 ? Object.keys(serverMap(target)) : []);
    const overrides = v5 ? serverMap(overlay) : serverMap(target);
    plan.rootOverlayServers = Object.entries(overrides).filter(
      ([name, entry]) =>
        rootNames.has(name) &&
        !nativeNames.has(name) &&
        !hasTransport(entry) &&
        !isRec(userServers[name]),
    ).length;
  }

  const result = convertAdapterLayers({
    layers,
    userServers,
    rootServerNames: root ? Object.keys(serverMap(root)) : [],
    ...(targetBlank || targetText === undefined
      ? {}
      : { target: { layerId: "project-native", text: targetText } }),
    scope: "project",
    unreadableLayers,
  });
  if (result.skip) {
    throw new Error(`${targetPath} could not be read for conversion; fix it before converting`);
  }
  plan.report = result.report;
  plan.overrides = result.overrides;
  const r = result.report;
  const present = targetText !== undefined;
  const meaningful =
    r.serversConverted + r.serversDisabledForSafety + r.serversOmitted > 0 ||
    (result.overrides?.written ?? 0) > 0 ||
    Object.keys(r.droppedFields).length > 0 ||
    adapterKeysOf(target).length > 0 ||
    (!present && r.serversKeptVerbatim > 0);
  if (result.changed && meaningful) {
    plan.status = "convert";
    plan.text = result.text;
    if (present) {
      plan.mode = lstatSync(targetPath).mode & 0o777;
      plan.backupPath = backupPathWithTimestamp(targetPath);
    }
  } else {
    plan.status = "unchanged";
  }
  return plan;
}

/** Write the converted file: backup, then atomic replace preserving mode. Throws on failure. */
export function applyProjectConversion(plan: ProjectConversionPlan): void {
  if (plan.status !== "convert" || plan.text === undefined) return;
  const config = { agentDir: dirname(plan.targetPath) };
  if (plan.backupPath) {
    const previous = readRegularFileForBackup(plan.targetPath, "project MCP config");
    writeSafeProfileFile(
      config,
      basename(plan.backupPath),
      previous.content,
      "project MCP config backup",
      { mode: previous.mode },
    );
  }
  writeSafeProfileFile(config, basename(plan.targetPath), plan.text, "project MCP config", {
    mode: plan.mode,
  });
}

function countList(counts: Record<string, number>): string {
  return Object.entries(counts)
    .map(([key, count]) => `${key} ${count}`)
    .join(", ");
}

/** Count-only report lines for one project. */
export function formatProjectPlan(
  plan: ProjectConversionPlan,
  { apply, noAdapterAtCutover = false }: { apply: boolean; noAdapterAtCutover?: boolean },
): string[] {
  const lines = [`Project: ${plan.projectDir}`];
  if (plan.status === "no-config") {
    lines.push(
      "  No adapter project MCP config found (.pi/mcp.json, .pi/mcp-adapter.json); nothing to convert.",
    );
    return lines;
  }
  lines.push(`  Found: ${plan.sources.join(", ")}`);
  if (plan.status === "unknown-format") {
    lines.push(
      noAdapterAtCutover
        ? "  No adapter was active at cutover (recorded format: none), so nothing was previewed or converted."
        : "  Adapter format is unknown (no cutover record), so nothing was previewed or converted.",
      "  Re-run with --adapter-format v5 (adapter 5.x: .pi/mcp.json is native, .pi/mcp-adapter.json is the overlay)",
      "  or --adapter-format pre-v5 (adapter 2.x: .pi/mcp.json is adapter format).",
    );
    return lines;
  }
  const r = plan.report;
  if (r) {
    if (plan.status === "convert") {
      lines.push(
        `  ${apply ? "Converted" : "Would convert"} into ${plan.targetPath}: ${r.serversConverted} converted, ` +
          `${r.serversKeptVerbatim} kept, ${r.serversDisabledForSafety} disabled for safety, ${r.serversOmitted} omitted.`,
      );
      if (plan.backupPath) {
        lines.push(
          `  ${apply ? "Backed up" : "Would back up"} previous .pi/mcp.json to: ${plan.backupPath}`,
        );
      }
    } else {
      lines.push("  .pi/mcp.json is already native and up to date; nothing to write.");
    }
    const o = plan.overrides;
    if (o && o.written > 0) {
      lines.push(
        `  ${o.written} override(s) of user-level servers ${apply ? "written" : "would be written"} (transport-less; user-level definitions are not copied)` +
          (o.disabled > 0 ? `, ${o.disabled} disabled for: ${countList(o.disabledByReason)}` : "") +
          ".",
      );
    }
    if (o && Object.keys(o.manualFields).length > 0) {
      lines.push(`  Override fields Pi cannot express (servers): ${countList(o.manualFields)}`);
    }
    if (r.serversOmitted > 0) lines.push(`  Omitted by reason: ${countList(r.omittedByReason)}`);
    if (r.serversDisabledForSafety > 0) {
      lines.push(`  Disabled for safety by reason: ${countList(r.disabledForSafetyByReason)}`);
    }
    if (Object.keys(r.droppedFields).length > 0) {
      lines.push(`  Dropped adapter-only fields (servers): ${countList(r.droppedFields)}`);
    }
    if (r.serversNeedingOAuthSignIn > 0) {
      lines.push(
        `  ${r.serversNeedingOAuthSignIn} OAuth server(s) need sign-in: run \`/mcp login <server>\` in tlh.`,
      );
    }
    if (r.unreadableLayers > 0) {
      lines.push(
        "  .pi/mcp-adapter.json could not be parsed (the adapter ignored it too); it was not converted.",
      );
    }
    const providerAuth = r.omittedByReason["provider-auth-in-project"] ?? 0;
    if (providerAuth > 0) {
      lines.push(
        `  ${providerAuth} server(s) use \`auth: {provider}\`, which Pi rejects in project config; they were not written. Define them in the global mcp.json instead.`,
      );
    }
  }
  const manual: string[] = [];
  if (plan.rootOverlayServers > 0) {
    manual.push(
      `${plan.rootOverlayServers} server(s) are defined only in root .mcp.json and changed by the adapter overlay; root .mcp.json is shared with other clients and is never modified. Add native .pi/mcp.json entries for them by hand.`,
    );
  }
  const unknown = plan.overrides?.unknownServers ?? 0;
  if (unknown > 0) {
    manual.push(
      `${unknown} project entr(ies) restrict servers that neither the user-level mcp.json nor root .mcp.json defines, so they were omitted; define those servers natively in .pi/mcp.json by hand.`,
    );
  }
  const direct = plan.overrides?.directToolsNotCarried ?? 0;
  if (direct > 0) {
    manual.push(
      `directTools is not carried over for ${direct} server(s) (it is an exposure preference); set exposure in .pi/mcp.json or with /mcp.`,
    );
  }
  if (plan.sources.includes(".pi/mcp-adapter.json")) {
    manual.push(
      ".pi/mcp-adapter.json is left in place (Pi MCP ignores it); delete it once you no longer need it.",
    );
  }
  if (plan.adapterKeys.length > 0) {
    manual.push(
      `adapter-only top-level keys in .pi/mcp-adapter.json are not converted: ${plan.adapterKeys.join(", ")}.`,
    );
  }
  if (manual.length > 0) {
    lines.push("  Manual steps:");
    for (const step of manual) lines.push(`    - ${step}`);
  }
  lines.push(`  Details: ${NATIVE_MCP_CUTOVER_DOCS_URL}`);
  return lines;
}
