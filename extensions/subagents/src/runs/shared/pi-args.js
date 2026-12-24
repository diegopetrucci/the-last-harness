// Generated from extensions/subagents/src/runs/shared/pi-args.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isExtensionToolPath, normalizeLegacyMcpTools } from "../../agents/identity.js";
import { TEMP_ROOT_DIR } from "../../shared/types.js";
import { splitKnownThinkingSuffix } from "../../shared/model-info.js";
const TASK_ARG_LIMIT = 8000;
export const CONTACT_SUPERVISOR_TOOL_NAME = "contact_supervisor";
export const INVALID_LAZY_SKILL_TOOL_POLICY_ERROR = "Cannot combine lazy skills with extension-path-only tools: list each extension tool name alongside its extension path (read is injected automatically).";
const RUNTIME_EXTENSION_SUFFIX = path.extname(fileURLToPath(import.meta.url)) === ".ts" ? ".ts" : ".js";
const PROMPT_RUNTIME_EXTENSION_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), `subagent-prompt-runtime${RUNTIME_EXTENSION_SUFFIX}`);
export const SUBAGENT_CHILD_ENV = "PI_SUBAGENT_CHILD";
export const SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV = "PI_SUBAGENT_ORCHESTRATOR_SESSION_ID";
export const SUBAGENT_SUPERVISOR_BRIDGE_ENV = "PI_SUBAGENT_SUPERVISOR_BRIDGE";
export const SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV = "PI_SUBAGENT_SUPERVISOR_CHANNEL_DIR";
export const SUBAGENT_RUN_ID_ENV = "PI_SUBAGENT_RUN_ID";
export const SUBAGENT_CHILD_AGENT_ENV = "PI_SUBAGENT_CHILD_AGENT";
export const SUBAGENT_PROJECT_AGENT_GUIDANCE_ENV = "PI_SUBAGENT_PROJECT_AGENT_GUIDANCE";
export const SUBAGENT_TK_TICKET_ID_ENV = "PI_SUBAGENT_TK_TICKET_ID";
export const SUBAGENT_CHILD_INDEX_ENV = "PI_SUBAGENT_CHILD_INDEX";
export const SUBAGENT_PARENT_EVENT_SINK_ENV = "PI_SUBAGENT_PARENT_EVENT_SINK";
export const SUBAGENT_PARENT_CONTROL_INBOX_ENV = "PI_SUBAGENT_PARENT_CONTROL_INBOX";
export const SUBAGENT_PARENT_ROOT_RUN_ID_ENV = "PI_SUBAGENT_PARENT_ROOT_RUN_ID";
export const SUBAGENT_PARENT_RUN_ID_ENV = "PI_SUBAGENT_PARENT_RUN_ID";
export const SUBAGENT_PARENT_CHILD_INDEX_ENV = "PI_SUBAGENT_PARENT_CHILD_INDEX";
export const SUBAGENT_PARENT_DEPTH_ENV = "PI_SUBAGENT_PARENT_DEPTH";
export const SUBAGENT_PARENT_PATH_ENV = "PI_SUBAGENT_PARENT_PATH";
export const SUBAGENT_PARENT_CAPABILITY_TOKEN_ENV = "PI_SUBAGENT_PARENT_CAPABILITY_TOKEN";
export const SUBAGENT_PARENT_SESSION_ENV = "PI_SUBAGENT_PARENT_SESSION";
export const SUBAGENT_STEER_INBOX_ENV = "PI_SUBAGENT_STEER_INBOX";
export const RETIRED_NESTED_ROUTE_ENV_VARS = [
    SUBAGENT_PARENT_EVENT_SINK_ENV,
    SUBAGENT_PARENT_CONTROL_INBOX_ENV,
    SUBAGENT_PARENT_ROOT_RUN_ID_ENV,
    SUBAGENT_PARENT_RUN_ID_ENV,
    SUBAGENT_PARENT_CHILD_INDEX_ENV,
    SUBAGENT_PARENT_DEPTH_ENV,
    SUBAGENT_PARENT_PATH_ENV,
    SUBAGENT_PARENT_CAPABILITY_TOKEN_ENV,
];
export const RETIRED_NESTED_ORCHESTRATION_ERROR = "Nested subagent orchestration is retired; start a direct single or parallel run without legacy nested route metadata.";
export function hasRetiredNestedRouteEnv(env = process.env) {
    return RETIRED_NESTED_ROUTE_ENV_VARS.some((name) => Object.hasOwn(env, name));
}
function isRetiredNestedChildRuntime(env = process.env) {
    return env[SUBAGENT_CHILD_ENV] === "1";
}
export function retiredNestedLaunchError(value) {
    if (value !== null &&
        typeof value === "object" &&
        (Object.hasOwn(value, "nestedRoute") || Object.hasOwn(value, "nestedSelf"))) {
        return RETIRED_NESTED_ORCHESTRATION_ERROR;
    }
    return hasRetiredNestedRouteEnv() || isRetiredNestedChildRuntime()
        ? RETIRED_NESTED_ORCHESTRATION_ERROR
        : undefined;
}
const CHILD_MCP_TOOL_ENTRIES = [
    "mcp__*",
    "list_mcp_resources",
    "list_mcp_resource_templates",
    "read_mcp_resource",
];
function canonicalChildExtensionPath(extensionPath, cwd) {
    const resolvedPath = path.resolve(cwd, extensionPath);
    try {
        return fs.realpathSync(resolvedPath);
    }
    catch {
        return resolvedPath;
    }
}
function appendUniqueChildExtensionPath(extensionPaths, seenCanonicalPaths, extensionPath, cwd) {
    const canonicalPath = canonicalChildExtensionPath(extensionPath, cwd);
    if (seenCanonicalPaths.has(canonicalPath))
        return;
    seenCanonicalPaths.add(canonicalPath);
    extensionPaths.push(extensionPath);
}
function resolveToolPolicy(tools, requireReadTool = false) {
    if (tools === undefined) {
        return { namedToolNames: [], toolExtensionPaths: [], hasOnlyExtensionPaths: false };
    }
    const declaredTools = Array.isArray(tools)
        ? normalizeLegacyMcpTools(tools.filter((tool) => typeof tool === "string"))
            .filter((tool) => !tool.startsWith("mcp__"))
        : [];
    const toolExtensionPaths = [...new Set(declaredTools.filter(isExtensionToolPath))];
    const namedToolNames = [...new Set(declaredTools.filter((tool) => !isExtensionToolPath(tool)))];
    const hasOnlyExtensionPaths = toolExtensionPaths.length > 0 && namedToolNames.length === 0;
    return {
        namedToolNames,
        toolExtensionPaths,
        hasOnlyExtensionPaths,
        ...(hasOnlyExtensionPaths && requireReadTool
            ? { error: INVALID_LAZY_SKILL_TOOL_POLICY_ERROR }
            : {}),
    };
}
export function validatePiToolPolicy(input) {
    return resolveToolPolicy(input.tools, input.requireReadTool).error;
}
function sanitizeSupervisorChannelSegment(value) {
    return (value
        .trim()
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "unknown");
}
function supervisorChannelDir(runId, agent, childIndex) {
    return path.join(TEMP_ROOT_DIR, "supervisor-channels", `${sanitizeSupervisorChannelSegment(runId)}-${sanitizeSupervisorChannelSegment(agent)}-${childIndex}`);
}
export function applyThinkingSuffix(model, thinking, replaceExisting = false) {
    if (!model || !thinking)
        return model;
    const { thinkingSuffix } = splitKnownThinkingSuffix(model);
    if (thinkingSuffix) {
        return replaceExisting ? `${model.slice(0, -thinkingSuffix.length)}:${thinking}` : model;
    }
    return `${model}:${thinking}`;
}
export function buildPiArgs(input) {
    let tempDir;
    try {
        return buildPiArgsInternal(input, (createdTempDir) => {
            tempDir = createdTempDir;
        });
    }
    catch (error) {
        cleanupTempDir(tempDir);
        throw error;
    }
}
function buildPiArgsInternal(input, onTempDirCreated) {
    const args = [...input.baseArgs];
    if (input.sessionFile) {
        fs.mkdirSync(path.dirname(input.sessionFile), { recursive: true });
        args.push("--session", input.sessionFile);
    }
    else {
        if (!input.sessionEnabled) {
            args.push("--no-session");
        }
        if (input.sessionDir) {
            fs.mkdirSync(input.sessionDir, { recursive: true });
            args.push("--session-dir", input.sessionDir);
        }
    }
    const modelArg = applyThinkingSuffix(input.model, input.thinking);
    if (modelArg) {
        args.push("--model", modelArg);
    }
    const contactSupervisorDisallowed = input.supervisorBridge === false;
    const requiresContactSupervisor = !contactSupervisorDisallowed;
    const requiresReadTool = input.inheritSkills || input.requireReadTool === true;
    const toolPolicy = resolveToolPolicy(input.tools, requiresReadTool);
    if (toolPolicy.error)
        throw new Error(toolPolicy.error);
    const { namedToolNames, toolExtensionPaths, hasOnlyExtensionPaths } = toolPolicy;
    if (input.tools !== undefined) {
        if (hasOnlyExtensionPaths) {
            args.push("--no-builtin-tools");
        }
        else {
            const allowedToolNames = [...namedToolNames];
            if (requiresReadTool && !allowedToolNames.includes("read")) {
                allowedToolNames.unshift("read");
            }
            if (requiresContactSupervisor && !allowedToolNames.includes(CONTACT_SUPERVISOR_TOOL_NAME)) {
                allowedToolNames.push(CONTACT_SUPERVISOR_TOOL_NAME);
            }
            if (allowedToolNames.includes("codemode")) {
                allowedToolNames.push(...CHILD_MCP_TOOL_ENTRIES);
            }
            if (allowedToolNames.length > 0) {
                args.push("--tools", allowedToolNames.join(","));
            }
            else {
                args.push("--no-tools");
            }
        }
    }
    if (contactSupervisorDisallowed) {
        args.push("--exclude-tools", CONTACT_SUPERVISOR_TOOL_NAME);
    }
    const extensionPaths = [];
    const seenCanonicalExtensionPaths = new Set();
    const childCwd = input.cwd ?? process.cwd();
    for (const extPath of [
        ...toolExtensionPaths,
        ...(input.extensions ?? []),
        ...(input.subagentOnlyExtensions ?? []),
    ]) {
        appendUniqueChildExtensionPath(extensionPaths, seenCanonicalExtensionPaths, extPath, childCwd);
    }
    const runtimeCanonicalPath = canonicalChildExtensionPath(PROMPT_RUNTIME_EXTENSION_PATH, childCwd);
    const runtimeIndex = extensionPaths.findIndex((extPath) => canonicalChildExtensionPath(extPath, childCwd) === runtimeCanonicalPath);
    const runtimeExtensionPath = runtimeIndex === -1 ? PROMPT_RUNTIME_EXTENSION_PATH : extensionPaths[runtimeIndex];
    if (runtimeIndex !== -1)
        extensionPaths.splice(runtimeIndex, 1);
    extensionPaths.push(runtimeExtensionPath);
    if (input.extensions !== undefined) {
        args.push("--no-extensions");
    }
    for (const extPath of extensionPaths) {
        args.push("--extension", extPath);
    }
    if (!input.inheritSkills) {
        args.push("--no-skills");
    }
    let tempDir;
    if (input.systemPrompt !== undefined && input.systemPrompt !== null) {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
        onTempDirCreated(tempDir);
        const stem = (input.promptFileStem ?? "prompt").replace(/[^\w.-]/g, "_");
        const promptPath = path.join(tempDir, `${stem}.md`);
        fs.writeFileSync(promptPath, input.systemPrompt, { mode: 0o600 });
        args.push(input.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt", promptPath);
    }
    if (input.task.length > TASK_ARG_LIMIT) {
        if (!tempDir) {
            tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
            onTempDirCreated(tempDir);
        }
        const taskFilePath = path.join(tempDir, "task.md");
        fs.writeFileSync(taskFilePath, `Task: ${input.task}`, { mode: 0o600 });
        args.push(`@${taskFilePath}`);
    }
    else {
        args.push(`Task: ${input.task}`);
    }
    const env = {};
    env[SUBAGENT_CHILD_ENV] = "1";
    env.PI_SUBAGENT_INHERIT_PROJECT_CONTEXT = input.inheritProjectContext ? "1" : "0";
    env.PI_SUBAGENT_INHERIT_SKILLS = input.inheritSkills ? "1" : "0";
    env[SUBAGENT_PROJECT_AGENT_GUIDANCE_ENV] = input.projectAgentGuidance === true ? "1" : "0";
    env[SUBAGENT_TK_TICKET_ID_ENV] =
        input.projectAgentGuidance === true && input.childAgentName === "developer"
            ? input.ticketId
            : undefined;
    env[SUBAGENT_SUPERVISOR_BRIDGE_ENV] = contactSupervisorDisallowed ? "0" : "1";
    if (input.parentSessionId) {
        env[SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV] = input.parentSessionId;
    }
    if (!contactSupervisorDisallowed &&
        input.parentSessionId &&
        input.runId &&
        input.childAgentName) {
        const childIndex = input.childIndex ?? 0;
        const channelDir = supervisorChannelDir(input.runId, input.childAgentName, childIndex);
        fs.mkdirSync(path.join(channelDir, "requests"), { recursive: true });
        env[SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV] = channelDir;
    }
    if (input.runId) {
        env[SUBAGENT_RUN_ID_ENV] = input.runId;
    }
    if (input.childAgentName) {
        env[SUBAGENT_CHILD_AGENT_ENV] = input.childAgentName;
    }
    if (input.childIndex !== undefined) {
        env[SUBAGENT_CHILD_INDEX_ENV] = String(input.childIndex);
    }
    if (input.steerInboxDir) {
        env[SUBAGENT_STEER_INBOX_ENV] = input.steerInboxDir;
    }
    env[SUBAGENT_PARENT_SESSION_ENV] =
        input.parentSessionId ?? process.env[SUBAGENT_PARENT_SESSION_ENV] ?? "";
    const parentTicketsDir = process.env.TICKETS_DIR;
    if (parentTicketsDir) {
        env.TICKETS_DIR = parentTicketsDir;
        env.TLH_TICKETS_DIR_AUTO = undefined;
    }
    return { args, env, tempDir };
}
export function cleanupTempDir(tempDir) {
    if (!tempDir)
        return;
    try {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
    catch {
    }
}
