import { existsSync, readFileSync } from "node:fs";

import type { JsonValue } from "@earendil-works/pi-ai";

import { parseGitSource } from "./tlh-install-package-source.mjs";

interface PlainObject {
  [key: string]: unknown;
}

interface RawDefaultExtensionProvenance {
  managedPackageIdentities?: unknown;
}

interface RawTlhSettings {
  disabledDefaultExtensions?: unknown;
  defaultExtensionProvenance?: unknown;
}

interface RawSettings extends PlainObject {
  packages?: unknown;
  tlh?: unknown;
}

/** IDs of bundled default extensions that installer code treats specially (see config/default-extensions.json). */
export const MCPORTER_EXTENSION_ID = "mcporter";
export const ANTHROPIC_AUTH_EXTENSION_ID = "anthropic-auth";

export interface DefaultExtensionEntry {
  id: string;
  aliases: string[];
  replaces: string[];
  migrateReplacements: boolean;
  critical: boolean;
  source: string;
  description: string;
}

interface DefaultExtensionProvenance {
  exists: boolean;
  managedPackageIdentities: Set<string>;
}

function isPlainObject(value: unknown): value is PlainObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return true;
  }
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value !== "object") return false;
  return Object.values(value).every(isJsonValue);
}

function readManifestJson(path: string, { allowMissing }: { allowMissing: boolean }): JsonValue {
  if (!existsSync(path)) {
    if (allowMissing) return [];
    throw new Error(`File does not exist: ${path}`);
  }
  const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isJsonValue(parsed)) return parsed;
    throw new Error("JSON value is not representable as a JSON document");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${path}: ${message}`, { cause: error });
  }
}

function readStringArrayField(entry: PlainObject, key: string, label: string): string[] {
  if (entry[key] === undefined) return [];
  if (!Array.isArray(entry[key])) {
    throw new Error(`Default extension ${label} field '${key}' must be an array`);
  }
  return entry[key]
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter((value) => value.length > 0);
}

function readBooleanField(entry: PlainObject, key: string, label: string): boolean {
  if (entry[key] === undefined) return false;
  if (typeof entry[key] !== "boolean") {
    throw new Error(`Default extension ${label} field '${key}' must be a boolean`);
  }
  return entry[key];
}

export function npmPackageReference(
  source: string,
): { identity: string; selector?: string } | undefined {
  const trimmed = source.trim();
  if (!trimmed.startsWith("npm:")) return undefined;
  // Pi trims the spec after the prefix. Split the name and selector on that same string.
  const spec = trimmed.slice("npm:".length).trim();
  const separator = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  if (separator === -1) return { identity: `npm:${spec}` };
  return { identity: `npm:${spec.slice(0, separator)}`, selector: spec.slice(separator + 1) };
}

function gitIdentity(source: string): string {
  // Normalize only identity. Preserve the original checkout URL and on-disk path.
  const parsed = parseGitSource(source.replace(/\.git(?=$|[@#])/i, ".git"));
  if (parsed) return `git:${parsed.host.toLowerCase()}/${parsed.path.toLowerCase()}`;

  let value = source.trim();
  if (value.startsWith("git:")) value = value.slice("git:".length).trim();
  value = value.replace(/^https?:\/\//i, "");
  value = value.replace(/^ssh:\/\//i, "");
  value = value.replace(/^git:\/\//i, "");
  value = value.replace(/^git@([^:]+):/, "$1/");
  value = value.replace(/#.*$/, "");
  value = value.replace(/\.git$/i, "");
  value = value.replace(/\.git(?=@)/i, "");

  const firstAt = value.indexOf("@");
  if (firstAt !== -1) value = value.slice(0, firstAt);

  return `git:${value.toLowerCase()}`;
}

// Retirement window and tier rules: see CONTRIBUTING.md#retiring-installer-migrations.
// These sources were previously managed by TLH's external subagent default.
// Keep this list separate from the active manifest: migration code must still
// recognize old npm/git spellings after the manifest entry is retired.
export const RETIRED_TLH_SUBAGENTS_DEFAULT_PACKAGE_SOURCES = Object.freeze([
  "npm:@diegopetrucci/pi-subagents",
  "npm:pi-subagents",
  "git:github.com/nicobailon/pi-subagents",
  "git:github.com/diegopetrucci/pi-subagents",
]);

// These sources were retired from TLH defaults. Profiles without provenance
// predate ownership tracking, so their presence is conservatively inferred as
// TLH-managed; profiles with provenance still require a recorded identity.
export const LEGACY_INFERRED_RETIRED_TLH_DEFAULT_PACKAGE_SOURCES = Object.freeze([
  "npm:@plannotator/pi-extension",
  "npm:@diegopetrucci/pi-librarian",
  "npm:@diegopetrucci/pi-triage-comments",
  "npm:@ff-labs/pi-fff",
  ...RETIRED_TLH_SUBAGENTS_DEFAULT_PACKAGE_SOURCES,
]);

// These defaults were retired with provenance tracking in place. Only an
// explicit recorded identity proves TLH ownership; profiles lacking provenance
// (or lacking these identities) must preserve the package.
export const PROVENANCE_GATED_RETIRED_TLH_DEFAULT_PACKAGE_SOURCES = Object.freeze([
  "npm:@earendil-works/pi-voice",
  "git:github.com/earendil-works/pi-transcribe",
  "npm:@earendil-works/pi-transcribe",
]);

export const RETIRED_TLH_DEFAULT_PACKAGE_SOURCES = Object.freeze([
  ...LEGACY_INFERRED_RETIRED_TLH_DEFAULT_PACKAGE_SOURCES,
  ...PROVENANCE_GATED_RETIRED_TLH_DEFAULT_PACKAGE_SOURCES,
]);

// Sources of retired default extensions that TLH now removes unconditionally
// from isolated settings because they should no longer stay installed after
// install/update reruns.
export const FORCE_REMOVED_RETIRED_DEFAULT_EXTENSION_SOURCES = Object.freeze([
  "npm:@diegopetrucci/pi-context-cap",
  "npm:@diegopetrucci/pi-permission-gate",
  "npm:@diegopetrucci/pi-confirm-destructive",
  "npm:@diegopetrucci/pi-oracle",
  "git:github.com/diegopetrucci/pi-rtk",
  "npm:pi-rtk",
  "npm:@sherif-fanous/pi-rtk",
  "git:github.com/sherif-fanous/pi-rtk",
  "npm:@diegopetrucci/pi-intercom",
  "npm:pi-intercom",
  "git:github.com/nicobailon/pi-intercom",
  "git:github.com/diegopetrucci/pi-intercom",
  // notify is now bundled first-party; the npm package must be removed to prevent
  // two notify extensions running in parallel and every notification firing twice.
  "npm:@diegopetrucci/pi-notify",
]);

const WHOLE_EXTENSION_DISABLING_FILTERS = new Set(["-index.ts", "!index.ts", "-*", "!*"]);

export function packageEntryDisablesExtensions(entry: unknown): boolean {
  if (!isPlainObject(entry) || !Array.isArray(entry.extensions)) return false;
  if (entry.extensions.length === 0) return true;

  return entry.extensions
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .some((value) => WHOLE_EXTENSION_DISABLING_FILTERS.has(value));
}

export function packageSourceOf(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (isPlainObject(entry) && typeof entry.source === "string") return entry.source;
  return undefined;
}

export function packageIdentity(entry: unknown): string | undefined {
  const source = packageSourceOf(entry);
  if (!source) return undefined;
  const trimmed = source.trim();
  if (trimmed.startsWith("npm:")) return npmPackageReference(trimmed)?.identity;
  if (
    trimmed.startsWith("git:") ||
    /^(https?|ssh|git):\/\//i.test(trimmed) ||
    trimmed.startsWith("git@")
  ) {
    return gitIdentity(trimmed);
  }
  return `local:${trimmed}`;
}

export function readDefaultExtensions(
  path: string,
  { allowMissing = false }: { allowMissing?: boolean } = {},
): DefaultExtensionEntry[] {
  const raw = readManifestJson(path, { allowMissing });
  if (!Array.isArray(raw)) {
    throw new Error(`Default extension manifest must be an array: ${path}`);
  }

  const seenIds = new Set<string>();
  const seenSources = new Set<string>();
  return raw.map((entry, index) => {
    if (!isPlainObject(entry)) {
      throw new Error(`Default extension entry ${index + 1} must be an object`);
    }
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const source = typeof entry.source === "string" ? entry.source.trim() : "";
    const description = typeof entry.description === "string" ? entry.description.trim() : "";
    const aliases = readStringArrayField(entry, "aliases", id || String(index + 1));
    const replaces = readStringArrayField(entry, "replaces", id || String(index + 1));
    const migrateReplacements = readBooleanField(
      entry,
      "migrateReplacements",
      id || String(index + 1),
    );
    const critical = readBooleanField(entry, "critical", id || String(index + 1));
    if (!id) throw new Error(`Default extension entry ${index + 1} is missing id`);
    if (!source) throw new Error(`Default extension ${id} is missing source`);
    for (const candidateId of [id, ...aliases]) {
      if (seenIds.has(candidateId))
        throw new Error(`Duplicate default extension id or alias: ${candidateId}`);
      seenIds.add(candidateId);
    }
    const identity = packageIdentity(source);
    if (!identity) throw new Error(`Default extension ${id} has invalid source identity`);
    if (seenSources.has(identity)) throw new Error(`Duplicate default extension source: ${source}`);
    seenSources.add(identity);
    return { id, aliases, replaces, migrateReplacements, critical, source, description };
  });
}

function rawDisabledDefaultExtensionIds(settings: unknown): Set<string> {
  if (!isPlainObject(settings)) return new Set();
  const tlh = isPlainObject(settings.tlh) ? (settings.tlh as RawTlhSettings) : undefined;
  const values = tlh?.disabledDefaultExtensions;
  if (!Array.isArray(values)) return new Set();
  return new Set(
    values
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map((value) => value.trim()),
  );
}

function rawDefaultExtensionProvenance(settings: unknown): {
  exists: boolean;
  value: RawDefaultExtensionProvenance | undefined;
} {
  if (!isPlainObject(settings) || !isPlainObject(settings.tlh)) {
    return { exists: false, value: undefined };
  }
  const exists = Object.hasOwn(settings.tlh, "defaultExtensionProvenance");
  const value =
    exists && isPlainObject(settings.tlh.defaultExtensionProvenance)
      ? (settings.tlh.defaultExtensionProvenance as RawDefaultExtensionProvenance)
      : undefined;
  return { exists, value };
}

function normalizeManagedPackageIdentity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("local:")) return trimmed;
  return packageIdentity(trimmed);
}

export function criticalDefaultExtensionOptOutIds(
  defaultExtensions: readonly DefaultExtensionEntry[],
): Set<string> {
  const ids = new Set<string>();
  for (const extension of defaultExtensions) {
    if (extension.critical !== true) continue;
    ids.add(extension.id);
    for (const alias of extension.aliases) ids.add(alias);
  }
  return ids;
}

export function disabledDefaultExtensionIds(
  settings: unknown,
  defaultExtensions: readonly DefaultExtensionEntry[] = [],
): Set<string> {
  const ids = rawDisabledDefaultExtensionIds(settings);
  for (const id of criticalDefaultExtensionOptOutIds(defaultExtensions)) {
    ids.delete(id);
  }
  for (const extension of defaultExtensions) {
    if (extension.critical === true) continue;
    if ([extension.id, ...extension.aliases].some((id) => ids.has(id))) {
      ids.add(extension.id);
      for (const alias of extension.aliases) ids.delete(alias);
    }
  }
  return ids;
}

export function defaultExtensionPackageIdentities(extension: DefaultExtensionEntry): string[] {
  return [extension.source, ...extension.replaces]
    .map(packageIdentity)
    .filter((value): value is string => Boolean(value));
}

export function defaultExtensionPackageFilterDisables(
  settings: unknown,
  extension: DefaultExtensionEntry,
): boolean {
  if (
    extension.critical === true ||
    !isPlainObject(settings) ||
    !Array.isArray(settings.packages)
  ) {
    return false;
  }

  const canonicalIdentity = packageIdentity(extension.source);
  if (!canonicalIdentity) return false;

  const canonicalEntries = settings.packages.filter(
    (entry) => packageIdentity(entry) === canonicalIdentity,
  );
  if (canonicalEntries.some(packageEntryDisablesExtensions)) return true;
  if (canonicalEntries.length > 0) return false;

  const replacementIdentities = replacementPackageIdentities(extension, canonicalIdentity);
  return settings.packages.some((entry) => {
    const identity = packageIdentity(entry);
    return (
      identity !== undefined &&
      replacementIdentities.has(identity) &&
      packageEntryDisablesExtensions(entry)
    );
  });
}

export function readDefaultExtensionProvenance(settings: unknown): DefaultExtensionProvenance {
  const { exists, value } = rawDefaultExtensionProvenance(settings);
  const managedPackageIdentities = new Set(
    Array.isArray(value?.managedPackageIdentities)
      ? value.managedPackageIdentities
          .map(normalizeManagedPackageIdentity)
          .filter((identity): identity is string => Boolean(identity))
      : [],
  );
  return { exists, managedPackageIdentities };
}

export function setDefaultExtensionProvenance(
  settings: unknown,
  managedPackageIdentities: Iterable<string>,
): boolean {
  if (!isPlainObject(settings)) return false;

  let tlh = settings.tlh;
  if (tlh === undefined) {
    tlh = {};
    settings.tlh = tlh;
  }
  if (!isPlainObject(tlh)) return false;

  const values = [
    ...new Set(
      [...managedPackageIdentities]
        .map(normalizeManagedPackageIdentity)
        .filter((identity): identity is string => Boolean(identity)),
    ),
  ].sort((left, right) => left.localeCompare(right));
  tlh.defaultExtensionProvenance = { managedPackageIdentities: values };
  return true;
}

export function withLegacyRetiredDefaultPackageIdentities(
  settings: unknown,
  managedPackageIdentities = new Set<string>(),
  retiredPackageSources: readonly string[] = LEGACY_INFERRED_RETIRED_TLH_DEFAULT_PACKAGE_SOURCES,
): Set<string> {
  const nextManagedPackageIdentities = new Set(managedPackageIdentities);
  const { exists } = rawDefaultExtensionProvenance(settings);
  if (exists || !isPlainObject(settings) || !Array.isArray((settings as RawSettings).packages)) {
    return nextManagedPackageIdentities;
  }

  const packages = (settings as RawSettings).packages as unknown[];
  for (const source of retiredPackageSources) {
    const identity = packageIdentity(source);
    if (!identity) continue;
    if (packages.some((entry) => packageIdentity(entry) === identity)) {
      nextManagedPackageIdentities.add(identity);
    }
  }

  return nextManagedPackageIdentities;
}

export function managedDefaultExtensionPackageIdentities(
  settings: unknown,
  defaultExtensions: readonly DefaultExtensionEntry[],
  disabledIds = new Set<string>(),
): Set<string> {
  const managedIdentities = new Set<string>();
  if (!isPlainObject(settings) || !Array.isArray((settings as RawSettings).packages))
    return managedIdentities;

  const packages = (settings as RawSettings).packages as unknown[];
  for (const extension of defaultExtensions) {
    if (disabledIds.has(extension.id)) continue;
    const identity = packageIdentity(extension.source);
    if (!identity) continue;
    if (packages.some((entry) => packageSourceOf(entry)?.trim() === extension.source)) {
      managedIdentities.add(identity);
    }
  }

  return managedIdentities;
}

export function replacementPackageIdentities(
  extension: DefaultExtensionEntry,
  canonicalIdentity = packageIdentity(extension.source),
): Set<string> {
  return new Set(
    extension.replaces
      .map(packageIdentity)
      .filter((identity): identity is string =>
        Boolean(identity && identity !== canonicalIdentity),
      ),
  );
}

/** A user package filter can opt out without creating a persistent disabled marker. */
export function defaultExtensionDisabled(
  settings: unknown,
  extension: DefaultExtensionEntry,
  disabledIds: ReadonlySet<string>,
): boolean {
  return (
    disabledIds.has(extension.id) || defaultExtensionPackageFilterDisables(settings, extension)
  );
}

export const BUILTIN_MCP_EXCLUSION = "-builtin:mcp";

export function isBuiltinMcpExclusionManaged(settings: unknown): boolean {
  return (
    isPlainObject(settings) &&
    isPlainObject(settings.tlh) &&
    settings.tlh.builtinMcpExclusionManaged === true
  );
}

export function markBuiltinMcpExclusionManaged(settings: PlainObject): boolean {
  const tlh = settings.tlh;
  if (tlh === undefined) {
    settings.tlh = { builtinMcpExclusionManaged: true };
    return true;
  }
  if (!isPlainObject(tlh)) return false;
  if (tlh.builtinMcpExclusionManaged === true) return false;
  tlh.builtinMcpExclusionManaged = true;
  return true;
}

export function clearBuiltinMcpExclusionManaged(settings: PlainObject): boolean {
  if (!isPlainObject(settings.tlh)) return false;
  if (!Object.hasOwn(settings.tlh, "builtinMcpExclusionManaged")) return false;
  delete settings.tlh.builtinMcpExclusionManaged;
  return true;
}

/** Remove an owned warning value without dropping sibling warning preferences. */
export function removeAnthropicWarning(settings: PlainObject): boolean {
  const warnings = settings.warnings;
  if (!isPlainObject(warnings) || warnings.anthropicExtraUsage === undefined) return false;
  delete warnings.anthropicExtraUsage;
  if (Object.keys(warnings).length === 0) delete settings.warnings;
  return true;
}
