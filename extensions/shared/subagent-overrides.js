// Generated from extensions/shared/subagent-overrides.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
function isDirectory(path) {
    try {
        return statSync(path).isDirectory();
    }
    catch {
        return false;
    }
}
export function resolveSubagentProjectPaths(cwd, agentDir, configDirName) {
    const home = resolve(homedir());
    const profileDir = dirname(resolve(agentDir));
    let current = resolve(cwd);
    while (true) {
        const configDir = join(current, configDirName);
        if (current !== home &&
            ((configDir !== profileDir && isDirectory(configDir)) ||
                isDirectory(join(current, ".agents")))) {
            return {
                projectAgentsDir: join(configDir, "agents"),
                projectSettingsPath: join(configDir, "settings.json"),
            };
        }
        const parent = dirname(current);
        if (parent === current)
            return { projectAgentsDir: null, projectSettingsPath: null };
        current = parent;
    }
}
export function readSubagentSettingsFile(filePath) {
    if (!existsSync(filePath))
        return {};
    let raw;
    try {
        raw = readFileSync(filePath, "utf-8");
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to read settings file '${filePath}': ${message}`, { cause: error });
    }
    let parsed;
    try {
        const normalizedRaw = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
        parsed = JSON.parse(normalizedRaw);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to parse settings file '${filePath}': ${message}`, { cause: error });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Settings file '${filePath}' must contain a JSON object.`);
    }
    return parsed;
}
export function selectSubagentOverride(name, user, project) {
    if (project && Object.hasOwn(project, name))
        return { scope: "project", override: project[name] };
    if (user && Object.hasOwn(user, name))
        return { scope: "user", override: user[name] };
    return undefined;
}
