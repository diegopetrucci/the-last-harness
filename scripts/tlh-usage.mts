#!/usr/bin/env node
/**
 * tlh-usage — read-only subscription usage reporter for the isolated tlh profile.
 *
 * Backs `tlh usage [--json] [--provider <anthropic|openai-codex>]`.
 *
 * Credentials: this script parses `<agent-dir>/auth.json` itself with a
 * read-only `node:fs` read. Pi's `readStoredCredential` helper performs the
 * same unlocked `JSON.parse(file)[providerId]` read, but an installed tlh
 * checkout is provisioned with `--omit=dev --legacy-peer-deps`, so the Pi peer
 * package is not resolvable from `scripts/` at runtime. The parity check in
 * `tests/tlh-usage.test.mjs` keeps this parse pinned to Pi's helper wherever
 * that dev dependency resolves.
 *
 * No token refresh, no credential writes or chmod, and no token material in
 * stdout, stderr, or report messages.
 */

import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  TLH_SUBSCRIPTION_USAGE_ANTHROPIC_URL,
  TLH_SUBSCRIPTION_USAGE_OPENAI_CODEX_URL,
  anthropicHeaders,
  decodeJwtPayload,
  normalizeUsageWindow,
  openAiHeaders,
} from "../extensions/the-last-harness/subscription-usage.js";
import type { TlhSubscriptionUsageWindow } from "../extensions/the-last-harness/types.js";

const SCHEMA_VERSION = 1;
const DEFAULT_PROVIDERS: readonly UsageProviderId[] = ["anthropic", "openai-codex"];
// Per-request ceiling; the report is fetched in parallel so the command stays
// well under a 15s deadline even when every provider times out.
const USAGE_REQUEST_TIMEOUT_MS = 5_000;
const FIVE_HOUR_DURATION_MS = 18_000_000;
const DAILY_DURATION_MS = 86_400_000;
const WEEKLY_DURATION_MS = 604_800_000;

const OPENAI_AUTH_CLAIM = "https://api.openai.com/auth";
const ACCOUNT_ID_KEYS = [
  "accountId",
  "account_id",
  "chatgptAccountId",
  "chatgpt_account_id",
  "accountUuid",
  "account_uuid",
] as const;
const PLAN_KEYS = ["planType", "plan_type", "plan"] as const;
const MAX_EMAIL_LENGTH = 254;
const MAX_CODEX_ACCOUNT_ID_LENGTH = 128;
const ANTHROPIC_ACCOUNT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CODEX_ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]+$/u;
// The human-readable report prints the email, so reject control characters as
// well as whitespace.
const EMAIL_PATTERN = /^[^\s\p{Cc}@]+@[^\s\p{Cc}@]+\.[^\s\p{Cc}@]+$/u;

const MESSAGE_EXPIRED = "Stored sign-in expired; sign in again.";
const MESSAGE_UNAUTHENTICATED = "Stored sign-in was rejected; sign in again.";
const MESSAGE_RATE_LIMITED = "Usage endpoint rate limited; try again later.";
const MESSAGE_UNAVAILABLE = "Subscription usage is unavailable.";
const MESSAGE_CREDENTIAL_UNREADABLE = "Stored credential file could not be read.";
const MESSAGE_CREDENTIAL_INVALID = "Stored sign-in record is invalid; sign in again.";

const PROVIDER_LABELS: Record<UsageProviderId, string> = {
  anthropic: "Claude subscription",
  "openai-codex": "OpenAI Codex",
};

// Recognized subscription tiers only. Unknown identifiers report no plan rather
// than inventing a label, and the lookup stays own-key so a provider-reported
// value such as `constructor` can never resolve to a prototype member.
const RECOGNIZED_PLAN_LABELS: Record<string, string> = {
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  max: "Max",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Education",
  education: "Education",
};

const WINDOW_KIND_LABELS: Record<UsageWindowKind, string> = {
  "five-hour": "5-hour",
  daily: "daily",
  weekly: "weekly",
  custom: "custom",
};

const WINDOW_KIND_ORDER: Record<UsageWindowKind, number> = {
  "five-hour": 0,
  daily: 1,
  weekly: 2,
  custom: 3,
};

const USAGE = `Usage: tlh usage [--json] [--provider <anthropic|openai-codex>]

Internal usage:
  tlh-usage.mjs --agent-dir DIR [--provider <anthropic|openai-codex>] [--json]

Options:
  --agent-dir DIR   Isolated tlh profile directory (required)
  --provider NAME   Report one provider: anthropic or openai-codex
  --json            Print machine-readable JSON
  -h, --help        Show this help
`;

type UsageProviderId = "anthropic" | "openai-codex";
type UsageAccountStatus =
  | "ok"
  | "not_configured"
  | "unauthenticated"
  | "expired"
  | "rate_limited"
  | "error";
type UsageWindowKind = "five-hour" | "daily" | "weekly" | "custom";
type UsageFetch = typeof globalThis.fetch;
type JsonObject = Record<string, unknown>;

type UsageWindowReport = {
  kind: UsageWindowKind;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
};

type UsagePlan = {
  id: string;
  label: string;
};

type UsageAccountReport = {
  provider: UsageProviderId;
  status: UsageAccountStatus;
  accountKey: string | null;
  accountEmail: string | null;
  plan: UsagePlan | null;
  windows: UsageWindowReport[];
  observedAt: number | null;
  retryAfterSeconds: number | null;
  message: string | null;
};

type UsageReport = {
  schemaVersion: number;
  accounts: UsageAccountReport[];
};

type UsageAccountDetails = {
  accountKey?: string | null;
  accountEmail?: string | null;
  plan?: UsagePlan | null;
  windows?: readonly UsageWindowReport[];
  observedAt?: number | null;
  retryAfterSeconds?: number | null;
  message?: string | null;
};

type UsageIdentity = {
  accountKey: string | null;
  accountEmail: string | null;
};

type StoredUsageCredential = {
  access: string;
  expiresAtMs: number;
  accountId: string | null;
  email: string | null;
  planId: string | null;
};

type StoredUsageCredentialRead =
  | { status: "ok"; credential: StoredUsageCredential }
  | { status: "absent" }
  | { status: "malformed" };

type StoredUsageCredentialResult =
  | { status: "ok"; credential: StoredUsageCredential }
  | { status: "not-configured" }
  | { status: "malformed" }
  | { status: "unreadable" };

type AuthFileRead =
  | { status: "ok"; data: JsonObject }
  | { status: "missing" }
  | { status: "unreadable" };

type UsageOutcome =
  | { status: "ok"; windows: UsageWindowReport[]; planId: string | null }
  | { status: "unauthenticated" | "error" }
  | { status: "rate_limited"; retryAfterSeconds: number | null };

type UsageRequestArgs = {
  provider: UsageProviderId;
  accessToken: string;
  accountId: string | null;
  fetchImpl: UsageFetch;
  nowMs: number;
  timeoutMs: number;
};

type AccountReportArgs = {
  provider: UsageProviderId;
  agentDir: string;
  fetchImpl: UsageFetch;
  nowMs: number;
  timeoutMs: number;
};

export type UsageReportOptions = {
  agentDir: string;
  providers?: readonly UsageProviderId[];
  fetch?: UsageFetch;
  nowMs?: number;
  timeoutMs?: number;
};

type UsageCliArgs = {
  agentDir: string;
  provider: UsageProviderId | undefined;
  json: boolean;
  help: boolean;
};

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringProperty(value: unknown, key: string): string | null {
  return nonEmptyString(asObject(value)?.[key]);
}

function pickString(source: JsonObject | undefined, keys: readonly string[]): string | null {
  if (source === undefined) {
    return null;
  }
  for (const key of keys) {
    const value = nonEmptyString(source[key]);
    if (value !== null) {
      return value;
    }
  }
  return null;
}

// Metadata must never echo bearer material, even when a corrupt or hostile
// credential file repeats the token in an account/email/plan field.
function withoutTokenValue(value: string | null, secrets: readonly string[]): string | null {
  if (value === null) {
    return null;
  }
  return secrets.includes(value) ? null : value;
}

function isMissingPathError(error: unknown): boolean {
  const code = stringProperty(error, "code");
  return code === "ENOENT" || code === "ENOTDIR";
}

// A missing file means "no stored credential"; an unreadable file or a JSON
// failure (for example a concurrent Pi write) must surface as an error instead
// of being mistaken for a signed-out profile.
function readAuthFile(authPath: string): AuthFileRead {
  let text: string;
  try {
    text = readFileSync(authPath, "utf8");
  } catch (error) {
    return isMissingPathError(error) ? { status: "missing" } : { status: "unreadable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/u, ""));
  } catch {
    return { status: "unreadable" };
  }
  const data = asObject(parsed);
  return data === undefined ? { status: "unreadable" } : { status: "ok", data };
}

function accountIdFromClaims(
  claims: JsonObject | undefined,
  provider: UsageProviderId,
): string | null {
  // Only OpenAI issues an account id claim; Anthropic OAuth tokens are opaque.
  if (claims === undefined || provider !== "openai-codex") {
    return null;
  }
  const authClaim = asObject(claims[OPENAI_AUTH_CLAIM]);
  return pickString(authClaim, ACCOUNT_ID_KEYS) ?? pickString(claims, ACCOUNT_ID_KEYS);
}

function storedOAuthCredential(
  data: JsonObject,
  provider: UsageProviderId,
): StoredUsageCredentialRead {
  const entry = asObject(data[provider]);
  if (entry === undefined || entry.type !== "oauth") {
    // Absent issuer or an API-key-only credential: nothing to report on.
    return { status: "absent" };
  }
  const access = nonEmptyString(entry.access);
  const expiresAtMs = finiteNumber(entry.expires);
  if (access === null || expiresAtMs === null) {
    // An OAuth record without a usable token or expiry is corrupt, not signed out.
    return { status: "malformed" };
  }
  const refresh = nonEmptyString(entry.refresh);
  const secrets = refresh === null ? [access] : [access, refresh];
  const claims = decodeJwtPayload(access);
  return {
    status: "ok",
    credential: {
      access,
      expiresAtMs,
      accountId: withoutTokenValue(
        pickString(entry, ACCOUNT_ID_KEYS) ?? accountIdFromClaims(claims, provider),
        secrets,
      ),
      email: withoutTokenValue(
        nonEmptyString(entry.email) ?? pickString(claims, ["email"]),
        secrets,
      ),
      planId: withoutTokenValue(pickString(entry, PLAN_KEYS), secrets),
    },
  };
}

export function readStoredUsageCredential(
  agentDir: string,
  provider: UsageProviderId,
): StoredUsageCredentialResult {
  const read = readAuthFile(join(agentDir, "auth.json"));
  if (read.status === "missing") {
    return { status: "not-configured" };
  }
  if (read.status === "unreadable") {
    return { status: "unreadable" };
  }
  const stored = storedOAuthCredential(read.data, provider);
  return stored.status === "absent" ? { status: "not-configured" } : stored;
}

function validatedCodexAccountId(accountId: string | null): string | null {
  if (accountId === null) {
    return null;
  }
  const isSafe =
    accountId.length <= MAX_CODEX_ACCOUNT_ID_LENGTH && CODEX_ACCOUNT_ID_PATTERN.test(accountId);
  return isSafe ? accountId : null;
}

function usageHeaders(args: UsageRequestArgs): Record<string, string> {
  // The account header is built from the same validated id that backs
  // accountKey; an unusable id is omitted rather than forwarded raw.
  return args.provider === "anthropic"
    ? anthropicHeaders(args.accessToken)
    : openAiHeaders(args.accessToken, validatedCodexAccountId(args.accountId) ?? undefined);
}

function retryAfterSeconds(value: string | null, nowMs: number): number | null {
  const header = value === null ? null : value.trim();
  if (header === null || header === "") {
    return null;
  }
  if (/^\d+$/u.test(header)) {
    return Number(header);
  }
  const deadline = Date.parse(header);
  return Number.isFinite(deadline) ? Math.max(0, Math.ceil((deadline - nowMs) / 1000)) : null;
}

function windowKind(durationMs: number | undefined): UsageWindowKind {
  switch (durationMs) {
    case FIVE_HOUR_DURATION_MS:
      return "five-hour";
    case DAILY_DURATION_MS:
      return "daily";
    case WEEKLY_DURATION_MS:
      return "weekly";
    default:
      return "custom";
  }
}

function windowReport(
  window: TlhSubscriptionUsageWindow | undefined,
  kind: UsageWindowKind,
): UsageWindowReport | null {
  if (window === undefined || window.percent === undefined) {
    return null;
  }
  return {
    kind,
    label: WINDOW_KIND_LABELS[kind],
    usedPercent: window.percent,
    resetsAt: window.resetsAt ?? null,
  };
}

function durationKindWindowReport(
  window: TlhSubscriptionUsageWindow | undefined,
): UsageWindowReport | null {
  return window === undefined ? null : windowReport(window, windowKind(window.durationMs));
}

function sortWindows(windows: UsageWindowReport[]): UsageWindowReport[] {
  return windows.sort(
    (left, right) => WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind],
  );
}

function anthropicWindows(body: JsonObject, nowMs: number): UsageWindowReport[] {
  // Anthropic names its windows: the kind follows the key and never the body's
  // limit_window_seconds metadata.
  const windows = [
    windowReport(
      normalizeUsageWindow(body.five_hour, "five_hour", "five_hour", nowMs),
      "five-hour",
    ),
    windowReport(normalizeUsageWindow(body.seven_day, "seven_day", "seven_day", nowMs), "weekly"),
  ].filter((window): window is UsageWindowReport => window !== null);
  return sortWindows(windows);
}

function codexWindows(body: JsonObject, nowMs: number): UsageWindowReport[] {
  const rateLimit = asObject(body.rate_limit);
  const windows = ["primary_window", "secondary_window"]
    .map((key) =>
      durationKindWindowReport(
        normalizeUsageWindow(rateLimit?.[key] ?? body[key], key, key, nowMs),
      ),
    )
    .filter((window): window is UsageWindowReport => window !== null);
  return sortWindows(windows);
}

function providerWindows(
  provider: UsageProviderId,
  body: JsonObject,
  nowMs: number,
): UsageWindowReport[] {
  return provider === "anthropic" ? anthropicWindows(body, nowMs) : codexWindows(body, nowMs);
}

function planIdFromBody(body: JsonObject): string | null {
  return pickString(body, ["plan_type", "planType"]);
}

async function requestUsage(args: UsageRequestArgs): Promise<UsageOutcome> {
  const url =
    args.provider === "anthropic"
      ? TLH_SUBSCRIPTION_USAGE_ANTHROPIC_URL
      : TLH_SUBSCRIPTION_USAGE_OPENAI_CODEX_URL;
  let response: Response;
  try {
    response = await args.fetchImpl(url, {
      method: "GET",
      headers: usageHeaders(args),
      signal: AbortSignal.timeout(args.timeoutMs),
    });
  } catch {
    return { status: "error" };
  }
  if (response.status === 401 || response.status === 403) {
    return { status: "unauthenticated" };
  }
  if (response.status === 429) {
    return {
      status: "rate_limited",
      retryAfterSeconds: retryAfterSeconds(response.headers.get("retry-after"), args.nowMs),
    };
  }
  if (!response.ok) {
    return { status: "error" };
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { status: "error" };
  }
  const body = asObject(payload);
  if (body === undefined) {
    return { status: "error" };
  }
  const windows = providerWindows(args.provider, body, args.nowMs);
  return windows.length === 0
    ? { status: "error" }
    : { status: "ok", windows, planId: planIdFromBody(body) };
}

function planReport(planId: string | null): UsagePlan | null {
  if (planId === null) {
    return null;
  }
  const id = planId.trim().toLowerCase();
  if (!Object.hasOwn(RECOGNIZED_PLAN_LABELS, id)) {
    return null;
  }
  return { id, label: RECOGNIZED_PLAN_LABELS[id] };
}

function accountKeyFor(provider: UsageProviderId, accountId: string | null): string | null {
  if (accountId === null) {
    return null;
  }
  if (provider === "anthropic") {
    return ANTHROPIC_ACCOUNT_ID_PATTERN.test(accountId) ? `anthropic:account:${accountId}` : null;
  }
  const codexAccountId = validatedCodexAccountId(accountId);
  return codexAccountId === null ? null : `openai:chatgpt:${codexAccountId}`;
}

function validatedEmail(email: string | null): string | null {
  if (email === null || email.length > MAX_EMAIL_LENGTH) {
    return null;
  }
  return EMAIL_PATTERN.test(email) ? email : null;
}

function usageIdentity(
  provider: UsageProviderId,
  credential: StoredUsageCredential,
): UsageIdentity {
  return {
    accountKey: accountKeyFor(provider, credential.accountId),
    accountEmail: validatedEmail(credential.email),
  };
}

function usageAccount(
  provider: UsageProviderId,
  status: UsageAccountStatus,
  details: UsageAccountDetails = {},
): UsageAccountReport {
  return {
    provider,
    status,
    accountKey: details.accountKey ?? null,
    accountEmail: details.accountEmail ?? null,
    plan: details.plan ?? null,
    windows: [...(details.windows ?? [])],
    observedAt: details.observedAt ?? null,
    retryAfterSeconds: details.retryAfterSeconds ?? null,
    message: details.message ?? null,
  };
}

function requestTimeoutMs(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return USAGE_REQUEST_TIMEOUT_MS;
  }
  return Math.min(requested, USAGE_REQUEST_TIMEOUT_MS);
}

async function buildAccountReport(args: AccountReportArgs): Promise<UsageAccountReport> {
  const read = readStoredUsageCredential(args.agentDir, args.provider);
  if (read.status === "unreadable") {
    return usageAccount(args.provider, "error", { message: MESSAGE_CREDENTIAL_UNREADABLE });
  }
  if (read.status === "malformed") {
    return usageAccount(args.provider, "error", { message: MESSAGE_CREDENTIAL_INVALID });
  }
  if (read.status === "not-configured") {
    return usageAccount(args.provider, "not_configured");
  }

  const credential = read.credential;
  const details: UsageAccountDetails = {
    ...usageIdentity(args.provider, credential),
    plan: planReport(credential.planId),
  };

  // Never refresh: an expired stored token is reported without a network call so
  // the caller is prompted to sign in again.
  if (credential.expiresAtMs <= args.nowMs) {
    return usageAccount(args.provider, "expired", { ...details, message: MESSAGE_EXPIRED });
  }

  const outcome = await requestUsage({
    provider: args.provider,
    accessToken: credential.access,
    accountId: credential.accountId,
    fetchImpl: args.fetchImpl,
    nowMs: args.nowMs,
    timeoutMs: args.timeoutMs,
  });
  if (outcome.status === "ok") {
    return usageAccount(args.provider, "ok", {
      ...details,
      plan: planReport(outcome.planId) ?? details.plan,
      windows: outcome.windows,
      observedAt: args.nowMs,
    });
  }
  if (outcome.status === "rate_limited") {
    return usageAccount(args.provider, "rate_limited", {
      ...details,
      retryAfterSeconds: outcome.retryAfterSeconds,
      message: MESSAGE_RATE_LIMITED,
    });
  }
  const message =
    outcome.status === "unauthenticated" ? MESSAGE_UNAUTHENTICATED : MESSAGE_UNAVAILABLE;
  return usageAccount(args.provider, outcome.status, { ...details, message });
}

// Each provider owns its own failure domain: a hostile body, an unexpected
// normalizer throw, or any other surprise becomes that provider's `error` entry
// and can never discard the sibling provider's report.
async function isolatedAccountReport(args: AccountReportArgs): Promise<UsageAccountReport> {
  try {
    return await buildAccountReport(args);
  } catch {
    return usageAccount(args.provider, "error", { message: MESSAGE_UNAVAILABLE });
  }
}

export async function buildUsageReport(options: UsageReportOptions): Promise<UsageReport> {
  const providers = options.providers ?? DEFAULT_PROVIDERS;
  const nowMs = options.nowMs ?? Date.now();
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = requestTimeoutMs(options.timeoutMs);
  const accounts = await Promise.all(
    providers.map((provider) =>
      isolatedAccountReport({
        provider,
        agentDir: options.agentDir,
        fetchImpl,
        nowMs,
        timeoutMs,
      }),
    ),
  );
  // An unfiltered report lists only issuers with a stored OAuth credential; a
  // single-provider report always answers for the requested issuer.
  const reported =
    options.providers === undefined
      ? accounts.filter((account) => account.status !== "not_configured")
      : accounts;
  return { schemaVersion: SCHEMA_VERSION, accounts: reported };
}

function formatWindows(windows: readonly UsageWindowReport[]): string {
  if (windows.length === 0) {
    return "no usage windows reported";
  }
  return windows
    .map(
      (window) =>
        `${window.label} ${window.usedPercent}%${
          window.resetsAt === null ? "" : ` (resets ${window.resetsAt})`
        }`,
    )
    .join(", ");
}

function accountHeading(account: UsageAccountReport): string {
  const provider = PROVIDER_LABELS[account.provider];
  const plan = account.plan === null ? "" : ` ${account.plan.label}`;
  const email = account.accountEmail === null ? "" : ` (${account.accountEmail})`;
  return `${provider}${plan}${email}`;
}

function statusText(account: UsageAccountReport): string {
  switch (account.status) {
    case "ok":
      return formatWindows(account.windows);
    case "not_configured":
      return "not configured (no stored sign-in)";
    case "expired":
      return "sign-in expired — sign in again";
    case "unauthenticated":
      return "sign-in rejected — sign in again";
    case "rate_limited":
      return account.retryAfterSeconds === null
        ? "rate limited"
        : `rate limited — retry in ${account.retryAfterSeconds}s`;
    default:
      return account.message ?? "usage unavailable";
  }
}

export function formatUsageText(report: UsageReport): string {
  if (report.accounts.length === 0) {
    return "No stored subscription sign-ins found.\n";
  }
  return `${report.accounts.map((account) => `${accountHeading(account)}: ${statusText(account)}`).join("\n")}\n`;
}

function optionValue(
  arg: string,
  option: string,
  argv: readonly string[],
  index: number,
): { value: string; nextIndex: number } | null {
  if (arg === option) {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("-")) {
      throw new Error(`${option} requires a value`);
    }
    return { value, nextIndex: index + 1 };
  }
  const prefix = `${option}=`;
  if (!arg.startsWith(prefix)) {
    return null;
  }
  const value = arg.slice(prefix.length);
  if (value === "") {
    throw new Error(`${option} requires a value`);
  }
  return { value, nextIndex: index };
}

function parseProvider(value: string): UsageProviderId {
  if (value === "anthropic" || value === "openai-codex") {
    return value;
  }
  throw new Error(`Unknown provider: ${value} (expected anthropic or openai-codex)`);
}

function parseArgs(argv: readonly string[]): UsageCliArgs {
  let agentDir: string | undefined;
  let provider: string | undefined;
  let json = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    const agentDirOption = optionValue(arg, "--agent-dir", argv, index);
    if (agentDirOption !== null) {
      if (agentDir !== undefined) {
        // The wrapper bakes the isolated profile in before forwarding argv; a
        // second --agent-dir would silently retarget the report.
        throw new Error("--agent-dir may only be given once");
      }
      agentDir = agentDirOption.value;
      index = agentDirOption.nextIndex;
      continue;
    }
    const providerOption = optionValue(arg, "--provider", argv, index);
    if (providerOption !== null) {
      provider = providerOption.value;
      index = providerOption.nextIndex;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (help) {
    return { agentDir: "", provider: undefined, json, help: true };
  }
  if (agentDir === undefined || agentDir === "") {
    throw new Error("--agent-dir is required");
  }
  return {
    agentDir,
    provider: provider === undefined ? undefined : parseProvider(provider),
    json,
    help: false,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(argv: readonly string[]): Promise<void> {
  let args: UsageCliArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`tlh usage: ${errorMessage(error)}\n`);
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  const report = await buildUsageReport({
    agentDir: args.agentDir,
    providers: args.provider === undefined ? undefined : [args.provider],
  });
  process.stdout.write(
    args.json ? `${JSON.stringify(report, null, 2)}\n` : formatUsageText(report),
  );
  process.exitCode = 0;
}

function isMainModule(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const scriptPath = realpathSync.native(resolve(process.argv[1]));
    const modulePath = realpathSync.native(fileURLToPath(import.meta.url));
    return scriptPath === modulePath;
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isMainModule()) {
  main(process.argv.slice(2)).catch(() => {
    process.stderr.write("tlh usage: could not report subscription usage.\n");
    process.exitCode = 1;
  });
}
