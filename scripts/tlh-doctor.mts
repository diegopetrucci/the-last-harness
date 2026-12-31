#!/usr/bin/env node
import { MCP_CONFIG_NAME, MCP_ADAPTER_CONFIG_NAME } from "./lib/mcp-adapter-cutover.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  disabledDefaultExtensionIds,
  MCPORTER_EXTENSION_ID,
  packageIdentity,
  readDefaultExtensions,
  type DefaultExtensionEntry,
} from "./lib/default-extensions.mjs";
import {
  captureManagedRetiredSubagentPackages,
  captureRetiredSubagentNpmCommand,
  cleanupManagedRetiredSubagentPackages,
  copyTlhSubagentPrompts,
  migrateSubagentExtensionConfig,
  missingTlhSubagentPrompts,
  restoreNeededTlhSubagentPrompts,
} from "./lib/tlh-install-subagents.mjs";
import {
  PI_PACKAGE_NAME,
  RUNTIME_MARKER_FILENAME,
  installedRuntimeLockPath,
  runtimeLockMatches,
  runtimeDirForAgent,
  runtimePiPath,
  readRuntimeMarker,
} from "./lib/tlh-install-runtime.mjs";
import { pathWithinOrEqual, realpathForCompare } from "./lib/tlh-install-paths.mjs";
import {
  effectiveStartupDecisions,
  evaluateMcpAdapterCutover,
  mcpAdapterOlderPinRepairable,
  readStartupJson,
} from "./lib/mcp-adapter-cutover.mjs";
import {
  mcpAdapterOffline,
  mcpAdapterProjectLayerHeld,
  planMcpAdapterExactPinRepair,
} from "./lib/mcp-adapter-repair.mjs";
import {
  assignOptionValue,
  defaultTlhSettingsPath,
  expandHomePath,
  pathIsInNormalPiConfig,
  readJsonFile,
  resolveTlhAgentDir,
} from "./lib/tlh-install-utils.mjs";

type CheckLevel = "OK" | "WARN" | "FAIL";

type CheckResult = {
  level: CheckLevel;
  label: string;
  detail: string;
};

type CliArgs = {
  agentDir?: string;
  settingsPath?: string;
  packageRoot?: string;
  repair: boolean;
  help: boolean;
};

type SettingsState = {
  settingsPath: string;
  settings: Record<string, unknown> | undefined;
};

type JsonObject = Record<string, unknown>;

type CommandResult = ReturnType<typeof spawnSync>;

type McpConfigSummary = {
  validCount: number;
  nativeValidCount: number;
  adapterValidCount: number;
  invalidCount: number;
};

type RepairLevel = CheckLevel | "SKIP";
type RepairAction = Pick<CheckResult, "label" | "detail"> & { level: RepairLevel };

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PACKAGE_ROOT = resolve(__dirname, "..");
const COMMAND_TIMEOUT_MS = 5_000;
const REPAIR_HELPER_TIMEOUT_MS = 120_000;
const MAX_DETAIL_ITEMS = 3;

function usage(): string {
  return `Usage: tlh doctor [options]\n\nRead-only diagnostics for the active isolated tlh profile.\n\nOptions:\n  --agent-dir DIR     Isolated tlh agent dir (default: PI_CODING_AGENT_DIR or ~/.the-last-harness/agent)\n  --settings PATH     Isolated settings path (default: <agent-dir>/settings.json)\n  --package-root DIR  Installed The Last Harness package root\n  --repair            Explicit guarded repair mode for TLH-owned isolated-profile drift\n  -h, --help          Show this help\n`;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    agentDir: undefined,
    settingsPath: undefined,
    packageRoot: undefined,
    repair: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      args.help = true;
      continue;
    }
    if (arg === "--repair") {
      args.repair = true;
      continue;
    }
    const agentDirIndex = assignOptionValue(args, "agentDir", argv, index, "--agent-dir") as
      | number
      | undefined;
    if (agentDirIndex !== undefined) {
      index = agentDirIndex;
      continue;
    }
    const settingsIndex = assignOptionValue(args, "settingsPath", argv, index, "--settings") as
      | number
      | undefined;
    if (settingsIndex !== undefined) {
      index = settingsIndex;
      continue;
    }
    const packageRootIndex = assignOptionValue(
      args,
      "packageRoot",
      argv,
      index,
      "--package-root",
    ) as number | undefined;
    if (packageRootIndex !== undefined) {
      index = packageRootIndex;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  return args;
}

function loadExpectedPiVersion(packageRoot: string): string {
  try {
    const installSh = readFileSync(join(packageRoot, "install.sh"), "utf8");
    const pinnedVersion = installSh.match(/^TLH_PINNED_PI_VERSION="([^"]+)"$/m)?.[1]?.trim();
    if (pinnedVersion) return pinnedVersion;
  } catch {
    // Fall through to package metadata.
  }
  try {
    const packageJson = readJsonFile<JsonObject>(join(packageRoot, "package.json"));
    const devDependencies = isPlainObject(packageJson.devDependencies)
      ? (packageJson.devDependencies as Record<string, unknown>)
      : undefined;
    const configured = devDependencies?.[PI_PACKAGE_NAME];
    return typeof configured === "string" && configured.trim() ? configured.trim() : "unknown";
  } catch {
    return "unknown";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function recordCheck(
  results: CheckResult[],
  level: CheckLevel,
  label: string,
  detail: string,
): void {
  results.push({ level, label, detail });
}

function highestLevel(levels: CheckLevel[]): CheckLevel {
  if (levels.includes("FAIL")) return "FAIL";
  if (levels.includes("WARN")) return "WARN";
  return "OK";
}

function summarizeLevels(results: CheckResult[]): string {
  const counts = { OK: 0, WARN: 0, FAIL: 0 };
  for (const result of results) counts[result.level] += 1;
  return `${counts.OK} OK, ${counts.WARN} WARN, ${counts.FAIL} FAIL`;
}

function summarizeItems(items: string[], maxItems = MAX_DETAIL_ITEMS): string {
  if (items.length <= maxItems) return items.join(", ");
  return `${items.slice(0, maxItems).join(", ")}, +${items.length - maxItems} more`;
}

function summarizeCountsByCategory(entries: string[]): string {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    counts.set(entry, (counts.get(entry) ?? 0) + 1);
  }
  return summarizeItems([...counts.entries()].map(([label, count]) => `${label} ${count}`));
}

function categorizeSettingsDriftLine(change: string): {
  category: string;
  countsAsPendingChange: boolean;
} {
  const normalized = change.trim().toLowerCase();
  if (normalized.startsWith("back up existing settings before writing")) {
    return { category: "backup", countsAsPendingChange: false };
  }
  for (const category of ["set", "overwrite", "append", "replace", "update", "remove", "reorder"]) {
    if (normalized.startsWith(`${category} `)) {
      return { category, countsAsPendingChange: true };
    }
  }
  if (normalized.startsWith("force-remove ")) {
    return { category: "remove", countsAsPendingChange: true };
  }
  return { category: "other", countsAsPendingChange: true };
}

function runCommand(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number } = {},
): CommandResult {
  return spawnSync(command, args, {
    encoding: "utf8",
    timeout: options.timeout ?? COMMAND_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    env: options.env,
  });
}

function commandFailureSummary(result: CommandResult): string {
  if (result.error) return result.error.message;
  if (result.signal) return `terminated by ${result.signal}`;
  return `exit ${result.status ?? "unknown"}`;
}

/**
 * Failure summary plus a fixed classification of known merge failures. Raw child
 * stderr is never echoed: parse errors can quote settings content.
 */
function commandFailureDetail(result: CommandResult): string {
  const summary = commandFailureSummary(result);
  const stderr = `${result.stderr || ""}`;
  if (stderr.includes("settings changed concurrently")) {
    return `${summary}: settings changed concurrently; close running tlh sessions or retry`;
  }
  if (/timed out after \d+ms waiting for settings lock/.test(stderr)) {
    const lockPath = /waiting for settings lock (.+?\.lock); another process/.exec(stderr)?.[1];
    return `${summary}: settings lock is held by another process${
      lockPath ? ` (${lockPath})` : ""
    }; close running tlh sessions and retry`;
  }
  return summary;
}

function loadSettings(settingsPath: string): SettingsState {
  const raw = readJsonFile<JsonObject>(settingsPath);
  if (!isPlainObject(raw)) {
    throw new Error("settings must be a JSON object");
  }
  return { settingsPath, settings: raw };
}

function defaultExtensionsPath(packageRoot: string): string {
  return join(packageRoot, "config", "default-extensions.json");
}

function defaultsPath(packageRoot: string): string {
  return join(packageRoot, "config", "settings.defaults.json");
}

function mergeSettingsScript(packageRoot: string): string {
  return join(packageRoot, "scripts", "merge-settings.mjs");
}

function gnosisScript(packageRoot: string): string {
  return join(packageRoot, "scripts", "tlh-gnosis.mjs");
}

function ticketsScript(packageRoot: string): string {
  return join(packageRoot, "scripts", "tlh-tickets.mjs");
}

function addProfileChecks(
  results: CheckResult[],
  agentDir: string,
  settingsState: SettingsState,
): void {
  const levels: CheckLevel[] = [];
  const details: string[] = [];
  if (pathIsInNormalPiConfig(agentDir)) {
    levels.push("FAIL");
    details.push("agent dir is inside ~/.pi");
  } else {
    levels.push("OK");
    details.push("isolated agent dir");
  }
  levels.push("OK");
  details.push(`settings parsed (${settingsState.settingsPath})`);
  recordCheck(results, highestLevel(levels), "profile isolation/settings", details.join("; "));
}

function addProtectedAgentDirCheck(results: CheckResult[], agentDir: string): void {
  recordCheck(
    results,
    "FAIL",
    "profile isolation/settings",
    `agent dir is inside ~/.pi; profile not inspected (${agentDir})`,
  );
}

function addUnsafeSettingsPathCheck(
  results: CheckResult[],
  agentDir: string,
  settingsPath: string,
): void {
  const details = [];
  if (pathIsInNormalPiConfig(agentDir)) {
    details.push("agent dir is inside ~/.pi");
  } else {
    details.push("isolated agent dir");
  }
  details.push("settings path is inside ~/.pi");
  details.push(`settings not read (${settingsPath})`);
  recordCheck(results, "FAIL", "profile isolation/settings", details.join("; "));
}

function addSettingsDriftCheck(
  results: CheckResult[],
  packageRoot: string,
  settingsPath: string,
  env: NodeJS.ProcessEnv,
): void {
  const result = runCommand(
    process.execPath,
    [
      mergeSettingsScript(packageRoot),
      defaultsPath(packageRoot),
      "--settings",
      settingsPath,
      "--default-extensions",
      defaultExtensionsPath(packageRoot),
      "--keep-mcp-adapter-hold",
      "--dry-run",
    ],
    { env },
  );
  if (result.status !== 0) {
    recordCheck(
      results,
      "FAIL",
      "settings drift",
      `could not evaluate packaged drift (${commandFailureSummary(result)})`,
    );
    return;
  }

  const lines = `${result.stdout || ""}\n${result.stderr || ""}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.some((line) => line === "No settings changes needed.")) {
    recordCheck(
      results,
      "OK",
      "settings drift",
      "packaged defaults already match the isolated profile",
    );
    return;
  }

  const dryRunActions = lines
    .filter((line) => line.startsWith("Would "))
    .map((line) => categorizeSettingsDriftLine(line.replace(/^Would\s+/, "")));
  const pendingChanges = dryRunActions.filter((action) => action.countsAsPendingChange);
  const backupPlanned = dryRunActions.some((action) => action.category === "backup");
  const detail =
    pendingChanges.length > 0
      ? `${pendingChanges.length} pending packaged change(s) (${summarizeCountsByCategory(pendingChanges.map((action) => action.category))})${backupPlanned ? "; repair would also back up existing settings" : ""}`
      : "packaged defaults would change the isolated profile";
  recordCheck(results, "WARN", "settings drift", detail);
}

function addBundledSubagentCheck(
  results: CheckResult[],
  packageRoot: string,
  agentDir: string,
): void {
  const sourceDir = join(packageRoot, "agents", "subagents");
  const sourceMissing = missingTlhSubagentPrompts(sourceDir);
  if (sourceMissing.length > 0) {
    recordCheck(
      results,
      "FAIL",
      "bundled subagent resources",
      `packaged prompts are incomplete; run \`tlh update\` (${summarizeItems(sourceMissing)})`,
    );
    return;
  }
  const subagentDir = join(agentDir, "tlh", "agents", "subagents");
  const restoreNeeded = restoreNeededTlhSubagentPrompts(sourceDir, subagentDir);
  if (restoreNeeded.length === 0) {
    recordCheck(
      results,
      "OK",
      "bundled subagent resources",
      `found current prompt bundle at ${subagentDir}`,
    );
    return;
  }
  recordCheck(
    results,
    "FAIL",
    "bundled subagent resources",
    `restoration needed for ${restoreNeeded.length} prompt(s): ${summarizeItems(restoreNeeded)}`,
  );
}

// Read-only in every mode: a lock may belong to a live git process.
function addPackageCheckoutLockCheck(
  results: CheckResult[],
  packageRoot: string,
  agentDir: string,
): void {
  for (const file of ["index.lock", "config.lock", "HEAD.lock"]) {
    const lockPath = join(packageRoot, ".git", file);
    try {
      if (!pathWithinOrEqual(realpathForCompare(agentDir), realpathForCompare(packageRoot))) return;
      lstatSync(lockPath);
    } catch {
      // No lock, `.git` is a file, or the path is unreadable.
      continue;
    }
    recordCheck(
      results,
      "WARN",
      "package checkout git lock",
      `leftover ${lockPath} can block updates; run \`tlh update\` to remove it. If updates still fail, make sure no git command is running there, delete the file, then rerun`,
    );
  }
}

function runtimeMarkerHint(runtimeDir: string): { detail: string; level: CheckLevel } {
  const marker = readRuntimeMarker(runtimeDir);
  if (!marker) {
    const problem = existsSync(join(runtimeDir, RUNTIME_MARKER_FILENAME)) ? "invalid" : "missing";
    return { level: "WARN", detail: `${problem} ${RUNTIME_MARKER_FILENAME}` };
  }
  return {
    level: "OK",
    detail: `marker origin=${marker.origin}, package=${marker.packageName}, runtime=${marker.runtimeAbsPath}`,
  };
}

function readInstallStateHint(agentDir: string): string {
  const path = join(agentDir, "tlh", "install-state.json");
  if (!existsSync(path)) return "install-state missing";
  try {
    const state = readJsonFile<JsonObject>(path);
    const parts = [];
    if (typeof state.track === "string" && state.track) parts.push(`track=${state.track}`);
    if (typeof state.ref === "string" && state.ref) parts.push(`ref=${state.ref}`);
    if (typeof state.repo === "string" && state.repo) parts.push(`repo=${state.repo}`);
    return parts.length > 0 ? parts.join(", ") : "install-state present";
  } catch {
    return "install-state invalid";
  }
}

function addRuntimeLockfileCheck(
  results: CheckResult[],
  agentDir: string,
  packageRoot: string,
): void {
  const shippedLockPath = join(packageRoot, "config", "pi-runtime", "package-lock.json");
  if (!existsSync(shippedLockPath)) {
    // Shipped lock unavailable — skip, not a failure.
    recordCheck(
      results,
      "OK",
      "runtime lockfile",
      "shipped config/pi-runtime/package-lock.json not available; skipping lockfile check",
    );
    return;
  }

  const runtimeDir = runtimeDirForAgent(agentDir);
  const runtimeLockPath = installedRuntimeLockPath(runtimeDir);
  if (!existsSync(runtimeLockPath)) {
    recordCheck(
      results,
      "WARN",
      "runtime lockfile",
      `runtime lib/package-lock.json missing at ${runtimeLockPath}; run \`tlh update\` to reprovision`,
    );
    return;
  }

  try {
    if (runtimeLockMatches(runtimeLockPath, shippedLockPath)) {
      recordCheck(results, "OK", "runtime lockfile", "runtime lock matches shipped lock");
    } else {
      recordCheck(
        results,
        "WARN",
        "runtime lockfile",
        `runtime lib/package-lock.json differs from shipped config/pi-runtime/package-lock.json; run \`tlh update\` to reprovision`,
      );
    }
  } catch (error) {
    recordCheck(
      results,
      "WARN",
      "runtime lockfile",
      `could not compare runtime lockfiles (${String(error)}); run \`tlh update\` to reprovision`,
    );
  }
}

function addRuntimeCheck(
  results: CheckResult[],
  agentDir: string,
  expectedPiVersion: string,
): void {
  const runtimeDir = runtimeDirForAgent(agentDir);
  const piPath = runtimePiPath(runtimeDir);
  if (!existsSync(piPath)) {
    recordCheck(
      results,
      "FAIL",
      "private runtime marker/version hints",
      `private runtime pi missing at ${piPath}`,
    );
    return;
  }
  try {
    if (!statSync(piPath).isFile()) {
      recordCheck(
        results,
        "FAIL",
        "private runtime marker/version hints",
        `private runtime pi is not a regular file: ${piPath}`,
      );
      return;
    }
  } catch (error) {
    recordCheck(
      results,
      "FAIL",
      "private runtime marker/version hints",
      `could not stat private runtime pi (${String(error)})`,
    );
    return;
  }

  const piVersionResult = runCommand(piPath, ["--version"]);
  if (piVersionResult.status !== 0) {
    recordCheck(
      results,
      "FAIL",
      "private runtime marker/version hints",
      `private runtime pi did not validate (${commandFailureSummary(piVersionResult)})`,
    );
    return;
  }

  const runtimeVersion = String(piVersionResult.stdout || "")
    .trim()
    .replace(/^pi\s+/, "");
  const marker = runtimeMarkerHint(runtimeDir);
  const installHint = readInstallStateHint(agentDir);
  const levels: CheckLevel[] = [marker.level];
  if (expectedPiVersion !== "unknown" && runtimeVersion !== expectedPiVersion) {
    levels.push("WARN");
  }
  const versionDetail =
    expectedPiVersion === "unknown"
      ? `pi ${runtimeVersion}`
      : runtimeVersion === expectedPiVersion
        ? `pi ${runtimeVersion}`
        : `pi ${runtimeVersion} (expected ${expectedPiVersion})`;
  recordCheck(
    results,
    highestLevel(levels),
    "private runtime marker/version hints",
    `${versionDetail}; ${marker.detail}; ${installHint}`,
  );
}

function addGnosisCheck(
  results: CheckResult[],
  packageRoot: string,
  agentDir: string,
  env: NodeJS.ProcessEnv,
): void {
  const result = runCommand(
    process.execPath,
    [gnosisScript(packageRoot), "validate", "--agent-dir", agentDir],
    {
      env,
    },
  );
  if (result.status === 0) {
    recordCheck(
      results,
      "OK",
      "managed gn validation",
      `validated ${String(result.stdout || "").trim() || "gn"}`,
    );
    return;
  }
  recordCheck(
    results,
    "WARN",
    "managed gn validation",
    `no valid gn command found (${commandFailureSummary(result)})`,
  );
}

function parseStatusLine(output: string, label: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(`${label}:`)) continue;
    return trimmed.slice(label.length + 1).trim();
  }
  return undefined;
}

function addTicketsCheck(
  results: CheckResult[],
  packageRoot: string,
  agentDir: string,
  settingsPath: string,
  env: NodeJS.ProcessEnv,
): void {
  const result = runCommand(
    process.execPath,
    [ticketsScript(packageRoot), "status", "--agent-dir", agentDir, "--settings", settingsPath],
    { env },
  );
  if (result.status !== 0) {
    recordCheck(
      results,
      "WARN",
      "managed tk validation",
      `could not inspect ticket integration (${commandFailureSummary(result)})`,
    );
    return;
  }
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  const active = parseStatusLine(output, "active");
  const command = parseStatusLine(output, "command");
  if (active === "yes" && command && command !== "not found") {
    recordCheck(results, "OK", "managed tk validation", `validated ${command}`);
    return;
  }
  recordCheck(
    results,
    "WARN",
    "managed tk validation",
    `ticket integration inactive (${command || "not found"})`,
  );
}

function addGhCheck(results: CheckResult[], env: NodeJS.ProcessEnv): void {
  const result = runCommand("gh", ["auth", "status"], { env });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    recordCheck(results, "WARN", "gh availability/auth", "gh is not installed on PATH");
    return;
  }
  if (result.status === 0) {
    recordCheck(results, "OK", "gh availability/auth", "gh is installed and authenticated");
    return;
  }
  recordCheck(results, "WARN", "gh availability/auth", "gh is installed but not authenticated");
}

function extensionById(
  defaultExtensions: readonly DefaultExtensionEntry[],
  id: string,
): DefaultExtensionEntry | undefined {
  return defaultExtensions.find((entry) => entry.id === id);
}

function settingsPackageIdentities(settings: JsonObject): Set<string> {
  const identities = new Set<string>();
  const packages = Array.isArray(settings.packages) ? settings.packages : [];
  for (const entry of packages) {
    const identity = packageIdentity(entry);
    if (identity) identities.add(identity);
  }
  return identities;
}

function extensionEnabled(
  settings: JsonObject,
  defaultExtensions: readonly DefaultExtensionEntry[],
  id: string,
): boolean {
  return !disabledDefaultExtensionIds(settings, defaultExtensions).has(id);
}

function extensionPresent(
  settings: JsonObject,
  extension: DefaultExtensionEntry | undefined,
): boolean {
  if (!extension) return false;
  const identity = packageIdentity(extension.source);
  if (!identity) return false;
  return settingsPackageIdentities(settings).has(identity);
}

function summarizeMcpConfigs(agentDir: string): McpConfigSummary {
  const candidates: Array<{ kind: "native" | "adapter"; path: string }> = [
    { kind: "native", path: join(agentDir, MCP_CONFIG_NAME) },
    { kind: "adapter", path: join(agentDir, MCP_ADAPTER_CONFIG_NAME) },
    { kind: "native", path: join(process.cwd(), ".mcp.json") },
    { kind: "native", path: join(process.cwd(), ".pi", MCP_CONFIG_NAME) },
    { kind: "adapter", path: join(process.cwd(), ".pi", MCP_ADAPTER_CONFIG_NAME) },
    { kind: "native", path: join(homedir(), ".config", "mcp", MCP_CONFIG_NAME) },
  ];
  const unique = new Map<string, "native" | "adapter">();
  for (const candidate of candidates) {
    const path = resolve(candidate.path);
    if (!unique.has(path)) unique.set(path, candidate.kind);
  }
  const summary: McpConfigSummary = {
    validCount: 0,
    nativeValidCount: 0,
    adapterValidCount: 0,
    invalidCount: 0,
  };
  for (const [candidate, kind] of unique) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = readJsonFile<JsonObject>(candidate);
      const valid = kind === "adapter" ? isPlainObject(parsed) : isPlainObject(parsed.mcpServers);
      if (valid) {
        summary.validCount += 1;
        if (kind === "adapter") summary.adapterValidCount += 1;
        else summary.nativeValidCount += 1;
      } else {
        summary.invalidCount += 1;
      }
    } catch {
      summary.invalidCount += 1;
    }
  }
  return summary;
}

const PI_NATIVE_SERVER_KEYS = new Set([
  "type",
  "command",
  "args",
  "env",
  "cwd",
  "url",
  "headers",
  "oauth",
  "exposure",
  "toolExposure",
  "enabled",
  "timeout",
  "auth",
  "description",
]);
const PI_NATIVE_POLICY_KEYS = ["exposure", "toolExposure", "enabled", "timeout"] as const;
const LEGACY_TOP_LEVEL_KEYS = ["settings", "imports", "claudePlugins", "mcp-servers"] as const;

// Read-only diagnosis of a legacy adapter-format project .pi/mcp.json. Reports
// fixed field names and counts only; never server names, URLs, or contents.
function diagnoseLegacyProjectMcpConfig(
  settings: JsonObject,
  extension: DefaultExtensionEntry | undefined,
  agentDir: string,
): Pick<CheckResult, "level" | "detail"> | undefined {
  try {
    const projectRoot = resolve(process.cwd());
    const nativePath = join(projectRoot, ".pi", MCP_CONFIG_NAME);
    if (!extension || !existsSync(nativePath)) return undefined;
    const decisions = effectiveStartupDecisions(
      settings,
      readStartupJson(join(projectRoot, ".pi", "settings.json"), "project settings"),
      extension,
      agentDir,
      projectRoot,
      homedir(),
    ).filter((decision) => decision.selected.length > 0);
    if (decisions.length === 0 || decisions.some((decision) => decision.action !== "native")) {
      return undefined;
    }
    const parsed = readJsonFile<unknown>(nativePath);
    if (!isPlainObject(parsed)) return undefined;

    const fields = LEGACY_TOP_LEVEL_KEYS.filter((key) => key in parsed);
    let legacyServers = 0;
    let nativeServers = 0;
    let sameServerMix = false;
    let badAuth = "auth" in parsed && !isPlainObject(parsed.auth) ? 1 : 0;
    const servers = isPlainObject(parsed.mcpServers) ? Object.values(parsed.mcpServers) : [];
    for (const server of servers) {
      if (!isPlainObject(server)) continue;
      const keys = Object.keys(server);
      const foreign = keys.filter((key) => !PI_NATIVE_SERVER_KEYS.has(key)).length;
      const serverBadAuth = "auth" in server && !isPlainObject(server.auth);
      if (serverBadAuth) badAuth += 1;
      if (foreign > 0 || serverBadAuth) {
        legacyServers += 1;
        if (PI_NATIVE_POLICY_KEYS.some((key) => keys.includes(key))) sameServerMix = true;
      } else {
        nativeServers += 1;
      }
    }
    if (fields.length === 0 && legacyServers === 0 && badAuth === 0) return undefined;

    const evidence: string[] = [];
    if (fields.length > 0) evidence.push(`top-level fields: ${fields.join(", ")}`);
    if (legacyServers > 0) evidence.push(`${legacyServers} server(s) with adapter-only fields`);
    if (badAuth > 0) evidence.push(`${badAuth} non-object auth value(s)`);
    const mixed = nativeServers > 0 || sameServerMix;
    // Fail closed: any entry (dangling symlink, access error) counts as existing; only ENOENT is absent.
    let targetExists = true;
    try {
      lstatSync(join(projectRoot, ".pi", MCP_ADAPTER_CONFIG_NAME));
    } catch (error) {
      targetExists = (error as { code?: unknown }).code !== "ENOENT";
    }
    const guidance = mixed
      ? "file mixes Pi-native and adapter-only fields; review it and split adapter-only parts into .pi/mcp-adapter.json (merge manually if that file exists)"
      : targetExists
        ? ".pi/mcp-adapter.json already exists; merge manually and do not overwrite it"
        : "if this is adapter config, consider `mv -n .pi/mcp.json .pi/mcp-adapter.json` after reviewing it";
    return {
      level: "WARN",
      detail: `project .pi/mcp.json may be legacy adapter format on adapter v5+ (diagnosis, not proof; ${evidence.join("; ")}); ${guidance}`,
    };
  } catch {
    return undefined;
  }
}

function formatMcpVersion(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined;
  const major = value.major;
  const minor = value.minor;
  const patch = value.patch;
  if (
    typeof major !== "number" ||
    !Number.isSafeInteger(major) ||
    major < 0 ||
    typeof minor !== "number" ||
    !Number.isSafeInteger(minor) ||
    minor < 0 ||
    typeof patch !== "number" ||
    !Number.isSafeInteger(patch) ||
    patch < 0
  ) {
    return undefined;
  }
  return `${major}.${minor}.${patch}`;
}

function summarizeMcpAdapterState(
  settings: JsonObject,
  extension: DefaultExtensionEntry | undefined,
  agentDir: string,
  enabled: boolean,
): Pick<CheckResult, "level" | "detail"> {
  if (!enabled) {
    return { level: "WARN", detail: "state=opted-out; cutover is not evaluated" };
  }
  try {
    const homeDir = homedir();
    const decision = evaluateMcpAdapterCutover(settings, extension, {
      agentDir,
      homeDir,
    });
    const selectedVersions = decision.selected.map(
      (selection) => formatMcpVersion(selection.version) || "unresolved",
    );
    const details = [`state=${decision.action}`];
    if (decision.reason) details.push(`reason=${decision.reason}`);
    details.push(`selected=${selectedVersions.length > 0 ? selectedVersions.join(",") : "none"}`);
    const installedVersions = decision.selected.map((selection) =>
      selection.metadata.kind === "found"
        ? formatMcpVersion(selection.metadata.version) || "invalid"
        : selection.metadata.kind,
    );
    details.push(
      `installed=${installedVersions.length > 0 ? installedVersions.join(",") : "none"}`,
    );
    const targetVersion = formatMcpVersion(decision.targetVersion);
    if (targetVersion) details.push(`target=${targetVersion}`);
    if (decision.action === "hold") details.push("held");
    // Read-only: reuse the installer's eligibility rules; doctor never repairs.
    if (extension && !mcpAdapterOffline(process.env)) {
      const projectLayerHeld = mcpAdapterProjectLayerHeld(agentDir, homeDir, extension);
      const stale =
        planMcpAdapterExactPinRepair({
          agentDir,
          homeDir,
          settings,
          extension,
          projectLayerHeld,
        }).action === "repair";
      if (stale) {
        details.push("stale managed install; run `tlh update` to repair");
      } else if (!projectLayerHeld && mcpAdapterOlderPinRepairable(extension, decision, settings)) {
        details.push("older managed adapter; run `tlh update` to repair");
      }
    }
    return {
      level: decision.action === "hold" || decision.action === "opted-out" ? "WARN" : "OK",
      detail: details.join("; "),
    };
  } catch {
    return { level: "WARN", detail: "state=unavailable; version summary unavailable" };
  }
}

function readWebSearchSettings(agentDir: string): { hasStoredKey: boolean; invalid: boolean } {
  const settingsPath = join(agentDir, "extensions", "pi-web-access", "settings.json");
  if (!existsSync(settingsPath)) return { hasStoredKey: false, invalid: false };
  try {
    const parsed = readJsonFile<JsonObject>(settingsPath);
    return {
      hasStoredKey: typeof parsed.exaApiKey === "string" && parsed.exaApiKey.trim().length > 0,
      invalid: false,
    };
  } catch {
    return { hasStoredKey: false, invalid: true };
  }
}

function addMcpAndWebSearchCheck(
  results: CheckResult[],
  packageRoot: string,
  agentDir: string,
  settings: JsonObject,
): void {
  const defaultExtensions = readDefaultExtensions(defaultExtensionsPath(packageRoot), {
    allowMissing: false,
  });
  const mcporter = extensionById(defaultExtensions, MCPORTER_EXTENSION_ID);
  const webAccess = extensionById(defaultExtensions, "pi-web-access");
  const mcpEnabled = extensionEnabled(settings, defaultExtensions, MCPORTER_EXTENSION_ID);
  const webEnabled = extensionEnabled(settings, defaultExtensions, "pi-web-access");
  const mcpPresent = extensionPresent(settings, mcporter);
  const webPresent = extensionPresent(settings, webAccess);
  const webSettings = readWebSearchSettings(agentDir);
  const mcpConfigs = summarizeMcpConfigs(agentDir);
  const hasExaEnvKey =
    typeof process.env.EXA_API_KEY === "string" && process.env.EXA_API_KEY.trim().length > 0;
  const details: string[] = [];
  const levels: CheckLevel[] = [];
  const adapterState = summarizeMcpAdapterState(settings, mcporter, agentDir, mcpEnabled);
  recordCheck(results, adapterState.level, "MCP adapter cutover", adapterState.detail);
  if (mcpEnabled) {
    const legacyProject = diagnoseLegacyProjectMcpConfig(settings, mcporter, agentDir);
    if (legacyProject) {
      recordCheck(results, legacyProject.level, "project MCP config format", legacyProject.detail);
    }
  }

  if (mcpEnabled) {
    if (mcpPresent) {
      details.push("mcporter enabled");
    } else {
      levels.push("WARN");
      details.push("mcporter not installed in isolated settings");
    }
    if (mcpConfigs.validCount > 0) {
      const adapterDetail =
        mcpConfigs.adapterValidCount > 0 ? `; ${mcpConfigs.adapterValidCount} adapter-owned` : "";
      details.push(`MCP config present (${mcpConfigs.validCount}${adapterDetail})`);
    } else {
      levels.push("WARN");
      details.push("no valid MCP config found");
    }
    if (mcpConfigs.invalidCount > 0) {
      levels.push("WARN");
      details.push(`${mcpConfigs.invalidCount} invalid MCP config file(s)`);
    }
  } else {
    levels.push("WARN");
    details.push("mcporter opted out");
  }

  if (webEnabled) {
    if (webPresent) {
      details.push("pi-web-access enabled");
    } else {
      levels.push("WARN");
      details.push("pi-web-access not installed in isolated settings");
    }
    if (webSettings.invalid) {
      levels.push("WARN");
      details.push("pi-web-access settings are invalid JSON");
    } else if (webSettings.hasStoredKey || hasExaEnvKey) {
      details.push("EXA auth configured");
    } else {
      levels.push("WARN");
      details.push("no explicit EXA key detected (shared fallback only)");
    }
  } else {
    levels.push("WARN");
    details.push("pi-web-access opted out");
  }

  if (levels.length === 0) levels.push("OK");
  recordCheck(results, highestLevel(levels), "MCP/web-search prerequisites", details.join("; "));
}

function printResults(results: CheckResult[]): void {
  for (const result of results) {
    console.log(`${result.level.padEnd(4)} ${result.label}: ${result.detail}`);
  }
  console.log(`Summary: ${summarizeLevels(results)}`);
}

function printRepairActions(actions: RepairAction[]): void {
  console.log("Repair actions:");
  for (const action of actions) {
    console.log(`${action.level.padEnd(4)} ${action.label}: ${action.detail}`);
  }
}

function summarizeCommandOutput(result: CommandResult): string | undefined {
  const lines = `${result.stdout || ""}\n${result.stderr || ""}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1);
}

function repairAction(level: RepairLevel, label: string, detail: string): RepairAction {
  return { level, label, detail };
}

function repairSubagentAttentionConfig(agentDir: string): RepairAction {
  const result = migrateSubagentExtensionConfig({ agentDir });
  if (result.warning) {
    return repairAction("WARN", "subagent attention config", result.warning);
  }
  if (!result.changed) {
    return repairAction(
      "OK",
      "subagent attention config",
      "managed attention policy already matches the isolated profile",
    );
  }
  const backupDetail = result.backupPath
    ? `; backed up previous config to ${result.backupPath}`
    : "";
  return repairAction(
    "OK",
    "subagent attention config",
    `enforced ${result.changes.join("; ")}${backupDetail}`,
  );
}

function repairSettings(
  packageRoot: string,
  agentDir: string,
  settingsPath: string,
  env: NodeJS.ProcessEnv,
): RepairAction {
  const retiredSubagentPackages = captureManagedRetiredSubagentPackages(settingsPath);
  let npmCommand: string[] | undefined;
  if (retiredSubagentPackages.length > 0) {
    try {
      npmCommand = captureRetiredSubagentNpmCommand(settingsPath);
    } catch (error) {
      return repairAction(
        "FAIL",
        "settings drift",
        `could not read retired subagent package-manager settings (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  let physicalCleanupDetail: string;
  try {
    const cleanup = cleanupManagedRetiredSubagentPackages(
      { agentDir, settingsPath, npmCommand, env, dryRun: false, quiet: true },
      retiredSubagentPackages,
    );
    const details: string[] = [];
    if (cleanup.uninstalledNpmPackages.length > 0) {
      details.push(
        `uninstalled ${cleanup.uninstalledNpmPackages.length} retired TLH subagent npm package(s)`,
      );
    }
    if (cleanup.removedGitPaths.length > 0) {
      details.push(
        `removed ${cleanup.removedGitPaths.length} retired TLH subagent git checkout(s)`,
      );
    }
    physicalCleanupDetail = details.length > 0 ? `; ${details.join("; ")}` : "";
  } catch (error) {
    return repairAction(
      "FAIL",
      "settings drift",
      `could not physically remove retired TLH subagent package; settings remain unchanged for retry (${error instanceof Error ? error.message : String(error)})`,
    );
  }

  const result = runCommand(
    process.execPath,
    [
      mergeSettingsScript(packageRoot),
      defaultsPath(packageRoot),
      "--settings",
      settingsPath,
      "--default-extensions",
      defaultExtensionsPath(packageRoot),
      // Doctor cannot reinstall the adapter; only `tlh update` repairs its pin.
      "--keep-mcp-adapter-hold",
    ],
    { env },
  );
  if (result.status !== 0) {
    return repairAction(
      "FAIL",
      "settings drift",
      `could not repair packaged settings drift (${commandFailureDetail(result)})${physicalCleanupDetail}`,
    );
  }

  const output = summarizeCommandOutput(result);
  if (output === "No settings changes needed.") {
    return repairAction(
      "OK",
      "settings drift",
      `packaged defaults already match the isolated profile${physicalCleanupDetail}`,
    );
  }
  return repairAction(
    "OK",
    "settings drift",
    `${output || "reapplied packaged defaults with existing backup behavior"}${physicalCleanupDetail}`,
  );
}

function repairBundledSubagentPrompts(packageRoot: string, agentDir: string): RepairAction {
  const sourceDir = join(packageRoot, "agents", "subagents");
  const sourceMissing = missingTlhSubagentPrompts(sourceDir);
  if (sourceMissing.length > 0) {
    return repairAction(
      "FAIL",
      "bundled subagent resources",
      `packaged prompts are incomplete; run \`tlh update\` (${summarizeItems(sourceMissing)})`,
    );
  }
  const subagentDir = join(agentDir, "tlh", "agents", "subagents");
  const restoreNeeded = restoreNeededTlhSubagentPrompts(sourceDir, subagentDir);
  if (restoreNeeded.length === 0) {
    return repairAction(
      "OK",
      "bundled subagent resources",
      `prompt bundle already current at ${subagentDir}`,
    );
  }
  copyTlhSubagentPrompts({ agentDir }, sourceDir);
  const remainingNeeded = restoreNeededTlhSubagentPrompts(sourceDir, subagentDir);
  if (remainingNeeded.length > 0) {
    return repairAction(
      "FAIL",
      "bundled subagent resources",
      `prompt restore incomplete (${summarizeItems(remainingNeeded)})`,
    );
  }
  return repairAction(
    "OK",
    "bundled subagent resources",
    `restored ${restoreNeeded.length} prompt(s) from packaged defaults`,
  );
}

function repairManagedHelper(
  label: string,
  scriptPath: string,
  commandArgs: string[],
  env: NodeJS.ProcessEnv,
): RepairAction {
  const result = runCommand(process.execPath, [scriptPath, ...commandArgs], {
    env,
    timeout: REPAIR_HELPER_TIMEOUT_MS,
  });
  if (result.status !== 0) {
    return repairAction(
      "FAIL",
      label,
      `${commandArgs[0]} failed (${commandFailureSummary(result)})`,
    );
  }
  return repairAction("OK", label, summarizeCommandOutput(result) || `${commandArgs[0]} completed`);
}

function collectHealthResults(
  agentDir: string,
  packageRoot: string,
  settingsPath: string,
  env: NodeJS.ProcessEnv,
): CheckResult[] {
  const expectedPiVersion = loadExpectedPiVersion(packageRoot);
  const results: CheckResult[] = [];

  let settingsState: SettingsState | undefined;
  const agentDirIsProtected = pathIsInNormalPiConfig(agentDir);
  const settingsPathIsProtected = pathIsInNormalPiConfig(settingsPath);
  if (agentDirIsProtected) {
    addProtectedAgentDirCheck(results, agentDir);
  } else if (settingsPathIsProtected) {
    addUnsafeSettingsPathCheck(results, agentDir, settingsPath);
  } else {
    try {
      settingsState = loadSettings(settingsPath);
      addProfileChecks(results, agentDir, settingsState);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      recordCheck(results, "FAIL", "profile isolation/settings", message);
    }
  }

  if (!agentDirIsProtected && !settingsPathIsProtected && settingsState?.settings) {
    addSettingsDriftCheck(results, packageRoot, settingsPath, env);
    addBundledSubagentCheck(results, packageRoot, agentDir);
    addMcpAndWebSearchCheck(results, packageRoot, agentDir, settingsState.settings);
  }

  if (!agentDirIsProtected) {
    addPackageCheckoutLockCheck(results, packageRoot, agentDir);
    addRuntimeCheck(results, agentDir, expectedPiVersion);
    addRuntimeLockfileCheck(results, agentDir, packageRoot);
    addGnosisCheck(results, packageRoot, agentDir, env);
    if (!settingsPathIsProtected) {
      addTicketsCheck(results, packageRoot, agentDir, settingsPath, env);
    }
  }
  if (!agentDirIsProtected) {
    addGhCheck(results, env);
  }
  return results;
}

function settingsPathIsWithinAgent(agentDir: string, settingsPath: string): boolean {
  return pathWithinOrEqual(realpathForCompare(agentDir), realpathForCompare(settingsPath));
}

function runRepairMode(
  agentDir: string,
  packageRoot: string,
  settingsPath: string,
  env: NodeJS.ProcessEnv,
): number {
  if (pathIsInNormalPiConfig(agentDir)) {
    console.error(`error: refusing repair for normal Pi agent dir inside ~/.pi: ${agentDir}`);
    return 1;
  }
  if (pathIsInNormalPiConfig(settingsPath)) {
    console.error(
      `error: refusing repair for normal Pi settings path inside ~/.pi: ${settingsPath}`,
    );
    return 1;
  }
  if (!settingsPathIsWithinAgent(agentDir, settingsPath)) {
    console.error(
      `error: refusing repair for settings path outside isolated TLH profile: ${settingsPath}`,
    );
    return 1;
  }

  const configureArgs = ["configure-install", "--agent-dir", agentDir, "--settings", settingsPath];
  const actions: RepairAction[] = [
    repairSubagentAttentionConfig(agentDir),
    repairSettings(packageRoot, agentDir, settingsPath, env),
    repairBundledSubagentPrompts(packageRoot, agentDir),
    repairManagedHelper("managed gn install", gnosisScript(packageRoot), configureArgs, env),
    repairManagedHelper("managed tk install", ticketsScript(packageRoot), configureArgs, env),
    repairAction(
      "WARN",
      "private runtime",
      "runtime replacement stays manual; run `tlh update` if runtime drift remains",
    ),
    repairAction(
      "WARN",
      "user-owned prerequisites",
      "gh auth, EXA keys, and MCP config remain manual",
    ),
  ];
  printRepairActions(actions);
  console.log("");
  const results = collectHealthResults(agentDir, packageRoot, settingsPath, env);
  printResults(results);
  return actions.some((action) => action.level === "FAIL") ||
    results.some((result) => result.level === "FAIL")
    ? 1
    : 0;
}

function main(): number {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(usage());
    return 0;
  }

  const agentDir = resolve(resolveTlhAgentDir(args.agentDir));
  const packageRoot = resolve(
    expandHomePath(args.packageRoot || DEFAULT_PACKAGE_ROOT) || DEFAULT_PACKAGE_ROOT,
  );
  const settingsPath = resolve(
    expandHomePath(args.settingsPath || defaultTlhSettingsPath({ agentDir })) ||
      defaultTlhSettingsPath({ agentDir }),
  );
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };

  if (args.repair) {
    return runRepairMode(agentDir, packageRoot, settingsPath, env);
  }

  const results = collectHealthResults(agentDir, packageRoot, settingsPath, env);
  printResults(results);
  return results.some((result) => result.level === "FAIL") ? 1 : 0;
}

try {
  process.exitCode = main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`error: ${message}`);
  process.exitCode = 2;
}
