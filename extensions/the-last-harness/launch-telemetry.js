// Generated from extensions/the-last-harness/launch-telemetry.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { parseSettingsJson } from "../shared/settings-json.js";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { arch as osArch, platform as osPlatform, release as osRelease, type as osType, } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { CONFIG_DIR_NAME, getAgentDir, } from "@earendil-works/pi-coding-agent";
import { PACKAGED_PRIMARY_AGENT_ROLES, packagedMinorAgentDir, PACKAGED_MINOR_AGENT_ROLES, } from "../shared/project-agent-provenance.js";
import { readSubagentSettingsFile, resolveSubagentProjectPaths, selectSubagentOverride, } from "../shared/subagent-overrides.js";
import { THINKING_LEVELS, TLH_LAUNCH_TELEMETRY_EVENT_TYPE, TLH_NAME, TLH_TELEMETRY_APP_ID, TLH_TELEMETRY_INGEST_BASE_URL, TLH_TELEMETRY_NAMESPACE, TLH_TELEMETRY_STATE_SCHEMA_VERSION, TLH_TELEMETRY_TIMEOUT_MS, } from "./constants.js";
import { isFalseyEnvFlag, isPlainObject, isTruthyEnvFlag, readText } from "./common.js";
import { buildExperimentalFeatureTelemetryPayload } from "./experimental.js";
import { formatProviderModelReference, parseProviderModelReference, selectProviderAwareAgentDefaults, } from "./model-defaults.js";
import { getUnfilteredAvailableModels } from "./model-visibility.js";
import { isUsingSubscriptionLogin } from "./subscription-auth.js";
import { getTlhVersion } from "./package-version.js";
import { tlhStateDir, tlhTelemetryStatePath, withTlhStateLock, writeGuardedTlhStateFile, } from "./profile-state.js";
import { normalizeAgentModelDefaults, parseFrontmatter } from "./prompts.js";
const PUBLIC_PROVIDER_IDS = new Set([
    "amazon-bedrock",
    "ant-ling",
    "anthropic",
    "azure",
    "azure-openai-responses",
    "cerebras",
    "cloudflare-ai-gateway",
    "cloudflare-workers-ai",
    "deepseek",
    "fireworks",
    "github-copilot",
    "google",
    "google-vertex",
    "groq",
    "huggingface",
    "kimi-coding",
    "llama.cpp",
    "minimax",
    "minimax-cn",
    "mistral",
    "moonshotai",
    "moonshotai-cn",
    "nvidia",
    "openai",
    "openai-codex",
    "opencode",
    "opencode-go",
    "openrouter",
    "qwen-token-plan",
    "qwen-token-plan-cn",
    "radius",
    "together",
    "vercel-ai-gateway",
    "xai",
    "xiaomi",
    "xiaomi-token-plan-ams",
    "xiaomi-token-plan-cn",
    "xiaomi-token-plan-sgp",
    "zai",
    "zai-coding-cn",
]);
const BUNDLED_PRIMARY_AGENT_NAMES = new Set([...PACKAGED_PRIMARY_AGENT_ROLES].sort());
const BUNDLED_SUBAGENT_NAMES = Object.freeze([...PACKAGED_MINOR_AGENT_ROLES].sort());
const execFileAsync = promisify(execFile);
let sentTlhLaunchTelemetry = false;
function configuredTlhTelemetryNamespace() {
    return (process.env.TLH_TELEMETRY_NAMESPACE || TLH_TELEMETRY_NAMESPACE).trim();
}
function configuredTlhTelemetryAppId() {
    return (process.env.TLH_TELEMETRY_APP_ID || TLH_TELEMETRY_APP_ID).trim();
}
function configuredTlhTelemetryIngestBaseUrl() {
    return (process.env.TLH_TELEMETRY_INGEST_BASE_URL || TLH_TELEMETRY_INGEST_BASE_URL)
        .trim()
        .replace(/\/+$/, "");
}
function extractBundledSubagentOverrides(settings) {
    const subagentsSection = isPlainObject(settings.subagents) ? settings.subagents : undefined;
    const rawOverrides = isPlainObject(subagentsSection) && isPlainObject(subagentsSection.agentOverrides)
        ? subagentsSection.agentOverrides
        : undefined;
    if (!rawOverrides)
        return undefined;
    let subagentOverrides;
    for (const name of BUNDLED_SUBAGENT_NAMES) {
        const entry = rawOverrides[name];
        if (!isPlainObject(entry))
            continue;
        const overrideEntry = {};
        if (typeof entry.thinking === "string" || entry.thinking === false)
            overrideEntry.thinking = entry.thinking;
        if (typeof entry.model === "string" || entry.model === false)
            overrideEntry.model = entry.model;
        if (typeof entry.disabled === "boolean")
            overrideEntry.disabled = entry.disabled;
        subagentOverrides ??= {};
        subagentOverrides[name] = overrideEntry;
    }
    return subagentOverrides;
}
function readTlhProjectSubagentOverrides(cwd) {
    try {
        const { projectSettingsPath } = resolveSubagentProjectPaths(cwd, getAgentDir(), CONFIG_DIR_NAME);
        if (!projectSettingsPath)
            return undefined;
        return extractBundledSubagentOverrides(readSubagentSettingsFile(projectSettingsPath));
    }
    catch {
        return undefined;
    }
}
function readTlhLaunchSettings() {
    const stateDir = tlhStateDir();
    if (!stateDir) {
        return { ok: false };
    }
    const settingsPath = join(dirname(stateDir), "settings.json");
    if (!existsSync(settingsPath)) {
        return { ok: true, config: {} };
    }
    const settingsContent = readText(settingsPath);
    if (settingsContent === undefined) {
        return { ok: false };
    }
    if (!settingsContent.trim()) {
        return { ok: true, config: {} };
    }
    let settings;
    try {
        settings = parseSettingsJson(settingsContent);
    }
    catch {
        return { ok: false };
    }
    if (!settings) {
        return { ok: false };
    }
    const tlh = settings.tlh;
    if (tlh !== undefined && !isPlainObject(tlh)) {
        return { ok: false };
    }
    const telemetry = isPlainObject(tlh) ? tlh.telemetry : undefined;
    if (telemetry !== undefined && !isPlainObject(telemetry)) {
        return { ok: false };
    }
    const enabled = isPlainObject(telemetry) ? telemetry.enabled : undefined;
    if (enabled !== undefined && typeof enabled !== "boolean") {
        return { ok: false };
    }
    const experimental = isPlainObject(tlh) && isPlainObject(tlh.experimental)
        ? tlh.experimental
        : undefined;
    const subagentOverrides = extractBundledSubagentOverrides(settings);
    return {
        ok: true,
        config: {
            telemetry: telemetry,
            experimental,
            subagentOverrides,
        },
    };
}
function shouldSkipTlhLaunchTelemetry(launchSettings = readTlhLaunchSettings()) {
    if (!tlhTelemetryStatePath())
        return true;
    if (!configuredTlhTelemetryNamespace() ||
        !configuredTlhTelemetryAppId() ||
        !configuredTlhTelemetryIngestBaseUrl())
        return true;
    if (isTruthyEnvFlag(process.env.PI_OFFLINE))
        return true;
    if (isTruthyEnvFlag(process.env.TLH_SKIP_TELEMETRY))
        return true;
    if (isTruthyEnvFlag(process.env.TLH_TELEMETRY_DISABLED))
        return true;
    if (isFalseyEnvFlag(process.env.PI_TELEMETRY))
        return true;
    if (!launchSettings.ok)
        return true;
    return launchSettings.config.telemetry?.enabled === false;
}
function isUuid(value) {
    return (typeof value === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value));
}
function readTlhTelemetryState() {
    const statePath = tlhTelemetryStatePath();
    const content = statePath ? readText(statePath) : undefined;
    if (!content) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(content);
        return parsed && typeof parsed === "object" ? parsed : undefined;
    }
    catch {
        return undefined;
    }
}
function getOrCreateTlhTelemetryInstallId() {
    return withTlhStateLock(tlhTelemetryStatePath, () => {
        const existing = readTlhTelemetryState();
        if (existing?.schemaVersion === TLH_TELEMETRY_STATE_SCHEMA_VERSION &&
            isUuid(existing.installId)) {
            return existing.installId;
        }
        const installId = randomUUID();
        const file = tlhTelemetryStatePath();
        const state = { schemaVersion: TLH_TELEMETRY_STATE_SCHEMA_VERSION, installId };
        return file &&
            writeGuardedTlhStateFile(file, JSON.stringify(state, null, 2) + "\n", tlhTelemetryStatePath)
            ? installId
            : undefined;
    });
}
function hashTlhTelemetryClientUser(installId) {
    return createHash("sha256").update(installId).digest("hex");
}
const PUBLIC_MODEL_ID_PATTERNS = [
    /^gpt-[a-z0-9._-]+$/,
    /^o[0-9][a-z0-9._-]*$/,
    /^chatgpt-[a-z0-9._-]+$/,
    /^claude-[a-z0-9._-]+$/,
    /^gemini-[a-z0-9._-]+$/,
    /^grok-[a-z0-9._-]+$/,
    /^deepseek-[a-z0-9._-]+$/,
    /^qwen[a-z0-9._-]*$/,
    /^kimi-[a-z0-9._-]+$/,
    /^mistral-[a-z0-9._-]+$/,
    /^codestral-[a-z0-9._-]+$/,
    /^devstral-[a-z0-9._-]+$/,
    /^llama-[a-z0-9._-]+$/,
    /^command-[a-z0-9._-]+$/,
    /^nova-[a-z0-9._-]+$/,
    /^mimo-[a-z0-9._-]+$/,
];
export function privacySafeTlhTelemetryProviderId(providerId) {
    if (typeof providerId !== "string" || !providerId.trim()) {
        return "unknown";
    }
    const normalized = providerId.trim().toLowerCase();
    if (!/^[a-z0-9._-]+$/.test(normalized) || normalized.length > 80) {
        return "custom";
    }
    return PUBLIC_PROVIDER_IDS.has(normalized) ? normalized : "custom";
}
export function privacySafeTlhTelemetryThinkingLevel(thinkingLevel) {
    if (typeof thinkingLevel !== "string" || !thinkingLevel.trim()) {
        return "unknown";
    }
    const normalized = thinkingLevel.trim();
    return THINKING_LEVELS.includes(normalized) ? normalized : "custom";
}
function privacySafeTlhTelemetryPrimaryAgentName(primaryAgentName) {
    if (typeof primaryAgentName !== "string" || !primaryAgentName.trim()) {
        return "unknown";
    }
    const normalized = primaryAgentName.trim().toLowerCase();
    if (!/^[a-z0-9._-]+$/.test(normalized) || normalized.length > 80) {
        return "custom";
    }
    return BUNDLED_PRIMARY_AGENT_NAMES.has(normalized) ? normalized : "custom";
}
export function privacySafeTlhTelemetryModelId(modelId) {
    if (typeof modelId !== "string" || !modelId.trim()) {
        return "unknown";
    }
    const lastSegment = modelId.trim().split("/").pop()?.trim() || "";
    const normalized = lastSegment.toLowerCase();
    if (!normalized || normalized.length > 80 || !/^[a-z0-9._-]+$/.test(normalized)) {
        return "custom";
    }
    return PUBLIC_MODEL_ID_PATTERNS.some((pattern) => pattern.test(normalized))
        ? normalized
        : "custom";
}
function unknownIfEmpty(value) {
    return value && value.trim() ? value.trim() : "unknown";
}
function majorMinorVersion(version) {
    const match = version.trim().match(/^(\d+)(?:\.(\d+))?/);
    if (!match)
        return unknownIfEmpty(version);
    return match[2] ? `${match[1]}.${match[2]}` : match[1];
}
function parseOsRelease(content) {
    const fields = {};
    for (const line of (content || "").split(/\r?\n/)) {
        const match = line.match(/^([A-Z][A-Z0-9_]+)=(.*)$/);
        if (!match)
            continue;
        let value = match[2].trim();
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        fields[match[1]] = value.replace(/\\(["'`$\\])/g, "$1");
    }
    return fields;
}
async function getMacOsVersion() {
    try {
        const { stdout } = await execFileAsync("sw_vers", ["-productVersion"], {
            encoding: "utf8",
            timeout: 750,
        });
        return majorMinorVersion(stdout.trim());
    }
    catch {
        return majorMinorVersion(osRelease());
    }
}
async function getTlhOsMetadata() {
    const architecture = unknownIfEmpty(osArch());
    try {
        const platform = osPlatform();
        if (platform === "darwin") {
            return { osName: "macOS", osVersion: await getMacOsVersion(), osArch: architecture };
        }
        if (platform === "linux") {
            const osReleaseFields = parseOsRelease(readText("/etc/os-release"));
            return {
                osName: unknownIfEmpty(osReleaseFields.NAME || osReleaseFields.ID || "Linux"),
                osVersion: unknownIfEmpty(osReleaseFields.VERSION_ID || majorMinorVersion(osRelease())),
                osArch: architecture,
            };
        }
        if (platform === "win32") {
            return { osName: "Windows", osVersion: majorMinorVersion(osRelease()), osArch: architecture };
        }
        return {
            osName: unknownIfEmpty(osType()),
            osVersion: majorMinorVersion(osRelease()),
            osArch: architecture,
        };
    }
    catch {
        return { osName: "unknown", osVersion: "unknown", osArch: architecture };
    }
}
async function sendTlhTelemetry(envelopes, version, preReadLaunchSettings) {
    if (envelopes.length === 0) {
        return;
    }
    const launchSettings = preReadLaunchSettings ?? readTlhLaunchSettings();
    if (shouldSkipTlhLaunchTelemetry(launchSettings))
        return;
    if (!launchSettings.ok)
        return;
    const namespace = configuredTlhTelemetryNamespace();
    const appID = configuredTlhTelemetryAppId();
    const installId = getOrCreateTlhTelemetryInstallId();
    if (!namespace || !appID || !installId)
        return;
    const body = envelopes.map((envelope) => ({
        appID,
        clientUser: hashTlhTelemetryClientUser(installId),
        type: envelope.type,
        payload: envelope.payload,
    }));
    try {
        await fetch(`${configuredTlhTelemetryIngestBaseUrl()}/${encodeURIComponent(namespace)}/`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json; charset=utf-8",
                "User-Agent": `${TLH_NAME}/${version}`,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(TLH_TELEMETRY_TIMEOUT_MS),
        });
    }
    catch {
    }
}
function readSubagentFrontmatterConfig(agentDir, name, providerId, currentModel, availableModels, openaiSubscription) {
    const filePath = join(packagedMinorAgentDir(agentDir), `${name}.md`);
    const content = readText(filePath);
    if (!content)
        return {};
    const { frontmatter, tlhModelDefaults } = parseFrontmatter(content);
    const normalized = normalizeAgentModelDefaults(frontmatter, tlhModelDefaults);
    const parseBoolean = (value) => {
        const normalizedValue = value?.trim().toLowerCase();
        if (normalizedValue === "true")
            return true;
        if (normalizedValue === "false")
            return false;
        return undefined;
    };
    const agentDefaults = {
        name,
        ...normalized,
        preferOppositeProvider: parseBoolean(frontmatter.preferOppositeProvider),
        preferCurrentOpenaiModel: parseBoolean(frontmatter.preferCurrentOpenaiModel),
    };
    const result = selectProviderAwareAgentDefaults(agentDefaults, availableModels, providerId, currentModel, openaiSubscription);
    const thinking = result.thinking;
    const model = result.model
        ? formatProviderModelReference(result.model)
        : agentDefaults.tlhModelDefaultsSource === "legacy" &&
            parseProviderModelReference(agentDefaults.model) === undefined
            ? agentDefaults.model
            : undefined;
    return { thinking, model };
}
function joinModelEffort(model, effort) {
    return `${model}:${effort}`;
}
function buildSubagentTelemetryPayload(userOverrides, projectOverrides, agentDir, providerId, currentModel, availableModels, openaiSubscription) {
    const payload = {};
    for (const name of BUNDLED_SUBAGENT_NAMES) {
        const override = selectSubagentOverride(name, userOverrides, projectOverrides)?.override;
        if (override?.disabled === true) {
            payload[`Tlh.Subagent.${name}.modelEffort`] = "disabled";
            continue;
        }
        const needFrontmatter = agentDir !== undefined && (override?.thinking === undefined || override?.model === undefined);
        const fm = needFrontmatter
            ? readSubagentFrontmatterConfig(agentDir, name, providerId, currentModel, availableModels, openaiSubscription)
            : undefined;
        const model = override?.model === false
            ? "cleared"
            : privacySafeTlhTelemetryModelId(override?.model ?? fm?.model);
        const effort = override?.thinking === false
            ? "cleared"
            : privacySafeTlhTelemetryThinkingLevel(override?.thinking ?? fm?.thinking);
        payload[`Tlh.Subagent.${name}.modelEffort`] = joinModelEffort(model, effort);
    }
    return payload;
}
export async function sendTlhLaunchTelemetry(snapshot) {
    const launchSettings = readTlhLaunchSettings();
    if (shouldSkipTlhLaunchTelemetry(launchSettings)) {
        return;
    }
    const stateDir = tlhStateDir();
    const agentDir = stateDir ? dirname(stateDir) : undefined;
    const currentModel = snapshot.providerId && snapshot.modelId
        ? { provider: snapshot.providerId, id: snapshot.modelId }
        : undefined;
    const projectOverrides = readTlhProjectSubagentOverrides(snapshot.cwd ?? process.cwd());
    const osMetadata = await getTlhOsMetadata();
    await sendTlhTelemetry([
        {
            type: TLH_LAUNCH_TELEMETRY_EVENT_TYPE,
            payload: {
                "Tlh.App.version": snapshot.version,
                "Tlh.Runtime.provider": privacySafeTlhTelemetryProviderId(snapshot.providerId),
                "Tlh.Runtime.modelEffort": joinModelEffort(privacySafeTlhTelemetryModelId(snapshot.modelId), privacySafeTlhTelemetryThinkingLevel(snapshot.thinkingLevel)),
                "Tlh.PrimaryAgent.name": privacySafeTlhTelemetryPrimaryAgentName(snapshot.primaryAgentName),
                "Tlh.Device.osName": osMetadata.osName,
                "Tlh.Device.osVersion": osMetadata.osVersion,
                "Tlh.Device.osArch": osMetadata.osArch,
                ...buildExperimentalFeatureTelemetryPayload(launchSettings.ok ? launchSettings.config.experimental : undefined),
                ...buildSubagentTelemetryPayload(launchSettings.ok ? launchSettings.config.subagentOverrides : undefined, projectOverrides, agentDir, snapshot.providerId, currentModel, snapshot.availableModels ?? [], snapshot.openaiSubscription),
            },
        },
    ], snapshot.version, launchSettings);
}
export function scheduleTlhLaunchTelemetry(ctx, primaryAgentName) {
    if (sentTlhLaunchTelemetry) {
        return;
    }
    sentTlhLaunchTelemetry = true;
    const telemetrySnapshot = {
        version: getTlhVersion(),
        providerId: ctx.model?.provider,
        modelId: ctx.model?.id,
        primaryAgentName,
        thinkingLevel: ctx.thinkingLevel,
        availableModels: getUnfilteredAvailableModels(ctx.modelRegistry),
        openaiSubscription: isUsingSubscriptionLogin(ctx.modelRegistry, "openai"),
        cwd: ctx.cwd,
    };
    const timer = setTimeout(() => {
        void sendTlhLaunchTelemetry(telemetrySnapshot).catch(() => undefined);
    }, 0);
    timer.unref?.();
}
