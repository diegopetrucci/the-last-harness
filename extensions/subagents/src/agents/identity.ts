import type { AgentConfig } from "./agents.ts";

const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*$/;

function normalizePackageName(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9.-]/g, "")
    .replace(/-+/g, "-")
    .replace(/\.+/g, ".")
    .replace(/(?:^[-.]+|[-.]+$)/g, "");
}

export function parsePackageName(
  value: unknown,
  label = "package",
): { packageName?: string; error?: string } {
  if (value === undefined || value === false || value === "") return { packageName: undefined };
  if (typeof value !== "string")
    return { error: `${label} must be a string or false when provided.` };
  const packageName = normalizePackageName(value);
  if (!packageName || !IDENTIFIER_PATTERN.test(packageName))
    return { error: `${label} is invalid after sanitization.` };
  return { packageName };
}

export function buildRuntimeName(localName: string, packageName?: string): string {
  const trimmedPackage = packageName?.trim();
  return trimmedPackage ? `${trimmedPackage}.${localName}` : localName;
}

export function isExtensionToolPath(tool: string): boolean {
  return tool.includes("/") || tool.endsWith(".ts") || tool.endsWith(".js");
}

export function frontmatterNameForConfig(
  config: Pick<AgentConfig, "name" | "localName" | "packageName">,
): string {
  if (config.localName) return config.localName;
  if (config.packageName && config.name.startsWith(`${config.packageName}.`)) {
    return config.name.slice(config.packageName.length + 1);
  }
  return config.name;
}

/**
 * Migrates legacy MCP adapter tool entries: a bare `mcp` entry becomes `codemode`
 * (TLH then appends the native MCP entries) and `mcp:`-prefixed entries are dropped.
 * Order is preserved and duplicates are removed.
 */
export function normalizeLegacyMcpTools(tools: readonly string[]): string[] {
  const normalized: string[] = [];
  for (const raw of tools) {
    const tool = raw.trim();
    if (!tool || tool.startsWith("mcp:")) continue;
    const mapped = tool === "mcp" ? "codemode" : tool;
    if (!normalized.includes(mapped)) normalized.push(mapped);
  }
  return normalized;
}
