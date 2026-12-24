// Generated from scripts/lib/native-mcp-report.mts by scripts/runtime-typescript.mjs; edit the source, not this file.
// Count-only reporting about MCP configuration left over after the native MCP cutover,
// shared by `tlh doctor` (read-only) and `tlh update`. Findings never contain server
// names, URLs, values, or file contents: only counts and fixed field/key/kind names.
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ADAPTER_ONLY_KEYS, IMPORT_KINDS, parseLoose } from "./native-mcp-convert.mjs";
import { BUILTIN_MCP_EXCLUSION, NATIVE_MCP_CUTOVER_DOCS_URL, isAdapterEntry, isNativeMcpCutoverComplete, } from "./native-mcp-cutover.mjs";
const isRec = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const DOCS = `See ${NATIVE_MCP_CUTOVER_DOCS_URL}`;
/** Adapter-only per-server fields that Pi's native project `mcp.json` does not honor. */
const ADAPTER_ONLY_SERVER_FIELDS = [
    "directTools",
    "disabled",
    "toolPrefix",
    "includeTools",
    "excludeTools",
    "searchKeywords",
    "approveTools",
    "trace",
    "lifecycle",
    "idleTimeout",
    "requestTimeoutMs",
    "exposeResources",
    "debug",
    "protocolVersion",
    "tasks",
    "bearerToken",
    "bearerTokenEnv",
    "bearerTokenStore",
    "requestHeadersCommand",
    "caFile",
    "httpTransport",
    "inheritEnv",
    "socket",
    "pluginDataDir",
    "literalEnv",
];
/** pi-project-mcp-json 0.1.8: fields it recognises (everything else skips the server). */
const PROJECT_JSON_ALLOWED_FIELDS = new Set([
    "type",
    "timeout",
    "description",
    "protocol",
    "command",
    "args",
    "env",
    "cwd",
    "url",
    "headers",
    "oauth",
    // handled explicitly (dropped or translated)
    "disabled",
    "auth",
    "requestTimeoutMs",
    "lifecycle",
    "idleTimeout",
    "searchKeywords",
    "debug",
    "trace",
    "directTools",
    "includeTools",
    "excludeTools",
    "approveTools",
]);
const PROJECT_JSON_RESTRICTING = ["includeTools", "excludeTools", "approveTools"];
function readJsonc(path) {
    try {
        if (!lstatSync(path).isFile())
            return "unreadable";
    }
    catch {
        return undefined;
    }
    try {
        return parseLoose(readFileSync(path, "utf8")) ?? "unreadable";
    }
    catch {
        return "unreadable";
    }
}
function serverEntries(value) {
    const servers = value.mcpServers ?? value["mcp-servers"];
    return isRec(servers) ? servers : {};
}
function importKinds(value) {
    const imports = value.imports;
    if (!Array.isArray(imports))
        return [];
    const kinds = new Set();
    for (const kind of imports) {
        kinds.add(typeof kind === "string" && IMPORT_KINDS.includes(kind) ? kind : "other");
    }
    return [...kinds].sort();
}
function plural(count, noun) {
    return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
/** Adapter package or `-builtin:mcp` exclusion in the isolated settings, relative to the cutover marker. */
export function settingsMcpFindings(settings, { builtinNeedsMarker }) {
    if (!isRec(settings))
        return [];
    const findings = [];
    const complete = isNativeMcpCutoverComplete(settings);
    const adapters = Array.isArray(settings.packages)
        ? settings.packages.filter((entry) => isAdapterEntry(entry)).length
        : 0;
    if (complete && adapters > 0) {
        findings.push({
            level: "WARN",
            detail: `${plural(adapters, "MCP adapter package entry")} in settings.json after the native MCP cutover. ` +
                "The adapter replaces Pi MCP, so agents lose MCP access. Remove it with " +
                "`tlh remove <adapter package source>` or delete the entry from `packages` in settings.json. " +
                DOCS,
        });
    }
    const excluded = Array.isArray(settings.extensions) && settings.extensions.includes(BUILTIN_MCP_EXCLUSION);
    if (excluded && (complete || !builtinNeedsMarker)) {
        const managed = isRec(settings.tlh) && settings.tlh.builtinMcpExclusionManaged === true;
        findings.push({
            level: "WARN",
            detail: managed
                ? `settings.json extensions contains "${BUILTIN_MCP_EXCLUSION}" (TLH-managed), which disables Pi MCP; \`tlh update\` withdraws it. ${DOCS}`
                : `settings.json extensions contains "${BUILTIN_MCP_EXCLUSION}", which disables Pi MCP. Remove that entry from the isolated settings.json to use MCP servers. ${DOCS}`,
        });
    }
    return findings;
}
function globalFindings(agentDir, homeDir) {
    const findings = [];
    const adapterFile = readJsonc(join(agentDir, "mcp-adapter.json"));
    if (adapterFile === "unreadable") {
        findings.push({
            level: "INFO",
            detail: `mcp-adapter.json in the agent dir exists but is unreadable; Pi MCP ignores it. ${DOCS}`,
        });
    }
    else if (adapterFile) {
        const kinds = importKinds(adapterFile);
        findings.push({
            level: kinds.length > 0 ? "WARN" : "INFO",
            detail: `mcp-adapter.json in the agent dir is not read by Pi MCP (${plural(Object.keys(serverEntries(adapterFile)).length, "server")}` +
                `${kinds.length > 0 ? `; adapter imports not loaded: ${kinds.join(", ")}` : ""}). ${DOCS}`,
        });
    }
    const shared = readJsonc(join(homeDir, ".config", "mcp", "mcp.json"));
    if (shared === "unreadable") {
        findings.push({
            level: "INFO",
            detail: `~/.config/mcp/mcp.json exists but is unreadable; Pi MCP does not read it. ${DOCS}`,
        });
    }
    else if (shared) {
        const kinds = importKinds(shared);
        findings.push({
            level: kinds.length > 0 ? "WARN" : "INFO",
            detail: `~/.config/mcp/mcp.json is shared with other clients and not read by Pi MCP (${plural(Object.keys(serverEntries(shared)).length, "server")}` +
                `${kinds.length > 0 ? `; adapter imports not loaded: ${kinds.join(", ")}` : ""}). ${DOCS}`,
        });
    }
    const native = readJsonc(join(agentDir, "mcp.json"));
    if (isRec(native)) {
        const keys = ADAPTER_ONLY_KEYS.filter((key) => key !== "mcpServers" && native[key] !== undefined);
        if (keys.length > 0) {
            const kinds = importKinds(native);
            findings.push({
                level: "WARN",
                detail: `agent-dir mcp.json carries adapter-only top-level keys Pi MCP ignores: ${keys.join(", ")}` +
                    `${kinds.length > 0 ? ` (imports: ${kinds.join(", ")})` : ""}. ${DOCS}`,
            });
        }
    }
    return findings;
}
/** Servers in a `.mcp.json` that pi-project-mcp-json 0.1.8 skips, counted by fixed reason. */
export function countProjectMcpJsonSkips(root) {
    const counts = {};
    const bump = (key, by = 1) => {
        counts[key] = (counts[key] ?? 0) + by;
    };
    const servers = root.mcpServers;
    if (!isRec(servers))
        return counts;
    const settings = root.settings;
    if (isRec(settings) &&
        "approveTools" in settings &&
        settings.approveTools !== false &&
        !(Array.isArray(settings.approveTools) && settings.approveTools.length === 0)) {
        bump("settings.approveTools", Object.keys(servers).length);
        return counts;
    }
    for (const entry of Object.values(servers)) {
        if (!isRec(entry))
            continue;
        if (entry.disabled === true)
            continue;
        if (entry.disabled !== undefined && entry.disabled !== false) {
            bump("disabled");
            continue;
        }
        if ("auth" in entry && entry.auth !== "oauth" && entry.auth !== false) {
            bump("auth");
            continue;
        }
        const restricting = PROJECT_JSON_RESTRICTING.find((field) => field in entry);
        if (restricting) {
            bump(restricting);
            continue;
        }
        if ("headersHelper" in entry) {
            bump("headersHelper");
            continue;
        }
        if (Object.keys(entry).some((key) => !PROJECT_JSON_ALLOWED_FIELDS.has(key))) {
            bump("unknown fields");
        }
    }
    return counts;
}
function projectTrustState(agentDir, projectDir, settings) {
    const mode = isRec(settings) ? settings.defaultProjectTrust : undefined;
    let decision;
    try {
        const raw = JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf8").replace(/^\uFEFF/, ""));
        if (isRec(raw)) {
            const decisions = new Map();
            for (const [key, value] of Object.entries(raw)) {
                if (typeof value !== "boolean")
                    continue;
                let canonical = resolve(key);
                try {
                    canonical = realpathSync(canonical);
                }
                catch {
                    // keep the resolved path for stale entries
                }
                decisions.set(canonical, value);
            }
            let current = realpathSync(projectDir);
            for (;;) {
                const found = decisions.get(current);
                if (found !== undefined) {
                    decision = found;
                    break;
                }
                const parent = dirname(current);
                if (parent === current)
                    break;
                current = parent;
            }
        }
    }
    catch {
        // no readable trust store: no saved decision
    }
    if (decision !== undefined)
        return decision ? "trusted" : "untrusted";
    if (mode === "always")
        return "trusted";
    if (mode === "never")
        return "untrusted";
    return "undecided";
}
function projectFindings(agentDir, projectDir, settings) {
    const findings = [];
    const hint = "Run `tlh defaults migrate-mcp --project . ` to preview the conversion.";
    const overlay = readJsonc(join(projectDir, ".pi", "mcp-adapter.json"));
    if (overlay) {
        findings.push({
            level: "WARN",
            detail: `project .pi/mcp-adapter.json exists (${overlay === "unreadable" ? "unreadable" : plural(Object.keys(serverEntries(overlay)).length, "server")}); Pi MCP ignores it. ${hint}`,
        });
    }
    const native = readJsonc(join(projectDir, ".pi", "mcp.json"));
    const record = isRec(settings) && isRec(settings.tlh) ? settings.tlh.nativeMcpCutover : undefined;
    const format = isRec(record) ? record.adapterFormat : undefined;
    if (isRec(native) && format !== "v5") {
        const fields = new Set();
        let servers = 0;
        for (const entry of Object.values(serverEntries(native))) {
            if (!isRec(entry))
                continue;
            const found = ADAPTER_ONLY_SERVER_FIELDS.filter((field) => field in entry);
            if (typeof entry.auth === "string")
                found.push("auth");
            if (found.length > 0)
                servers++;
            for (const field of found)
                fields.add(field);
        }
        const topKeys = ADAPTER_ONLY_KEYS.filter((key) => key !== "mcpServers" && native[key] !== undefined);
        if (servers > 0 || topKeys.length > 0) {
            const parts = [
                ...(servers > 0
                    ? [`${plural(servers, "server")} with fields ${[...fields].sort().join(", ")}`]
                    : []),
                ...(topKeys.length > 0 ? [`top-level keys ${topKeys.join(", ")}`] : []),
            ];
            findings.push({
                level: "WARN",
                detail: `project .pi/mcp.json has adapter-only settings Pi MCP ignores (${parts.join("; ")}). ${hint}`,
            });
        }
    }
    const root = readJsonc(join(projectDir, ".mcp.json"));
    if (isRec(root)) {
        const skips = countProjectMcpJsonSkips(root);
        const total = Object.values(skips).reduce((sum, count) => sum + count, 0);
        if (total > 0) {
            const reasons = Object.entries(skips)
                .map(([reason, count]) => `${reason} ${count}`)
                .join(", ");
            findings.push({
                level: "WARN",
                detail: `root .mcp.json: pi-project-mcp-json still skips ${plural(total, "server")} (${reasons}). ` +
                    "Define them natively in .pi/mcp.json; root .mcp.json is shared with other clients and tlh never edits it.",
            });
        }
        const global = readJsonc(join(agentDir, "mcp.json"));
        if (isRec(global)) {
            const globalNames = new Set(Object.keys(isRec(global.mcpServers) ? global.mcpServers : {}));
            const collisions = Object.keys(serverEntries(root)).filter((name) => globalNames.has(name)).length;
            if (collisions > 0) {
                findings.push({
                    level: "INFO",
                    detail: `${plural(collisions, "root .mcp.json server")} share a name with a global mcp.json server; the global one wins in Pi MCP.`,
                });
            }
        }
    }
    if (existsSync(join(projectDir, ".pi", "mcp.json"))) {
        const trust = projectTrustState(agentDir, projectDir, settings);
        if (trust === "undecided") {
            findings.push({
                level: "INFO",
                detail: "project .pi/mcp.json is only loaded in trusted projects; headless runs (print, json, rpc, including subagents) skip it without a saved `/trust` decision.",
            });
        }
        else if (trust === "untrusted") {
            findings.push({
                level: "INFO",
                detail: "this project is untrusted, so project .pi/mcp.json is not loaded.",
            });
        }
    }
    return findings;
}
/** Doctor view: settings findings plus leftover global config and the current project's config. */
export function collectNativeMcpFindings({ agentDir, homeDir, projectDir, settings, }) {
    return [
        ...settingsMcpFindings(settings, { builtinNeedsMarker: false }),
        ...globalFindings(agentDir, homeDir),
        ...projectFindings(agentDir, projectDir, settings),
    ];
}
