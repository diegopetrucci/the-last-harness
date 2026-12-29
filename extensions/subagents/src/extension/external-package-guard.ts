import {
  RETIRED_TLH_SUBAGENTS_DEFAULT_PACKAGE_SOURCES,
  packageIdentity,
  packageSourceOf,
} from "../../../../scripts/lib/default-extensions.mjs";
import { parseSettingsJson } from "../../../shared/settings-json.ts";
import * as fs from "node:fs";
import * as path from "node:path";

const EXTERNAL_SUBAGENT_PACKAGE_IDENTITIES = new Set(
  RETIRED_TLH_SUBAGENTS_DEFAULT_PACKAGE_SOURCES.map(packageIdentity),
);

interface ExternalSubagentPackageMatch {
  scope: "user" | "project";
  settingsPath: string;
  source: string;
  identity: string;
}

export function externalSubagentPackageIdentity(entry: unknown): string | undefined {
  const identity = packageIdentity(entry);
  // Local paths do not establish ownership of a retired external package.
  return identity?.startsWith("local:") ? undefined : identity;
}

function settingsMatches(
  settingsPath: string,
  scope: ExternalSubagentPackageMatch["scope"],
): ExternalSubagentPackageMatch[] {
  let settings: ReturnType<typeof parseSettingsJson>;
  try {
    settings = parseSettingsJson(fs.readFileSync(settingsPath, "utf8"));
  } catch {
    return [];
  }
  if (!settings || !Array.isArray(settings.packages)) return [];

  const matches: ExternalSubagentPackageMatch[] = [];
  const seen = new Set<string>();
  for (const entry of settings.packages) {
    const source = packageSourceOf(entry)?.trim();
    const identity = externalSubagentPackageIdentity(source);
    if (
      !source ||
      !identity ||
      !EXTERNAL_SUBAGENT_PACKAGE_IDENTITIES.has(identity) ||
      seen.has(identity)
    )
      continue;
    seen.add(identity);
    matches.push({ scope, settingsPath, source, identity });
  }
  return matches;
}

export function findConfiguredExternalSubagentPackages(options: {
  agentDir: string;
  cwd: string;
  configDirName: string;
}): ExternalSubagentPackageMatch[] {
  const userSettingsPath = path.join(options.agentDir, "settings.json");
  // Project trust is only available later through an event context. Conservatively
  // defer for a configured project entry rather than risk duplicate registration.
  const projectSettingsPath = path.join(options.cwd, options.configDirName, "settings.json");
  return [
    ...settingsMatches(userSettingsPath, "user"),
    ...settingsMatches(projectSettingsPath, "project"),
  ];
}

export function externalSubagentCoexistenceWarning(
  matches: readonly ExternalSubagentPackageMatch[],
): string {
  const scopes = [...new Set(matches.map((match) => match.scope))].join(" and ");
  return `TLH bundled subagents did not register because an external pi-subagents package remains active in ${scopes} settings. Remove that external package entry and restart tlh to enable the bundled subagents runtime.`;
}
