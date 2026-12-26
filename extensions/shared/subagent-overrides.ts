import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Subagent settings follow the nearest project marker, even from a nested cwd.
 * A legacy .agents directory marks a boundary without enabling agent discovery there.
 * The detached runner supplies the config directory name without importing Pi.
 */
export function resolveSubagentProjectPaths(cwd: string, agentDir: string, configDirName: string) {
  const home = resolve(homedir());
  const profileDir = dirname(resolve(agentDir));
  let current = resolve(cwd);
  while (true) {
    const configDir = join(current, configDirName);
    if (
      current !== home &&
      ((configDir !== profileDir && isDirectory(configDir)) ||
        isDirectory(join(current, ".agents")))
    ) {
      return {
        projectAgentsDir: join(configDir, "agents"),
        projectSettingsPath: join(configDir, "settings.json"),
      };
    }

    const parent = dirname(current);
    if (parent === current) return { projectAgentsDir: null, projectSettingsPath: null };
    current = parent;
  }
}

export function readSubagentSettingsFile(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read settings file '${filePath}': ${message}`, { cause: error });
  }

  let parsed: unknown;
  try {
    const normalizedRaw = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    parsed = JSON.parse(normalizedRaw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse settings file '${filePath}': ${message}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Settings file '${filePath}' must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

/** A project entry replaces the entire user entry for that role, even when empty. */
export function selectSubagentOverride<T>(
  name: string,
  user: Readonly<Record<string, T>> | undefined,
  project: Readonly<Record<string, T>> | undefined,
): { scope: "user" | "project"; override: T } | undefined {
  if (project && Object.hasOwn(project, name)) return { scope: "project", override: project[name] };
  if (user && Object.hasOwn(user, name)) return { scope: "user", override: user[name] };
  return undefined;
}
