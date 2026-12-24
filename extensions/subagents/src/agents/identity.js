// Generated from extensions/subagents/src/agents/identity.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*$/;
function normalizePackageName(value) {
    const trimmed = value?.trim();
    if (!trimmed)
        return undefined;
    return trimmed
        .toLowerCase()
        .replace(/\s+/g, "-")
        .replace(/[^a-z0-9.-]/g, "")
        .replace(/-+/g, "-")
        .replace(/\.+/g, ".")
        .replace(/(?:^[-.]+|[-.]+$)/g, "");
}
export function parsePackageName(value, label = "package") {
    if (value === undefined || value === false || value === "")
        return { packageName: undefined };
    if (typeof value !== "string")
        return { error: `${label} must be a string or false when provided.` };
    const packageName = normalizePackageName(value);
    if (!packageName || !IDENTIFIER_PATTERN.test(packageName))
        return { error: `${label} is invalid after sanitization.` };
    return { packageName };
}
export function buildRuntimeName(localName, packageName) {
    const trimmedPackage = packageName?.trim();
    return trimmedPackage ? `${trimmedPackage}.${localName}` : localName;
}
export function isExtensionToolPath(tool) {
    return tool.includes("/") || tool.endsWith(".ts") || tool.endsWith(".js");
}
export function frontmatterNameForConfig(config) {
    if (config.localName)
        return config.localName;
    if (config.packageName && config.name.startsWith(`${config.packageName}.`)) {
        return config.name.slice(config.packageName.length + 1);
    }
    return config.name;
}
export function normalizeLegacyMcpTools(tools) {
    const normalized = [];
    for (const raw of tools) {
        const tool = raw.trim();
        if (!tool || tool.startsWith("mcp:"))
            continue;
        const mapped = tool === "mcp" ? "codemode" : tool;
        if (!normalized.includes(mapped))
            normalized.push(mapped);
    }
    return normalized;
}
