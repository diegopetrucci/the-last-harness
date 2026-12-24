// Generated from extensions/the-last-harness/mcp-tools.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export const CODEMODE_TOOL_NAME = "codemode";
const MCP_RESOURCE_TOOL_NAMES = new Set([
    "list_mcp_resources",
    "list_mcp_resource_templates",
    "read_mcp_resource",
]);
const NATIVE_MCP_TOOL_NAME = /^mcp__\S+?__\S+$/;
export function getMcpToolKind(toolName, toolInfo) {
    if (toolName === CODEMODE_TOOL_NAME) {
        return "codemode";
    }
    if (MCP_RESOURCE_TOOL_NAMES.has(toolName)) {
        return "resource";
    }
    if (NATIVE_MCP_TOOL_NAME.test(toolName)) {
        return "tool";
    }
    const namespace = toolInfo?.namespace?.name;
    if (typeof namespace === "string" && namespace.startsWith("mcp__")) {
        return "tool";
    }
    return undefined;
}
export function isNativeMcpCall(kind) {
    return kind === "tool" || kind === "resource";
}
