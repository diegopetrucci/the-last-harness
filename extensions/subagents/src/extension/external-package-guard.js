// Generated from extensions/subagents/src/extension/external-package-guard.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { RETIRED_TLH_SUBAGENTS_DEFAULT_PACKAGE_SOURCES, packageIdentity, packageSourceOf, } from "../../../../scripts/lib/default-extensions.mjs";
import { parseSettingsJson } from "../../../shared/settings-json.js";
import * as fs from "node:fs";
import * as path from "node:path";
const EXTERNAL_SUBAGENT_PACKAGE_IDENTITIES = new Set(RETIRED_TLH_SUBAGENTS_DEFAULT_PACKAGE_SOURCES.map(packageIdentity));
export function externalSubagentPackageIdentity(entry) {
    const identity = packageIdentity(entry);
    return identity?.startsWith("local:") ? undefined : identity;
}
function settingsMatches(settingsPath, scope) {
    let settings;
    try {
        settings = parseSettingsJson(fs.readFileSync(settingsPath, "utf8"));
    }
    catch {
        return [];
    }
    if (!settings || !Array.isArray(settings.packages))
        return [];
    const matches = [];
    const seen = new Set();
    for (const entry of settings.packages) {
        const source = packageSourceOf(entry)?.trim();
        const identity = externalSubagentPackageIdentity(source);
        if (!source ||
            !identity ||
            !EXTERNAL_SUBAGENT_PACKAGE_IDENTITIES.has(identity) ||
            seen.has(identity))
            continue;
        seen.add(identity);
        matches.push({ scope, settingsPath, source, identity });
    }
    return matches;
}
export function findConfiguredExternalSubagentPackages(options) {
    const userSettingsPath = path.join(options.agentDir, "settings.json");
    const projectSettingsPath = path.join(options.cwd, options.configDirName, "settings.json");
    return [
        ...settingsMatches(userSettingsPath, "user"),
        ...settingsMatches(projectSettingsPath, "project"),
    ];
}
export function externalSubagentCoexistenceWarning(matches) {
    const scopes = [...new Set(matches.map((match) => match.scope))].join(" and ");
    return `TLH bundled subagents did not register because an external pi-subagents package remains active in ${scopes} settings. Remove that external package entry and restart tlh to enable the bundled subagents runtime.`;
}
