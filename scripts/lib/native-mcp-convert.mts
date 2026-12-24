// Pure converter: what the pi-mcp-adapter loaded from a profile's config layers
// -> Pi 1.11 native `mcp.json` entries plus a count-only report. The global
// wrapper reads files but nothing here writes. Reference semantics: adapter
// 5.5.0/5.6.0 config.ts (getConfigSources, mergeServerMaps), 2.36.0 (pre-v5
// layout), Pi 1.11 resolve-config-value.js and pi-mcp validateMcpServerConfig.
//
// Output text: the target file is rebuilt member by member. Native entries no
// other layer touched keep their original source text byte-for-byte (located
// with a small span scanner); only rewritten entries are re-serialized.
//
// Project seam (tlh-1i36): call `convertAdapterLayers` with project layers
// (`scope: "project"`); it shares the mapping/merge code and rejects `auth.provider`.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

export type AdapterFormat = "v5" | "pre-v5" | "unknown";
export type ConvertScope = "global" | "project";

export interface ConfigLayer {
  id: string;
  /** `native`: Pi mcp.json shape. `adapter`: pi-mcp-adapter shape. */
  format: "native" | "adapter";
  /** Parsed top-level object of the file. */
  value: unknown;
}

export interface NativeMcpConversionReport {
  serversConverted: number;
  serversKeptVerbatim: number;
  serversDisabledForSafety: number;
  disabledForSafetyByReason: Record<string, number>;
  serversOmitted: number;
  omittedByReason: Record<string, number>;
  /** Field name -> number of servers that dropped it. */
  droppedFields: Record<string, number>;
  adapterOnlyTopLevelKeys: string[];
  importKinds: string[];
  serversNeedingOAuthSignIn: number;
  unreadableLayers: number;
  settingsApproveToolsApplied: boolean;
}

export interface ConvertLayersInput {
  /** Ascending precedence (later layers override earlier ones). */
  layers: ConfigLayer[];
  /** The native file being rewritten and the id of the layer read from it. */
  target?: { layerId: string; text: string };
  scope: ConvertScope;
  unreadableLayers?: number;
  /**
   * Project scope only: `mcpServers` of the user-level native `<agent-dir>/mcp.json` (empty when
   * missing). A project entry without a transport that names one of these becomes a
   * transport-less Pi override; without it such entries stay omitted.
   */
  userServers?: Rec;
  /** Project scope only: server names defined in root `.mcp.json` (not counted as unknown). */
  rootServerNames?: string[];
}

/** Count-only outcome of the transport-less project overrides (never names or values). */
export interface ProjectOverrideStats {
  /** Overrides written. */
  written: number;
  /** Of those, written with `enabled: false` for a reason below. */
  disabled: number;
  disabledByReason: Record<string, number>;
  /** Override field name (unknown names as "other") -> servers whose change Pi cannot express. */
  manualFields: Record<string, number>;
  /** Servers named by override entries that neither the user-level `mcp.json` nor root `.mcp.json` define. */
  unknownServers: number;
  /** Servers whose `directTools` was not carried (an exposure preference, not a restriction). */
  directToolsNotCarried: number;
}

export type ConvertLayersResult =
  | {
      skip?: undefined;
      text: string;
      changed: boolean;
      report: NativeMcpConversionReport;
      overrides?: ProjectOverrideStats;
    }
  /** The target text could not be parsed; the reason is fixed (parser messages may hold secrets). */
  | { skip: "unreadable-native-config" };

export type SkipReason =
  | "unknown-adapter-format"
  | "exclusive-config-mode"
  | "aliased-config-files"
  | "unreadable-native-config";

export type ConvertGlobalResult =
  | { kind: "skip"; reason: SkipReason }
  | {
      kind: "converted";
      targetPath: string;
      text: string;
      changed: boolean;
      report: NativeMcpConversionReport;
    };

export interface ConvertGlobalInput {
  agentDir: string;
  homeDir: string;
  adapterFormat: AdapterFormat;
  /** Required so exclusive config mode cannot be missed; callers pass `process.env`. */
  env: Record<string, string | undefined>;
}

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const NAME_RE = /^[A-Za-z0-9_-]+$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EXPOSURES = ["codemode", "deferred", "direct", "hidden"];
// Pi resolves `MCP_EXPOSURE_ALIASES` (core/mcp-servers.js) before validating, so the alias is valid.
const EXPOSURE_ALIASES: Record<string, string> = { "codemode-deferred": "codemode" };
const isExposure = (x: unknown): x is string =>
  typeof x === "string" && (EXPOSURES.includes(x) || Object.hasOwn(EXPOSURE_ALIASES, x));
const resolveExposure = (x: string): string =>
  Object.hasOwn(EXPOSURE_ALIASES, x) ? EXPOSURE_ALIASES[x]! : x;
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
export const ADAPTER_ONLY_KEYS = ["settings", "imports", "claudePlugins", "mcp-servers"];
export const IMPORT_KINDS = [
  "agents",
  "cursor",
  "claude-code",
  "claude-desktop",
  "codex",
  "opencode",
  "windsurf",
  "vscode",
];
const NATIVE_ONLY_KEYS = ["enabled", "exposure", "toolExposure", "timeout", "protocol"];
const NATIVE_KEYS = [
  ...NATIVE_ONLY_KEYS,
  "type",
  "command",
  "args",
  "env",
  "cwd",
  "url",
  "headers",
  "oauth",
  "auth",
  "description",
];
const REPORTED_DROP_FIELDS = [
  "lifecycle",
  "idleTimeout",
  "toolPrefix",
  "searchKeywords",
  "exposeResources",
  "tasks",
  "trace",
  "debug",
  "requestHeadersCommand",
  "caFile",
  "bearerTokenStore",
  "httpTransport",
  "inheritEnv",
];
const KNOWN_ADAPTER_KEYS = new Set([
  ...NATIVE_KEYS.filter((key) => !NATIVE_ONLY_KEYS.includes(key)),
  ...REPORTED_DROP_FIELDS,
  "socket",
  "bearerToken",
  "bearerTokenEnv",
  "directTools",
  "disabled",
  "includeTools",
  "excludeTools",
  "approveTools",
  "requestTimeoutMs",
  "protocolVersion",
  "pluginDataDir",
  "literalEnv",
]);
// Interpolation forms the adapter expands (5.6.0 adds `${NAME:-default}`).
const ADAPTER_INTERP = /\$\{\w+(?::-[^}]*)?\}|\$env:\w+|\{env:\w+\}/;

// ---------------------------------------------------------------- JSON helpers

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Remove comments and trailing commas outside strings (adapter used strip-json-comments). */
function stripJsonc(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      out += " ";
    } else out += c;
  }
  return stripTrailingCommas(out);
}

/** Drop commas followed (after whitespace) by `}`/`]`, skipping string contents. Comments are already gone. */
function stripTrailingCommas(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] !== "}" && text[j] !== "]") out += c;
    } else out += c;
  }
  return out;
}

export function parseLoose(text: string): Rec | undefined {
  const value: unknown = JSON.parse(stripJsonc(stripBom(text)));
  return isRec(value) ? value : undefined;
}

interface Member {
  key: string;
  start: number;
  end: number;
}

function skipWs(t: string, i: number): number {
  while (i < t.length && /\s/.test(t[i]!)) i++;
  return i;
}
function skipString(t: string, i: number): number {
  i++;
  while (t[i] !== '"') i += t[i] === "\\" ? 2 : 1;
  return i + 1;
}
function skipValue(t: string, start: number): number {
  let i = start;
  const c = t[i];
  if (c === '"') return skipString(t, i);
  if (c === "{" || c === "[") {
    let depth = 0;
    for (; i < t.length; i++) {
      const ch = t[i]!;
      if (ch === '"') i = skipString(t, i) - 1;
      else if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
  }
  while (i < t.length && !/[\s,}\]]/.test(t[i]!)) i++;
  return i;
}
/** Member spans of a strict-JSON object starting at `t[start] === "{"`. */
function scanMembers(t: string, start: number): Member[] {
  const out: Member[] = [];
  let i = skipWs(t, start + 1);
  while (t[i] !== "}") {
    const keyEnd = skipString(t, i);
    const key = JSON.parse(t.slice(i, keyEnd)) as string;
    i = skipWs(t, skipWs(t, keyEnd) + 1);
    const end = skipValue(t, i);
    out.push({ key, start: i, end });
    i = skipWs(t, end);
    if (t[i] === ",") i = skipWs(t, i + 1);
  }
  return out;
}

// -------------------------------------------------------- Pi native validation

function isLoopbackHttp(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const u = new URL(value);
  return (
    u.protocol === "http:" && LOOPBACK.includes(u.hostname) && u.search === "" && u.hash === ""
  );
}

function providerUrlOk(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const u = new URL(url);
  return u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.includes(u.hostname));
}

function validateOAuth(o: unknown): string | undefined {
  if (o === undefined) return undefined;
  if (!isRec(o)) return "invalid-entry";
  for (const key of ["clientId", "clientSecret", "scope"]) {
    if (o[key] !== undefined && typeof o[key] !== "string") return "invalid-entry";
  }
  const port = o.callbackPort;
  if (
    port !== undefined &&
    (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)
  ) {
    return "invalid-entry";
  }
  if (o.callbackUrl !== undefined) {
    if (typeof o.callbackUrl !== "string" || !isLoopbackHttp(o.callbackUrl)) return "invalid-entry";
    const p = new URL(o.callbackUrl).port;
    if (p && port !== undefined && Number(p) !== port) return "invalid-entry";
  }
  if (o.clientName !== undefined && (typeof o.clientName !== "string" || !o.clientName.trim())) {
    return "invalid-entry";
  }
  const reg = o.clientRegistration;
  if (reg !== undefined && reg !== "auto" && reg !== "dcr" && reg !== "cimd")
    return "invalid-entry";
  if (o.authServerMetadataUrl !== undefined) {
    const m = o.authServerMetadataUrl;
    if (typeof m !== "string" || !providerUrlOk(m)) return "invalid-entry";
  }
  return undefined;
}

const isStringRecord = (x: unknown) =>
  isRec(x) && Object.values(x).every((y) => typeof y === "string");

/** Port of pi-mcp validateMcpServerConfig plus Pi's exposure/auth checks. */
function validateNative(name: string, v: unknown, scope: ConvertScope): string | undefined {
  if (!NAME_RE.test(name)) return "invalid-name";
  if (!isRec(v)) return "invalid-entry";
  if (v.enabled !== undefined && typeof v.enabled !== "boolean") return "invalid-entry";
  if (v.protocol !== undefined && v.protocol !== "auto" && v.protocol !== "2026-07-28") {
    return "invalid-entry";
  }
  if (v.description !== undefined && typeof v.description !== "string") return "invalid-entry";
  if (v.timeout !== undefined && (typeof v.timeout !== "number" || !(v.timeout > 0))) {
    return "invalid-entry";
  }
  if (v.exposure !== undefined && !isExposure(v.exposure)) return "invalid-entry";
  if (v.toolExposure !== undefined) {
    if (!isRec(v.toolExposure)) return "invalid-entry";
    if (!Object.values(v.toolExposure).every(isExposure)) {
      return "invalid-entry";
    }
  }
  if (v.type === "sse") return "sse-transport";
  if (
    typeof v.url === "string" &&
    (v.type === undefined || v.type === "http" || v.type === "streamable-http")
  ) {
    if (!URL.canParse(v.url) || !/^https?:$/.test(new URL(v.url).protocol)) return "invalid-entry";
    if (v.headers !== undefined && !isStringRecord(v.headers)) return "invalid-entry";
    const oauthError = validateOAuth(v.oauth);
    if (oauthError) return oauthError;
    if (v.auth !== undefined) {
      if (scope === "project") return "provider-auth-in-project";
      if (!isRec(v.auth) || typeof v.auth.provider !== "string" || !v.auth.provider)
        return "invalid-entry";
      if (!providerUrlOk(v.url)) return "invalid-entry";
    }
    return undefined;
  }
  if (typeof v.command === "string" && (v.type === undefined || v.type === "stdio")) {
    if (
      v.args !== undefined &&
      !(Array.isArray(v.args) && v.args.every((a) => typeof a === "string"))
    ) {
      return "invalid-entry";
    }
    if (v.env !== undefined && !isStringRecord(v.env)) return "invalid-entry";
    if (v.cwd !== undefined && typeof v.cwd !== "string") return "invalid-entry";
    return undefined;
  }
  return "no-transport";
}

// ------------------------------------------------------------- layer reading

interface Model {
  entry: Rec;
  /** Fields whose current value came from a native file (already Pi syntax). */
  native: Set<string>;
  raw: Map<string, unknown>;
  /** Layers (ids) that contributed to this server. */
  layers: Set<string>;
}

interface LayerEntry {
  name: string;
  def: Rec;
  nativeFormat: boolean;
  raw?: Rec;
}

function looksNative(value: unknown): boolean {
  if (!isRec(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.some((k) => NATIVE_ONLY_KEYS.includes(k)) && keys.every((k) => NATIVE_KEYS.includes(k))
  );
}

/** Port of translatePiMcpServer: native entry -> adapter-model entry. */
function nativeToAdapter(v: Rec): Rec {
  const e: Rec = {};
  for (const key of [
    "command",
    "args",
    "env",
    "cwd",
    "url",
    "headers",
    "description",
    "auth",
    "oauth",
  ]) {
    if (v[key] !== undefined) e[key] = v[key];
  }
  const exposure =
    v.exposure === undefined || v.exposure === "codemode-deferred" ? "codemode" : v.exposure;
  if (v.enabled === false || exposure === "hidden") e.disabled = true;
  if (exposure === "direct") e.directTools = true;
  if (exposure === "deferred") e.directTools = "search";
  if (typeof v.timeout === "number") e.requestTimeoutMs = Math.round(v.timeout * 1000);
  if (v.protocol !== undefined) e.protocolVersion = v.protocol;
  const direct: string[] = [];
  const exclude: string[] = [];
  if (isRec(v.toolExposure)) {
    for (const [tool, raw] of Object.entries(v.toolExposure)) {
      const t = raw === "codemode-deferred" ? "codemode" : raw;
      if (t === exposure) continue;
      if (t === "hidden") exclude.push(tool);
      else if (t === "direct" && !tool.includes("*") && exposure === "codemode") direct.push(tool);
    }
  }
  if (direct.length > 0) e.directTools = direct;
  if (exclude.length > 0) e.excludeTools = exclude;
  return e;
}

/** True when adapter->Pi conversion leaves every resolver-interpreted value unchanged. */
function secretsUnchanged(v: Rec): boolean {
  const same = (x: unknown) => typeof x !== "string" || convertSecret(x) === x;
  for (const key of ["env", "headers"]) {
    const rec = v[key];
    if (isRec(rec) && !Object.values(rec).every(same)) return false;
  }
  return !isRec(v.oauth) || same(v.oauth.clientSecret);
}

const OVERRIDE_KEYS = ["enabled", "exposure", "toolExposure"];

/** A valid project-native entry that only overrides `enabled`/`exposure`/`toolExposure`. */
function isNativeOverride(v: unknown): v is Rec {
  if (!isRec(v) || !Object.keys(v).every((k) => OVERRIDE_KEYS.includes(k))) return false;
  return validateNative("x", { command: "x", ...v }, "project") === undefined;
}

function readLayerEntries(
  layer: ConfigLayer,
  detectNative: boolean,
  scope: ConvertScope,
): LayerEntry[] {
  if (!isRec(layer.value)) return [];
  const servers =
    layer.format === "native"
      ? layer.value.mcpServers
      : (layer.value.mcpServers ?? layer.value["mcp-servers"]);
  if (!isRec(servers)) return [];
  const out: LayerEntry[] = [];
  for (const [name, value] of Object.entries(servers)) {
    if (layer.format === "native" || (detectNative && looksNative(value))) {
      if (validateNative(name, value, scope) !== undefined || !isRec(value)) continue;
      // A native-looking entry in an adapter-format file is only trusted as native
      // when no secret-bearing value changes under adapter->Pi conversion.
      const trusted = layer.format === "native" || secretsUnchanged(value);
      out.push({
        name,
        def: nativeToAdapter(value),
        nativeFormat: trusted,
        raw: value,
      });
      continue;
    }
    if (!isRec(value)) continue;
    let def = value;
    if (typeof def.auth === "object") {
      const auth = def.auth;
      const ok =
        isRec(auth) &&
        typeof auth.provider === "string" &&
        auth.provider !== "" &&
        typeof def.url === "string" &&
        (ADAPTER_INTERP.test(def.url) || providerUrlOk(def.url));
      if (!ok) continue;
    }
    if (def.description !== undefined && typeof def.description !== "string") {
      def = Object.fromEntries(Object.entries(def).filter(([k]) => k !== "description"));
    }
    out.push({ name, def, nativeFormat: false });
  }
  return out;
}

// ----------------------------------------------------------------- merging

const URL_BOUND = [
  "headers",
  "bearerToken",
  "bearerTokenEnv",
  "bearerTokenStore",
  "requestHeadersCommand",
  "caFile",
];
const CRED = [
  "headers",
  "requestHeadersCommand",
  "caFile",
  "auth",
  "bearerToken",
  "bearerTokenEnv",
  "bearerTokenStore",
  "oauth",
  "httpTransport",
];
const TO_COMMAND_DELETE = ["url", ...CRED, "socket"];
const STDIO = ["command", "args", "env", "cwd", "pluginDataDir", "literalEnv", "inheritEnv"];
const TO_URL_DELETE = [...STDIO, "socket"];
const TO_SOCKET_DELETE = [...STDIO, "url", ...CRED];

/** Port of mergeServerMaps for one server (shallow per-field, URL-bound credential stripping). */
function mergeEntry(existing: Model | undefined, le: LayerEntry, layerId: string): Model {
  const entry: Rec = existing ? { ...existing.entry } : {};
  const native = new Set(existing?.native);
  const raw = new Map(existing?.raw);
  const layers = new Set(existing?.layers);
  layers.add(layerId);
  const drop = (fields: string[]) => {
    for (const f of fields) {
      delete entry[f];
      native.delete(f);
      raw.delete(f);
    }
  };
  const def = le.def;
  if (existing) {
    if (typeof def.command === "string") drop(TO_COMMAND_DELETE);
    else if (typeof def.url === "string") drop(TO_URL_DELETE);
    else if (typeof def.socket === "string") drop(TO_SOCKET_DELETE);
    if (typeof def.url === "string" && def.url !== existing.entry.url) {
      drop(URL_BOUND);
      if (typeof entry.auth === "object") drop(["auth"]);
      if (entry.oauth !== false) drop(["oauth"]);
    }
  }
  for (const [key, value] of Object.entries(def)) {
    entry[key] = value;
    native.delete(key);
    raw.delete(key);
    if (le.nativeFormat && le.raw && le.raw[key] !== undefined) {
      native.add(key);
      raw.set(key, le.raw[key]);
    }
  }
  return { entry, native, raw, layers };
}

// -------------------------------------------------------------- conversion

/** Adapter template -> Pi resolver template, or null when not exactly expressible. */
function convertTemplate(value: string): string | null {
  let out = "";
  let last = 0;
  const re = /\$\{(\w+)(?::-[^}]*)?\}|\$env:(\w+)|\{env:(\w+)\}/g;
  for (const m of value.matchAll(re)) {
    if (m[0].includes(":-")) return null;
    const name = m[1] ?? m[2] ?? m[3]!;
    if (!ENV_NAME_RE.test(name)) return null;
    out += `${value.slice(last, m.index).replaceAll("$", "$$$$")}\${${name}}`;
    last = m.index + m[0].length;
  }
  return out + value.slice(last).replaceAll("$", "$$$$");
}

/** Adapter secret expression (`!!x` literal-bang, `!cmd`, template) -> Pi value, or null. */
function convertSecret(value: string): string | null {
  if (value.startsWith("!!")) {
    const t = convertTemplate(value.slice(2));
    return t === null ? null : `$!${t}`;
  }
  if (value.startsWith("!")) return value;
  return convertTemplate(value);
}

function convertStringRecord(value: unknown): Record<string, string> | undefined | null {
  if (!isStringRecord(value)) return undefined;
  const entries: [string, string][] = [];
  for (const [k, v] of Object.entries(value as Rec)) {
    const c = convertSecret(v as string);
    if (c === null) return null;
    entries.push([k, c]);
  }
  return Object.fromEntries(entries);
}

/** `literalEnv: true`: the adapter passes values raw, so escape everything for Pi's resolver. */
function literalRecord(value: unknown): Record<string, string> | undefined {
  if (!isStringRecord(value)) return undefined;
  return Object.fromEntries(
    Object.entries(value as Record<string, string>).map(([k, v]) => {
      const escaped = v.replaceAll("$", "$$$$");
      return [k, escaped.startsWith("!") ? `$${escaped}` : escaped];
    }),
  );
}

function sanitizePrefix(name: string, keepDashes: boolean): string {
  const ok = keepDashes ? /^[A-Za-z0-9_-]$/ : /^[A-Za-z0-9]$/;
  return Array.from(name, (c) => (ok.test(c) ? c : `_${c.codePointAt(0)!.toString(16)}_`)).join("");
}

function serverPrefixes(name: string): string[] {
  const out = new Set<string>();
  for (const keep of [true, false]) {
    out.add(sanitizePrefix(name, keep));
    out.add(sanitizePrefix(name.replace(/-?mcp$/i, ""), keep) || "mcp");
    out.add(`mcp__${sanitizePrefix(name, keep)}`);
  }
  out.delete("");
  return [...out];
}

const norm = (s: string) => s.replace(/[-.]/g, "_");

type Expansion = { forms: string[] } | { approx: string[] } | null;

/**
 * Adapter tool selector -> Pi toolExposure keys matching the same tools, or null.
 * The adapter also matches prefixed names and `-`/`.`->`_` aliases; both are expanded.
 * Past the alias-expansion cap the result is `approx`: patterns that match a superset
 * (each `_`, `-`, `.` separator becomes `*`), only safe for hiding.
 */
function expandSelector(entry: string, serverName: string): Expansion {
  if (entry.includes("?")) return null;
  if (entry === "*") return { forms: ["*"] };
  const glob = entry.includes("*");
  const head = glob ? entry.slice(0, entry.indexOf("*")) : entry;
  if (glob && head === "") return null;
  const forms = new Set([entry]);
  for (const prefix of serverPrefixes(serverName)) {
    const np = `${norm(prefix)}_`;
    if (norm(head).startsWith(np)) {
      const rest = entry.slice(np.length);
      if (rest) forms.add(rest);
    } else if (glob && np.startsWith(norm(head))) return null;
  }
  const approx = () => ({
    approx: [...new Set([...forms].map((f) => f.replace(/[_.-]/g, "*").replace(/\*+/g, "*")))],
  });
  const result = new Set<string>();
  for (const form of forms) {
    const slots = [...form].filter((c) => c === "_").length;
    if (slots > 3) return approx();
    let variants = [""];
    for (const c of form) {
      variants =
        c === "_"
          ? variants.flatMap((v) => [`${v}_`, `${v}-`, `${v}.`])
          : variants.map((v) => v + c);
    }
    for (const v of variants) result.add(v);
  }
  return result.size > 64 ? approx() : { forms: [...result] };
}

function piPattern(pattern: string): RegExp {
  const parts = pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join(".*")}$`);
}

function buildToolExposure(
  name: string,
  serverExposure: string,
  direct: string[],
  include: unknown,
  exclude: unknown,
): {
  map: Rec | undefined;
  excludeInexpressible: boolean;
  excludeApproximated: boolean;
  droppedInclude: boolean;
} {
  const exacts: [string, string][] = [];
  const patterns: [string, string][] = [];
  const seen = new Set<string>();
  const add = (key: string, value: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    (key.includes("*") ? patterns : exacts).push([key, value]);
  };
  let excludeInexpressible = false;
  let excludeApproximated = false;
  let droppedInclude = false;
  const excludeForms: string[] = [];
  for (const sel of Array.isArray(exclude) ? exclude : []) {
    const r = typeof sel === "string" ? expandSelector(sel, name) : null;
    if (r === null) excludeInexpressible = true;
    else if ("approx" in r) {
      excludeApproximated = true;
      excludeForms.push(...r.approx);
    } else excludeForms.push(...r.forms);
  }
  const excludeRes = excludeForms.filter((f) => f.includes("*")).map(piPattern);
  const excluded = (tool: string) =>
    excludeForms.includes(tool) || excludeRes.some((re) => re.test(tool));
  for (const f of excludeForms) add(f, "hidden");
  const includeForms: string[] = [];
  const hasInclude = Array.isArray(include) && include.length > 0;
  if (hasInclude) {
    for (const sel of include as unknown[]) {
      const r = typeof sel === "string" ? expandSelector(sel, name) : null;
      if (r === null || "approx" in r) droppedInclude = true;
      else includeForms.push(...r.forms);
    }
  }
  const includeRes = includeForms.filter((f) => f.includes("*")).map(piPattern);
  const included = (tool: string) =>
    includeForms.includes(tool) || includeRes.some((re) => re.test(tool));
  for (const tool of direct) {
    if (excluded(tool) || (hasInclude && !included(tool))) continue;
    add(tool, "direct");
  }
  for (const f of includeForms) {
    if (!f.includes("*") && excluded(f)) continue;
    add(f, serverExposure);
  }
  if (hasInclude) add("*", "hidden");
  const all = [...exacts, ...patterns];
  return {
    map: all.length > 0 ? Object.fromEntries(all) : undefined,
    excludeInexpressible,
    excludeApproximated,
    droppedInclude,
  };
}

interface ConvertContext {
  scope: ConvertScope;
  settingsApprove: boolean;
}

type ConvertResult =
  | { omit: string }
  | {
      entry: Rec;
      dropped: string[];
      safety: string[];
      settingsApproveUsed: boolean;
    };

type OAuthResult = { oauth: Rec; dropped: string[] } | { omit: string };

function convertOAuth(o: Rec): OAuthResult {
  const out: Rec = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(o)) {
    if (["clientId", "scope", "clientName", "authServerMetadataUrl"].includes(key)) {
      if (typeof value !== "string") return { omit: "invalid-field" };
      if (ADAPTER_INTERP.test(value)) return { omit: "interpolated-field" };
      if (key === "clientName" && !value.trim()) dropped.push("oauth.clientName");
      else if (key === "authServerMetadataUrl" && !providerUrlOk(value))
        dropped.push("oauth.authServerMetadataUrl");
      else out[key] = value;
    } else if (key === "clientSecret") {
      if (typeof value !== "string") return { omit: "invalid-field" };
      const c = convertSecret(value);
      if (c === null) return { omit: "inexpressible-interpolation" };
      out.clientSecret = c;
    } else if (key === "redirectUri") {
      const r = typeof value === "string" ? value.replace(":{port}", "") : "";
      if (r && !ADAPTER_INTERP.test(r) && isLoopbackHttp(r)) out.callbackUrl = r;
      else dropped.push("oauth.redirectUri");
    } else if (key === "grantType") {
      if (value === "client_credentials") return { omit: "unsupported-oauth-grant" };
    } else if (
      [
        "clientMetadataUrl",
        "authorizationParams",
        "clientUri",
        "logoUri",
        "skipIssuerMetadataValidation",
      ].includes(key)
    ) {
      dropped.push(`oauth.${key}`);
    } else dropped.push("oauth.other");
  }
  return { oauth: out, dropped };
}

function hasAuthorization(headers: unknown): boolean {
  return isRec(headers) && Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
}

/** `Authorization` value for `auth: "bearer"`, `undefined` when none, `"omit"` when inexact. */
function bearerAuthorization(e: Rec): string | undefined | "omit" {
  if (typeof e.bearerToken === "string") {
    if (e.bearerToken.startsWith("!") && !e.bearerToken.startsWith("!!")) return "omit";
    const token = convertSecret(e.bearerToken);
    return token === null ? "omit" : `Bearer ${token}`;
  }
  if (e.bearerToken !== undefined) return "omit";
  if (typeof e.bearerTokenEnv === "string" && ENV_NAME_RE.test(e.bearerTokenEnv)) {
    return `Bearer \${${e.bearerTokenEnv}}`;
  }
  return e.bearerTokenEnv === undefined ? undefined : "omit";
}

/** timeout/protocol mapping plus the reported-drop bookkeeping. */
function applyScalars(e: Rec, out: Rec, dropped: string[]): void {
  const ms = e.requestTimeoutMs;
  if (typeof ms === "number" && ms > 0 && Number.isFinite(ms)) out.timeout = ms / 1000;
  else if (ms !== undefined) dropped.push("requestTimeoutMs");
  if (e.protocolVersion === "2026-07-28") out.protocol = "2026-07-28";
  else if (e.protocolVersion !== undefined && e.protocolVersion !== "auto") {
    dropped.push("protocolVersion");
  }
  for (const f of REPORTED_DROP_FIELDS) if (e[f] !== undefined) dropped.push(f);
  for (const f of Object.keys(e)) if (!KNOWN_ADAPTER_KEYS.has(f)) dropped.push("other");
}

function convertEntry(name: string, m: Model, ctx: ConvertContext): ConvertResult {
  const e = m.entry;
  const dropped: string[] = [];
  const safety: string[] = [];
  if (!NAME_RE.test(name)) return { omit: "invalid-name" };
  if (e.type === "sse" || e.httpTransport === "sse") return { omit: "sse-transport" };
  if (typeof e.socket === "string") return { omit: "socket-transport" };
  if (e.type !== undefined && !["stdio", "http", "streamable-http"].includes(e.type as string)) {
    return { omit: "unsupported-type" };
  }
  const hasCommand = typeof e.command === "string" && e.command !== "";
  const hasUrl = typeof e.url === "string" && e.url !== "";
  if (hasCommand && hasUrl) return { omit: "ambiguous-transport" };
  if (!hasCommand && !hasUrl) return { omit: "no-transport" };
  const adapterField = (f: string) => e[f] !== undefined && !m.native.has(f);
  const interpolated = (f: string): boolean => {
    if (!adapterField(f)) return false;
    const v = e[f];
    return typeof v === "string"
      ? ADAPTER_INTERP.test(v)
      : Array.isArray(v) && v.some((x) => typeof x === "string" && ADAPTER_INTERP.test(x));
  };
  if (["command", "args", "cwd", "url"].some(interpolated)) return { omit: "interpolated-field" };

  const out: Rec = {};
  if (e.description !== undefined) out.description = e.description;
  if (hasCommand) {
    out.command = e.command;
    if (e.args !== undefined) out.args = e.args;
    if (e.cwd !== undefined) out.cwd = e.cwd;
    if (e.env !== undefined) {
      const env = m.native.has("env")
        ? m.raw.get("env")
        : e.literalEnv === true
          ? literalRecord(e.env)
          : convertStringRecord(e.env);
      if (env === null) return { omit: "inexpressible-interpolation" };
      if (env === undefined) return { omit: "invalid-field" };
      out.env = env;
    }
  } else {
    out.url = e.url;
    if (e.type === "http" || e.type === "streamable-http") out.type = e.type;
    if (e.headers !== undefined) {
      const headers = m.native.has("headers")
        ? m.raw.get("headers")
        : convertStringRecord(e.headers);
      if (headers === null) return { omit: "inexpressible-interpolation" };
      if (headers === undefined) return { omit: "invalid-field" };
      out.headers = headers;
    }
    if (e.auth !== undefined && isRec(e.auth)) {
      if (ctx.scope === "project") return { omit: "provider-auth-in-project" };
      out.auth = e.auth;
    }
    if (isRec(e.oauth)) {
      if (m.native.has("oauth")) out.oauth = m.raw.get("oauth");
      else {
        const r = convertOAuth(e.oauth);
        if ("omit" in r) return r;
        dropped.push(...r.dropped);
        if (Object.keys(r.oauth).length > 0) out.oauth = r.oauth;
      }
    }
    if (e.auth === "bearer" && !m.native.has("auth")) {
      const bearer = bearerAuthorization(e);
      if (bearer === "omit" || (bearer !== undefined && hasAuthorization(out.headers))) {
        return { omit: "inexpressible-bearer" };
      }
      if (bearer !== undefined) {
        out.headers = {
          ...(out.headers as Rec | undefined),
          Authorization: bearer,
        };
      }
    } else if (e.bearerToken !== undefined || e.bearerTokenEnv !== undefined) {
      dropped.push("bearerToken");
    }
  }
  if (e.disabled === true) out.enabled = false;

  // Tool exposure.
  let exposure = "codemode";
  let direct: string[] = [];
  if (e.directTools === true) exposure = "direct";
  else if (e.directTools === "search") exposure = "deferred";
  else if (Array.isArray(e.directTools))
    direct = e.directTools.filter((x): x is string => typeof x === "string");
  if (exposure !== "codemode") out.exposure = exposure;
  const te = buildToolExposure(name, exposure, direct, e.includeTools, e.excludeTools);
  if (te.map) out.toolExposure = te.map;
  if (te.droppedInclude) dropped.push("includeTools");
  if (e.inheritEnv === false) safety.push("inheritEnv");
  if (te.excludeInexpressible) safety.push("excludeTools");
  if (te.excludeApproximated) dropped.push("excludeTools-approximated");

  // Approval gating: Pi has no equivalent, so any gate forces disabled.
  let settingsApproveUsed = false;
  if (e.approveTools !== undefined) {
    const off =
      e.approveTools === false || (Array.isArray(e.approveTools) && e.approveTools.length === 0);
    if (!off) safety.push("approveTools");
  } else if (ctx.settingsApprove) {
    settingsApproveUsed = true;
    safety.push("approveTools");
  }
  if (safety.length > 0) out.enabled = false;

  applyScalars(e, out, dropped);
  const invalid = validateNative(name, out, ctx.scope);
  if (invalid) return { omit: invalid };
  return { entry: out, dropped, safety, settingsApproveUsed };
}

// ------------------------------------------------------- project overrides

const OVERRIDE_HANDLED = [
  "disabled",
  "directTools",
  "includeTools",
  "excludeTools",
  "approveTools",
];

type OverrideResult =
  | { entry: Rec; reasons: string[]; manual: string[]; directTools: boolean }
  | { none: true; directTools: boolean };

/**
 * Pi's tool exposure lookup, mirrored from `getMcpToolExposure` in
 * `@earendil-works/pi-coding-agent/dist/core/mcp-servers.js`: the exact `toolExposure` key, else the
 * first `*` pattern (insertion order) that matches, else the server `exposure` (default codemode).
 */
function piLookup(cfg: Rec, tool: string): string {
  const map = isRec(cfg.toolExposure) ? cfg.toolExposure : {};
  // Own keys only (`toString` must not resolve to Object.prototype); invalid values hide.
  const fix = (v: unknown) => (isExposure(v) ? resolveExposure(v) : "hidden");
  if (Object.hasOwn(map, tool)) return fix(map[tool]);
  for (const [pattern, value] of Object.entries(map)) {
    if (pattern.includes("*") && piPattern(pattern).test(tool)) return fix(value);
  }
  return cfgExposure(cfg);
}

function cfgExposure(cfg: Rec): string {
  return cfg.exposure === undefined ? "codemode" : resolveExposure(String(cfg.exposure));
}

/**
 * `toolExposure` for a transport-less override that hides the project's excluded tools (`hidden`,
 * the expanded exclude names/patterns) and, with `include` (exact names), everything else. Computed
 * from `base`, Pi's effective entry (user-level entry + existing override).
 *
 * Pi 1.11 (extensions/mcp/config.js, readConfigFile) merges an override as
 * `{ ...base.config, ...override }`, so an override `toolExposure` REPLACES the user-level map and
 * must restate everything that should survive. Pi resolves exact keys first, then patterns in order.
 * Built with a Map and `Object.fromEntries` so a `__proto__` key stays an own property.
 */
function overrideToolExposure(base: Rec, hidden: string[], include: string[]): Rec {
  const patterns = hidden.filter((h) => h.includes("*"));
  const exacts = hidden.filter((h) => !h.includes("*"));
  const res = patterns.map(piPattern);
  const excluded = (tool: string) => exacts.includes(tool) || res.some((re) => re.test(tool));
  const out = new Map<string, unknown>();
  const baseEntries = isRec(base.toolExposure) ? Object.entries(base.toolExposure) : [];
  if (include.length === 0) {
    for (const h of patterns) out.set(h, "hidden");
    for (const [k, v] of baseEntries) if (k.includes("*") && !out.has(k)) out.set(k, v);
    for (const [k, v] of baseEntries) if (!k.includes("*")) out.set(k, excluded(k) ? "hidden" : v);
    for (const h of exacts) out.set(h, "hidden");
    return Object.fromEntries(out);
  }
  for (const name of include) if (!excluded(name)) out.set(name, piLookup(base, name));
  for (const h of patterns) if (h !== "*") out.set(h, "hidden");
  out.set("*", "hidden");
  return Object.fromEntries(out);
}

/**
 * Backstop: the override to write must pass Pi's checks (aliases resolved; only
 * `enabled`/`exposure`/`toolExposure`; valid values). Otherwise disable the server instead.
 */
export function checkedOverride(entry: Rec): { entry: Rec; invalid: boolean } {
  return isNativeOverride(entry)
    ? { entry, invalid: false }
    : { entry: { enabled: false }, invalid: true };
}

/**
 * Transport-less project override for a server defined in the user-level native `mcp.json`.
 * `e` is the project's adapter-model entry, `existing` the override `.pi/mcp.json` already holds.
 * The override never widens: it only disables or hides, `directTools` (an exposure preference) is
 * not carried, and anything Pi cannot express disables the server.
 */
function convertOverride(
  name: string,
  e: Rec,
  user: Rec,
  existing: Rec,
  ctx: ConvertContext,
): OverrideResult {
  const directTools = e.directTools !== undefined;
  const base: Rec = { ...user, ...existing };
  if (base.enabled === false) return { none: true, directTools };
  const out: Rec = { ...existing };
  const reasons: string[] = [];
  const manual = [
    ...new Set(
      Object.keys(e)
        .filter((k) => !OVERRIDE_HANDLED.includes(k))
        .map((k) => (KNOWN_ADAPTER_KEYS.has(k) ? k : "other")),
    ),
  ];
  if (manual.length > 0) reasons.push("override-fields");
  const hidden: string[] = [];
  for (const sel of Array.isArray(e.excludeTools) ? e.excludeTools : []) {
    const r = typeof sel === "string" ? expandSelector(sel, name) : null;
    if (r === null) reasons.push("excludeTools");
    else hidden.push(...("approx" in r ? r.approx : r.forms));
  }
  const include = Array.isArray(e.includeTools) ? e.includeTools : [];
  const exactInclude = include.filter((x): x is string => typeof x === "string" && !/[*?]/.test(x));
  if (exactInclude.length !== include.length) reasons.push("includeTools");
  if (hidden.length > 0 || exactInclude.length > 0) {
    out.toolExposure = overrideToolExposure(base, hidden, exactInclude);
  }
  if (e.approveTools !== undefined) {
    const off =
      e.approveTools === false || (Array.isArray(e.approveTools) && e.approveTools.length === 0);
    if (!off) reasons.push("approveTools");
  } else if (ctx.settingsApprove) reasons.push("approveTools");
  if (e.disabled === true || reasons.length > 0) out.enabled = false;
  if (isDeepStrictEqual(out, existing)) return { none: true, directTools };
  const checked = checkedOverride(out);
  if (checked.invalid) reasons.push("override-invalid");
  return { entry: checked.entry, reasons, manual, directTools };
}

/** Keep a project-native override the file already holds for a server that could not be converted. */
function keepNativeOverride(
  stats: ProjectOverrideStats | undefined,
  raw: Rec | undefined,
  keep: () => void,
): void {
  if (stats && raw) keep();
}

/** Handle a transport-less project entry; true when it was handled as an override. */
function applyOverride(
  name: string,
  entry: Rec,
  existingRaw: Rec | undefined,
  input: ConvertLayersInput,
  ctx: ConvertContext,
  stats: ProjectOverrideStats,
  planned: Map<string, { name: string; text?: string; entry?: Rec }>,
): boolean {
  if (!["command", "url", "socket", "type"].every((f) => entry[f] === undefined)) return false;
  if (!NAME_RE.test(name)) return false;
  const user = input.userServers![name];
  if (!isRec(user) || validateNative(name, user, "global") !== undefined) {
    if (!(input.rootServerNames ?? []).includes(name)) stats.unknownServers++;
    return false;
  }
  const existing = existingRaw ?? {};
  const r = convertOverride(name, entry, user, existing, ctx);
  if (r.directTools) stats.directToolsNotCarried++;
  if ("none" in r) {
    // Nothing to add: keep the override the file already holds.
    if (Object.keys(existing).length > 0) planned.set(name, { name, entry: existing });
    return true;
  }
  planned.set(name, { name, entry: r.entry });
  stats.written++;
  if (r.entry.enabled === false && r.reasons.length > 0) {
    stats.disabled++;
    for (const reason of new Set(r.reasons)) bump(stats.disabledByReason, reason);
  }
  for (const field of r.manual) bump(stats.manualFields, field);
  return true;
}

// ------------------------------------------------------------ orchestration

function emptyReport(): NativeMcpConversionReport {
  return {
    serversConverted: 0,
    serversKeptVerbatim: 0,
    serversDisabledForSafety: 0,
    disabledForSafetyByReason: {},
    serversOmitted: 0,
    omittedByReason: {},
    droppedFields: {},
    adapterOnlyTopLevelKeys: [],
    importKinds: [],
    serversNeedingOAuthSignIn: 0,
    unreadableLayers: 0,
    settingsApproveToolsApplied: false,
  };
}

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function detectIndent(text: string): string {
  return /^([ \t]+)\S/m.exec(text)?.[1] ?? "  ";
}

interface TopItem {
  key: string;
  text: string;
}

/** Record adapter-only top-level keys/import kinds; returns the merged adapter settings. */
function collectTopLevel(
  layer: ConfigLayer,
  adapterKeys: Set<string>,
  kinds: Set<string>,
  settings: Rec,
): Rec {
  if (!isRec(layer.value)) return settings;
  for (const key of ADAPTER_ONLY_KEYS) if (layer.value[key] !== undefined) adapterKeys.add(key);
  if (layer.format !== "adapter") return settings;
  const imports = layer.value.imports;
  if (Array.isArray(imports)) {
    for (const kind of imports) {
      kinds.add(typeof kind === "string" && IMPORT_KINDS.includes(kind) ? kind : "other");
    }
  }
  return isRec(layer.value.settings) ? { ...settings, ...layer.value.settings } : settings;
}

/**
 * Convert ordered config layers into native `mcp.json` text (shared by global and
 * project callers). Pure: no I/O.
 */
export function convertAdapterLayers(input: ConvertLayersInput): ConvertLayersResult {
  const report = emptyReport();
  report.unreadableLayers = input.unreadableLayers ?? 0;
  const targetId = input.target?.layerId;
  const models = new Map<string, Model>();
  const adapterKeys = new Set<string>();
  const kinds = new Set<string>();
  let settings: Rec = {};

  for (const layer of input.layers) {
    settings = collectTopLevel(layer, adapterKeys, kinds, settings);
    const detect = layer.format === "adapter" && layer.id === targetId;
    for (const le of readLayerEntries(layer, detect, input.scope)) {
      models.set(le.name, mergeEntry(models.get(le.name), le, layer.id));
    }
  }
  report.adapterOnlyTopLevelKeys = ADAPTER_ONLY_KEYS.filter((k) => adapterKeys.has(k));
  report.importKinds = [...kinds].sort();

  const ctx: ConvertContext = {
    scope: input.scope,
    settingsApprove:
      settings.approveTools !== undefined &&
      settings.approveTools !== false &&
      !(Array.isArray(settings.approveTools) && settings.approveTools.length === 0),
  };

  // Parse the existing target (strict spans when possible).
  const original = input.target?.text;
  let strictTop: Member[] | undefined;
  let parsedTop: Rec = {};
  if (original !== undefined) {
    const body = stripBom(original);
    try {
      JSON.parse(body);
      const start = skipWs(body, 0);
      strictTop = scanMembers(body, start);
    } catch {
      strictTop = undefined;
    }
    try {
      parsedTop = parseLoose(original) ?? {};
    } catch {
      // Never forward parser messages: they can quote file content.
      return { skip: "unreadable-native-config" };
    }
  }
  const body = original === undefined ? "" : stripBom(original);
  const rawNativeServers = isRec(parsedTop.mcpServers) ? parsedTop.mcpServers : {};
  const serverSpans = new Map<string, Member>();
  if (strictTop) {
    const member = strictTop.find((m) => m.key === "mcpServers");
    if (member && body[member.start] === "{") {
      for (const s of scanMembers(body, member.start)) serverSpans.set(s.key, s);
    }
  }

  // Decide verbatim vs rewritten for every server.
  type Planned = { name: string; text?: string; entry?: Rec };
  const planned = new Map<string, Planned>();
  const reserved = new Set<string>();
  const verbatimNames: string[] = [];
  const nativeTarget = input.layers.find((l) => l.id === targetId);
  const isNativeTarget = nativeTarget?.format === "native";
  const verbatimText = (name: string): string =>
    serverSpans.has(name)
      ? body.slice(serverSpans.get(name)!.start, serverSpans.get(name)!.end)
      : JSON.stringify(rawNativeServers[name]);
  // Conversion of every layer except the target, for the idempotence check above.
  let lowerModels: Map<string, Model> | undefined;
  const lowerConversion = (name: string): Rec | undefined => {
    if (!lowerModels) {
      lowerModels = new Map();
      for (const layer of input.layers) {
        if (layer.id === targetId) continue;
        for (const le of readLayerEntries(layer, false, input.scope)) {
          lowerModels.set(le.name, mergeEntry(lowerModels.get(le.name), le, layer.id));
        }
      }
    }
    const lower = lowerModels.get(name);
    if (!lower) return undefined;
    const result = convertEntry(name, lower, ctx);
    return !("omit" in result) && isDeepStrictEqual(result.entry, rawNativeServers[name])
      ? result.entry
      : undefined;
  };
  for (const name of Object.keys(rawNativeServers)) {
    const model = models.get(name);
    const untouched = !model || (model.layers.size === 1 && model.layers.has(targetId ?? ""));
    const nativeOwned =
      isNativeTarget ||
      (looksNative(rawNativeServers[name]) && secretsUnchanged(rawNativeServers[name] as Rec));
    if (!nativeOwned) continue;
    const forced =
      model !== undefined && ctx.settingsApprove && model.entry.approveTools === undefined;
    if (forced) continue;
    // Re-running on our own output: a native entry equal to what the other layers
    // alone convert to is already converted, so keep it (idempotence).
    const alreadyConverted = !untouched && lowerConversion(name) !== undefined;
    if (!untouched && !alreadyConverted) continue;
    planned.set(name, { name, text: verbatimText(name) });
    reserved.add(name.replaceAll("-", "_"));
    verbatimNames.push(name);
    models.delete(name);
  }
  report.serversKeptVerbatim = verbatimNames.length;

  const converted = new Map<
    string,
    {
      entry: Rec;
      dropped: string[];
      safety: string[];
      settingsApproveUsed: boolean;
    }
  >();
  const omitted = (reason: string) => {
    report.serversOmitted++;
    bump(report.omittedByReason, reason);
  };
  const groups = new Map<string, string[]>();
  for (const name of models.keys()) {
    const key = name.replaceAll("-", "_");
    groups.set(key, [...(groups.get(key) ?? []), name]);
  }
  const overrides: ProjectOverrideStats | undefined =
    input.scope === "project" && input.userServers
      ? {
          written: 0,
          disabled: 0,
          disabledByReason: {},
          manualFields: {},
          unknownServers: 0,
          directToolsNotCarried: 0,
        }
      : undefined;
  // Only a native target (v5 `.pi/mcp.json`) can hold an existing override.
  const existingOverride = (name: string): Rec | undefined =>
    isNativeTarget && isNativeOverride(rawNativeServers[name]) ? rawNativeServers[name] : undefined;
  for (const [name, model] of models) {
    const key = name.replaceAll("-", "_");
    if (reserved.has(key) || (groups.get(key)?.length ?? 0) > 1) {
      omitted("namespace-collision");
      continue;
    }
    if (
      overrides &&
      applyOverride(name, model.entry, existingOverride(name), input, ctx, overrides, planned)
    ) {
      continue;
    }
    const result = convertEntry(name, model, ctx);
    if ("omit" in result) {
      omitted(result.omit);
      keepNativeOverride(overrides, existingOverride(name), () => {
        planned.set(name, { name, text: verbatimText(name) });
      });
      continue;
    }
    converted.set(name, result);
  }
  for (const [name, result] of converted) {
    planned.set(name, { name, entry: result.entry });
    report.serversConverted++;
    if (result.safety.length > 0) {
      report.serversDisabledForSafety++;
      for (const reason of new Set(result.safety)) bump(report.disabledForSafetyByReason, reason);
    }
    if (result.settingsApproveUsed) report.settingsApproveToolsApplied = true;
    for (const field of new Set(result.dropped)) bump(report.droppedFields, field);
    const e = result.entry;
    if (
      typeof e.url === "string" &&
      e.enabled !== false &&
      e.auth === undefined &&
      !hasAuthorization(e.headers)
    ) {
      report.serversNeedingOAuthSignIn++;
    }
  }

  // Render.
  const indent = detectIndent(body);
  const serverText = (p: Planned): string =>
    p.text ?? JSON.stringify(p.entry, null, indent).replaceAll("\n", `\n${indent}${indent}`);
  const order: string[] = [];
  const seen = new Set<string>();
  for (const name of [...Object.keys(rawNativeServers), ...planned.keys()]) {
    if (!planned.has(name) || seen.has(name)) continue;
    seen.add(name);
    order.push(name);
  }
  const serversText =
    order.length === 0
      ? "{}"
      : `{\n${order.map((n) => `${indent}${indent}${JSON.stringify(n)}: ${serverText(planned.get(n)!)}`).join(",\n")}\n${indent}}`;

  const items: TopItem[] = [];
  let placed = false;
  const topKeys = strictTop ? strictTop.map((m) => m.key) : Object.keys(parsedTop);
  for (const key of topKeys) {
    if (ADAPTER_ONLY_KEYS.includes(key) && key !== "mcpServers") continue;
    if (key === "mcpServers") {
      items.push({ key, text: serversText });
      placed = true;
    } else {
      const span = strictTop?.find((m) => m.key === key);
      items.push({
        key,
        text: span
          ? body.slice(span.start, span.end)
          : JSON.stringify(parsedTop[key], null, indent).replaceAll("\n", `\n${indent}`),
      });
    }
  }
  if (!placed) items.push({ key: "mcpServers", text: serversText });
  const text = `{\n${items.map((i) => `${indent}${JSON.stringify(i.key)}: ${i.text}`).join(",\n")}\n}\n`;
  return {
    text,
    changed: original === undefined || text !== original,
    report,
    ...(overrides ? { overrides } : {}),
  };
}

// ------------------------------------------------------------ global wrapper

function readLayerFile(
  path: string,
): { exists: false } | { exists: true; text: string; value?: Rec } {
  if (!existsSync(path)) return { exists: false };
  const text = readFileSync(path, "utf8");
  if (stripBom(text).trim() === "") return { exists: false };
  try {
    return { exists: true, text, value: parseLoose(text) };
  } catch {
    return { exists: true, text };
  }
}

/**
 * Convert the global adapter configuration of a profile (see file header for the
 * layer order) into native `<agentDir>/mcp.json` text. Read-only; callers write.
 */
export function convertGlobalAdapterConfig(input: ConvertGlobalInput): ConvertGlobalResult {
  if (input.adapterFormat === "unknown") return { kind: "skip", reason: "unknown-adapter-format" };
  const mode = (input.env.PI_MCP_CONFIG_MODE ?? "").trim().toLowerCase();
  if (mode === "exclusive") return { kind: "skip", reason: "exclusive-config-mode" };
  const v5 = input.adapterFormat === "v5";
  const targetPath = join(input.agentDir, "mcp.json");
  const files: { id: string; path: string; format: "native" | "adapter" }[] = [
    {
      id: "shared-global",
      path: join(input.homeDir, ".config", "mcp", "mcp.json"),
      format: "adapter",
    },
    { id: "pi-global", path: targetPath, format: v5 ? "native" : "adapter" },
  ];
  if (v5)
    files.push({
      id: "pi-adapter-global",
      path: join(input.agentDir, "mcp-adapter.json"),
      format: "adapter",
    });

  const real = new Set<string>();
  const layers: ConfigLayer[] = [];
  let unreadable = 0;
  let targetText: string | undefined;
  for (const file of files) {
    const read = readLayerFile(file.path);
    if (!read.exists) continue;
    const canonical = realpathSync(file.path);
    if (real.has(canonical)) return { kind: "skip", reason: "aliased-config-files" };
    real.add(canonical);
    if (file.path === targetPath) {
      if (!read.value) return { kind: "skip", reason: "unreadable-native-config" };
      targetText = read.text;
    } else if (!read.value) {
      unreadable++;
      continue;
    }
    layers.push({ id: file.id, format: file.format, value: read.value });
  }
  const result = convertAdapterLayers({
    layers,
    target: targetText === undefined ? undefined : { layerId: "pi-global", text: targetText },
    scope: "global",
    unreadableLayers: unreadable,
  });
  if (result.skip) return { kind: "skip", reason: result.skip };
  return { kind: "converted", targetPath, ...result };
}
