/**
 * Shared native MCP / codemode tool identity module (Pi 1.11 built-in MCP).
 *
 * Pi names MCP tools `mcp__<server>__<tool>`, declares three resource tools, and
 * exposes codemode as the `codemode` tool. Classification is by tool name, with
 * the 1.11 `ToolInfo.namespace` (`mcp__<server>`) accepted as extra evidence for
 * MCP tools. Source paths and package names carry no reliable MCP evidence.
 */

import type { ToolInfo } from "@earendil-works/pi-coding-agent";

export const CODEMODE_TOOL_NAME = "codemode";

const MCP_RESOURCE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

const NATIVE_MCP_TOOL_NAME = /^mcp__\S+?__\S+$/;

export type McpToolKind = "tool" | "resource" | "codemode";

/**
 * Classifies a tool as a native MCP server tool ("tool"), an MCP resource tool
 * ("resource"), the codemode tool ("codemode"), or non-MCP (undefined).
 */
export function getMcpToolKind(
  toolName: string,
  toolInfo?: Pick<ToolInfo, "namespace">,
): McpToolKind | undefined {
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

/** True for tools that call an MCP server: server tools and resource tools (not codemode). */
export function isNativeMcpCall(kind: McpToolKind | undefined): boolean {
  return kind === "tool" || kind === "resource";
}
