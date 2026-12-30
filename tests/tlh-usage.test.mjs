import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import test from "node:test";

import { makeTempDir } from "./test-fixture-helpers.mjs";
import {
  buildUsageReport,
  formatUsageText,
  readStoredUsageCredential,
} from "../scripts/tlh-usage.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const usageScript = join(repoRoot, "scripts", "tlh-usage.mjs");
const ANTHROPIC_URL = "https://api.anthropic.com/api/oauth/usage";
const CODEX_URL = "https://chatgpt.com/backend-api/wham/usage";

const NOW_MS = Date.parse("2026-05-19T19:00:00Z");
const ANTHROPIC_ACCESS_TOKEN = "synthetic-anthropic-access-token-0001";
const CODEX_ACCESS_TOKEN = "synthetic-codex-access-token-0002";
const SYNTHETIC_REFRESH_TOKEN = "synthetic-refresh-token-0003";
const CODEX_ACCOUNT_ID = "synthetic-chatgpt-account-0004";
const SYNTHETIC_EMAIL = "synthetic-account@example.test";

// The parity check below pins our auth.json parse to Pi's helper whenever the
// dev dependency resolves; installed tlh checkouts intentionally omit it.
async function loadPiReadStoredCredential() {
  try {
    const module = await import("@earendil-works/pi-coding-agent");
    return typeof module.readStoredCredential === "function" ? module.readStoredCredential : null;
  } catch {
    return null;
  }
}

const piReadStoredCredential = await loadPiReadStoredCredential();

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeAgentFixture(t, label = "tlh-usage-test-") {
  const root = makeTempDir(label, t);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  return { root, agentDir, authPath: join(agentDir, "auth.json") };
}

function syntheticJwt(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.synthetic-signature`;
}

function oauthCredential(access, { expires = NOW_MS + 3_600_000, ...extra } = {}) {
  return { type: "oauth", access, refresh: SYNTHETIC_REFRESH_TOKEN, expires, ...extra };
}

function anthropicCredential(options = {}) {
  return oauthCredential(ANTHROPIC_ACCESS_TOKEN, options);
}

function codexCredential(options = {}) {
  return oauthCredential(syntheticJwt({ email: SYNTHETIC_EMAIL }), {
    accountId: CODEX_ACCOUNT_ID,
    ...options,
  });
}

function writeAuthFile(agentDir, credentials) {
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify(credentials, null, 2), "utf8");
}

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function emptyResponse(status, headers = {}) {
  return new Response(null, { status, headers });
}

function createFetchMock(routes) {
  const calls = [];
  const fetchImpl = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    const handler = routes[url];
    if (handler === undefined) {
      throw new Error(`unexpected usage request: ${url}`);
    }
    return handler(init);
  };
  return { fetchImpl, calls };
}

function anthropicUsageBody() {
  return {
    five_hour: { utilization: 42.34, resets_at: "2026-05-19T22:00:00Z" },
    seven_day: { utilization: 12, resets_at: "2026-05-26T19:00:00Z" },
  };
}

function codexUsageBody(primary = {}) {
  return {
    plan_type: "plus",
    rate_limit: {
      primary_window: {
        used_percent: 7.5,
        limit_window_seconds: 18_000,
        reset_after_seconds: 3600,
        ...primary,
      },
      secondary_window: { used_percent: 30, limit_window_seconds: 604_800 },
    },
  };
}

function assertNoTokenMaterial(value) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of [ANTHROPIC_ACCESS_TOKEN, CODEX_ACCESS_TOKEN, SYNTHETIC_REFRESH_TOKEN]) {
    assert.equal(serialized.includes(secret), false, "output must not contain token material");
  }
  assert.doesNotMatch(serialized, /Bearer/u);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("reports both issuers with duration-derived windows and issuer identities", async (t) => {
  const { agentDir } = makeAgentFixture(t);
  writeAuthFile(agentDir, {
    anthropic: anthropicCredential(),
    "openai-codex": codexCredential(),
  });
  const { fetchImpl, calls } = createFetchMock({
    [ANTHROPIC_URL]: () => jsonResponse(anthropicUsageBody()),
    [CODEX_URL]: () => jsonResponse(codexUsageBody()),
  });

  const report = await buildUsageReport({ agentDir, fetch: fetchImpl, nowMs: NOW_MS });

  assert.equal(report.schemaVersion, 1);
  assert.deepEqual(
    report.accounts.map((account) => account.provider),
    ["anthropic", "openai-codex"],
  );

  const [anthropic, codex] = report.accounts;
  assert.equal(anthropic.status, "ok");
  assert.equal(anthropic.observedAt, NOW_MS);
  assert.equal(anthropic.accountKey, null);
  assert.equal(anthropic.accountEmail, null);
  assert.equal(anthropic.plan, null);
  assert.equal(anthropic.retryAfterSeconds, null);
  assert.equal(anthropic.message, null);
  assert.deepEqual(anthropic.windows, [
    { kind: "five-hour", label: "5-hour", usedPercent: 42.3, resetsAt: "2026-05-19T22:00:00.000Z" },
    { kind: "weekly", label: "weekly", usedPercent: 12, resetsAt: "2026-05-26T19:00:00.000Z" },
  ]);

  assert.equal(codex.status, "ok");
  assert.equal(codex.accountKey, `openai:chatgpt:${CODEX_ACCOUNT_ID}`);
  assert.equal(codex.accountEmail, SYNTHETIC_EMAIL);
  assert.deepEqual(codex.plan, { id: "plus", label: "Plus" });
  assert.deepEqual(codex.windows, [
    {
      kind: "five-hour",
      label: "5-hour",
      usedPercent: 7.5,
      resetsAt: new Date(NOW_MS + 3_600_000).toISOString(),
    },
    { kind: "weekly", label: "weekly", usedPercent: 30, resetsAt: null },
  ]);

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.ok(call.init.signal instanceof AbortSignal, "every request carries an abort signal");
    assert.match(call.init.headers.Authorization, /^Bearer /u);
  }
  const codexCall = calls.find((call) => call.url === CODEX_URL);
  assert.equal(codexCall.init.headers["ChatGPT-Account-Id"], CODEX_ACCOUNT_ID);
  const anthropicCall = calls.find((call) => call.url === ANTHROPIC_URL);
  assert.equal(anthropicCall.init.headers["anthropic-beta"], "oauth-2025-04-20");

  assertNoTokenMaterial(report);
  assertNoTokenMaterial(formatUsageText(report));
});

test("keeps a healthy issuer when the other issuer fails", async (t) => {
  const { agentDir } = makeAgentFixture(t);
  writeAuthFile(agentDir, {
    anthropic: anthropicCredential(),
    "openai-codex": codexCredential(),
  });
  const { fetchImpl } = createFetchMock({
    [ANTHROPIC_URL]: () => jsonResponse(anthropicUsageBody()),
    [CODEX_URL]: () => emptyResponse(500),
  });

  const report = await buildUsageReport({ agentDir, fetch: fetchImpl, nowMs: NOW_MS });

  assert.equal(report.accounts[0].status, "ok");
  assert.deepEqual(report.accounts[1].windows, []);
  assert.equal(report.accounts[1].status, "error");
  assert.equal(report.accounts[1].message, "Subscription usage is unavailable.");
  assert.equal(report.accounts[1].observedAt, null);
});

test("omits not_configured issuers from an unfiltered report", async (t) => {
  const { agentDir } = makeAgentFixture(t);
  writeAuthFile(agentDir, { anthropic: anthropicCredential() });
  const { fetchImpl, calls } = createFetchMock({
    [ANTHROPIC_URL]: () => jsonResponse(anthropicUsageBody()),
  });

  const report = await buildUsageReport({ agentDir, fetch: fetchImpl, nowMs: NOW_MS });

  assert.deepEqual(
    report.accounts.map((account) => [account.provider, account.status]),
    [["anthropic", "ok"]],
  );
  assert.equal(calls.length, 1);
});

test("reports not_configured for a provider without a stored OAuth credential", async (t) => {
  const { agentDir } = makeAgentFixture(t);
  writeAuthFile(agentDir, { anthropic: anthropicCredential() });
  const { fetchImpl, calls } = createFetchMock({});

  const report = await buildUsageReport({
    agentDir,
    providers: ["openai-codex"],
    fetch: fetchImpl,
    nowMs: NOW_MS,
  });

  assert.equal(report.accounts.length, 1);
  assert.equal(report.accounts[0].provider, "openai-codex");
  assert.equal(report.accounts[0].status, "not_configured");
  assert.deepEqual(report.accounts[0].windows, []);
  assert.equal(report.accounts[0].accountKey, null);
  assert.equal(calls.length, 0);
});

test("treats an API-key-only credential as not_configured without a request", async (t) => {
  const { agentDir } = makeAgentFixture(t);
  writeAuthFile(agentDir, { anthropic: { type: "api_key", key: "synthetic-api-key" } });
  const { fetchImpl, calls } = createFetchMock({});

  const report = await buildUsageReport({
    agentDir,
    providers: ["anthropic", "openai-codex"],
    fetch: fetchImpl,
    nowMs: NOW_MS,
  });

  assert.equal(report.accounts[0].status, "not_configured");
  assert.equal(report.accounts[1].status, "not_configured");
  assert.equal(calls.length, 0);
});

test("never reports a ChatGPT OAuth openai credential as Codex usage", async (t) => {
  const { agentDir } = makeAgentFixture(t);
  const openai = oauthCredential("synthetic-openai-access-token", {
    accountId: "synthetic-openai-account",
  });
  writeAuthFile(agentDir, { openai });
  const { fetchImpl, calls } = createFetchMock({
    [CODEX_URL]: () => jsonResponse(codexUsageBody()),
  });

  const unfiltered = await buildUsageReport({ agentDir, fetch: fetchImpl, nowMs: NOW_MS });
  assert.deepEqual(unfiltered.accounts, []);
  const codexOnly = await buildUsageReport({
    agentDir,
    providers: ["openai-codex"],
    fetch: fetchImpl,
    nowMs: NOW_MS,
  });
  assert.equal(codexOnly.accounts[0].status, "not_configured");
  assert.equal(codexOnly.accounts[0].accountKey, null);
  assert.equal(calls.length, 0);

  const codex = codexCredential();
  writeAuthFile(agentDir, { openai, "openai-codex": codex });
  const both = await buildUsageReport({ agentDir, fetch: fetchImpl, nowMs: NOW_MS });
  assert.deepEqual(
    both.accounts.map((account) => account.provider),
    ["openai-codex"],
  );
  assert.deepEqual(
    calls.map((call) => call.init.headers.Authorization),
    [`Bearer ${codex.access}`],
  );
});

test("reports expired credentials without any network call", async (t) => {
  const { agentDir } = makeAgentFixture(t);
  writeAuthFile(agentDir, {
    anthropic: anthropicCredential({ expires: NOW_MS - 1 }),
    "openai-codex": codexCredential({ expires: NOW_MS }),
  });
  const { fetchImpl, calls } = createFetchMock({});

  const report = await buildUsageReport({ agentDir, fetch: fetchImpl, nowMs: NOW_MS });

  for (const account of report.accounts) {
    assert.equal(account.status, "expired");
    assert.deepEqual(account.windows, []);
    assert.equal(account.observedAt, null);
    assert.equal(account.message, "Stored sign-in expired; sign in again.");
  }
  assert.equal(report.accounts[1].accountKey, `openai:chatgpt:${CODEX_ACCOUNT_ID}`);
  assert.equal(calls.length, 0);
});

test("reports unreadable or invalid auth.json as error, never not_configured", async (t) => {
  const invalidJson = makeAgentFixture(t, "tlh-usage-bad-json-");
  writeFileSync(invalidJson.authPath, '{"anthropic": ', "utf8");
  const unreadable = makeAgentFixture(t, "tlh-usage-dir-json-");
  mkdirSync(unreadable.authPath, { recursive: true });
  const { fetchImpl, calls } = createFetchMock({});

  for (const fixture of [invalidJson, unreadable]) {
    const report = await buildUsageReport({
      agentDir: fixture.agentDir,
      fetch: fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(report.accounts[0].status, "error");
    assert.equal(report.accounts[0].message, "Stored credential file could not be read.");
    assert.equal(report.accounts[1].status, "error");
  }
  assert.equal(calls.length, 0);
});

test("maps 401/403 to unauthenticated", async (t) => {
  for (const status of [401, 403]) {
    const { agentDir } = makeAgentFixture(t, `tlh-usage-${status}-`);
    writeAuthFile(agentDir, { anthropic: anthropicCredential() });
    const { fetchImpl } = createFetchMock({ [ANTHROPIC_URL]: () => emptyResponse(status) });

    const report = await buildUsageReport({
      agentDir,
      providers: ["anthropic"],
      fetch: fetchImpl,
      nowMs: NOW_MS,
    });

    assert.equal(report.accounts[0].status, "unauthenticated");
    assert.equal(report.accounts[0].message, "Stored sign-in was rejected; sign in again.");
    assert.deepEqual(report.accounts[0].windows, []);
  }
});

test("maps 429 to rate_limited with Retry-After seconds or an HTTP date", async (t) => {
  const cases = [
    { headers: { "retry-after": "120" }, expected: 120 },
    { headers: { "retry-after": "2026-05-19T19:02:00Z" }, expected: 120 },
    { headers: {}, expected: null },
  ];
  for (const { headers, expected } of cases) {
    const { agentDir } = makeAgentFixture(t, "tlh-usage-429-");
    writeAuthFile(agentDir, { anthropic: anthropicCredential() });
    const { fetchImpl } = createFetchMock({
      [ANTHROPIC_URL]: () => emptyResponse(429, headers),
    });

    const report = await buildUsageReport({
      agentDir,
      providers: ["anthropic"],
      fetch: fetchImpl,
      nowMs: NOW_MS,
    });

    assert.equal(report.accounts[0].status, "rate_limited");
    assert.equal(report.accounts[0].retryAfterSeconds, expected);
    assert.equal(report.accounts[0].message, "Usage endpoint rate limited; try again later.");
  }
});

test("reports malformed usage bodies as error", async (t) => {
  const bodies = ["not json", [], {}, { rate_limit: { primary_window: {} } }];
  for (const body of bodies) {
    const { agentDir } = makeAgentFixture(t, "tlh-usage-malformed-");
    writeAuthFile(agentDir, { "openai-codex": codexCredential() });
    const { fetchImpl } = createFetchMock({ [CODEX_URL]: () => jsonResponse(body) });

    const report = await buildUsageReport({
      agentDir,
      providers: ["openai-codex"],
      fetch: fetchImpl,
      nowMs: NOW_MS,
    });

    assert.equal(report.accounts[0].status, "error");
    assert.equal(report.accounts[0].message, "Subscription usage is unavailable.");
  }
});

test("maps Anthropic windows by key even when the body carries a different duration", async (t) => {
  const { agentDir } = makeAgentFixture(t, "tlh-usage-anthropic-keys-");
  writeAuthFile(agentDir, { anthropic: anthropicCredential() });
  const { fetchImpl } = createFetchMock({
    [ANTHROPIC_URL]: () =>
      jsonResponse({
        five_hour: { utilization: 10, limit_window_seconds: 604_800 },
        seven_day: { utilization: 5, limit_window_seconds: 18_000 },
      }),
  });

  const report = await buildUsageReport({
    agentDir,
    providers: ["anthropic"],
    fetch: fetchImpl,
    nowMs: NOW_MS,
  });

  assert.deepEqual(
    report.accounts[0].windows.map((window) => [window.kind, window.label]),
    [
      ["five-hour", "5-hour"],
      ["weekly", "weekly"],
    ],
  );
});

test("reports only recognized plan ids through an own-key lookup", async (t) => {
  const cases = [
    { plan: "plus", expected: { id: "plus", label: "Plus" } },
    { plan: "PRO", expected: { id: "pro", label: "Pro" } },
    { plan: "constructor", expected: null },
    { plan: "__proto__", expected: null },
    { plan: "platinum", expected: null },
  ];
  for (const { plan, expected } of cases) {
    const { agentDir } = makeAgentFixture(t, "tlh-usage-plan-");
    writeAuthFile(agentDir, { "openai-codex": codexCredential() });
    const { fetchImpl } = createFetchMock({
      [CODEX_URL]: () => jsonResponse({ ...codexUsageBody(), plan_type: plan }),
    });

    const report = await buildUsageReport({
      agentDir,
      providers: ["openai-codex"],
      fetch: fetchImpl,
      nowMs: NOW_MS,
    });

    assert.deepEqual(report.accounts[0].plan, expected, `plan_type ${plan}`);
    assertNoTokenMaterial(report);
  }
});

test("reports a Claude Max plan carried by the Anthropic credential", async (t) => {
  const { agentDir } = makeAgentFixture(t, "tlh-usage-anthropic-plan-");
  writeAuthFile(agentDir, { anthropic: anthropicCredential({ plan: "max" }) });
  const { fetchImpl } = createFetchMock({
    [ANTHROPIC_URL]: () => jsonResponse(anthropicUsageBody()),
  });

  const report = await buildUsageReport({
    agentDir,
    providers: ["anthropic"],
    fetch: fetchImpl,
    nowMs: NOW_MS,
  });

  assert.equal(report.accounts[0].status, "ok");
  assert.deepEqual(report.accounts[0].plan, { id: "max", label: "Max" });
  assert.match(formatUsageText(report), /Claude subscription Max/u);
});

test("drops an email containing a control character", async (t) => {
  const { agentDir } = makeAgentFixture(t, "tlh-usage-email-control-");
  const controlEmail = "synthetic\u0000\u0007@example.test";
  writeAuthFile(agentDir, { "openai-codex": codexCredential({ email: controlEmail }) });
  const { fetchImpl } = createFetchMock({ [CODEX_URL]: () => jsonResponse(codexUsageBody()) });

  const report = await buildUsageReport({
    agentDir,
    providers: ["openai-codex"],
    fetch: fetchImpl,
    nowMs: NOW_MS,
  });

  assert.equal(report.accounts[0].status, "ok");
  assert.equal(report.accounts[0].accountEmail, null);
  const textOutput = formatUsageText(report);
  assert.equal(textOutput.includes("\u0000"), false);
  assert.equal(textOutput.includes("\u0007"), false);
  assert.match(textOutput, /^OpenAI Codex Plus: 5-hour/mu);
});

test("omits the ChatGPT-Account-Id header when the account id is invalid", async (t) => {
  const cases = [
    { accountId: "bad id!", header: undefined },
    { accountId: "a".repeat(129), header: undefined },
    { accountId: "safe-account_01", header: "safe-account_01" },
  ];
  for (const { accountId, header } of cases) {
    const { agentDir } = makeAgentFixture(t, "tlh-usage-header-");
    writeAuthFile(agentDir, {
      "openai-codex": codexCredential({ accountId }),
    });
    const { fetchImpl, calls } = createFetchMock({
      [CODEX_URL]: () => jsonResponse(codexUsageBody()),
    });

    const report = await buildUsageReport({
      agentDir,
      providers: ["openai-codex"],
      fetch: fetchImpl,
      nowMs: NOW_MS,
    });

    assert.equal(report.accounts[0].status, "ok");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.headers["ChatGPT-Account-Id"], header, `account id ${accountId}`);
  }
});

test("validates account ids and emails before reporting them", async (t) => {
  const uuid = "11111111-2222-3333-4444-555555555555";
  const cases = [
    {
      provider: "anthropic",
      credential: anthropicCredential({ accountId: uuid }),
      url: ANTHROPIC_URL,
      body: anthropicUsageBody(),
      accountKey: `anthropic:account:${uuid}`,
      accountEmail: null,
    },
    {
      provider: "anthropic",
      credential: anthropicCredential({ accountId: "not-a-uuid" }),
      url: ANTHROPIC_URL,
      body: anthropicUsageBody(),
      accountKey: null,
      accountEmail: null,
    },
    {
      provider: "openai-codex",
      credential: codexCredential({ accountId: "bad id!" }),
      url: CODEX_URL,
      body: codexUsageBody(),
      accountKey: null,
      accountEmail: SYNTHETIC_EMAIL,
    },
    {
      provider: "openai-codex",
      credential: codexCredential({ accountId: "a".repeat(129) }),
      url: CODEX_URL,
      body: codexUsageBody(),
      accountKey: null,
      accountEmail: SYNTHETIC_EMAIL,
    },
    {
      provider: "openai-codex",
      credential: codexCredential({ accountId: "safe-account_01", email: "not an email" }),
      url: CODEX_URL,
      body: codexUsageBody(),
      accountKey: "openai:chatgpt:safe-account_01",
      accountEmail: null,
    },
    {
      provider: "openai-codex",
      credential: codexCredential({ email: `${"a".repeat(250)}@example.test` }),
      url: CODEX_URL,
      body: codexUsageBody(),
      accountKey: `openai:chatgpt:${CODEX_ACCOUNT_ID}`,
      accountEmail: null,
    },
  ];
  for (const testCase of cases) {
    const { agentDir } = makeAgentFixture(t, "tlh-usage-identity-");
    writeAuthFile(agentDir, { [testCase.provider]: testCase.credential });
    const { fetchImpl } = createFetchMock({ [testCase.url]: () => jsonResponse(testCase.body) });

    const report = await buildUsageReport({
      agentDir,
      providers: [testCase.provider],
      fetch: fetchImpl,
      nowMs: NOW_MS,
    });

    const account = report.accounts[0];
    assert.equal(account.status, "ok");
    assert.equal(account.accountKey, testCase.accountKey);
    assert.equal(account.accountEmail, testCase.accountEmail);
    assertNoTokenMaterial(report);
    assertNoTokenMaterial(formatUsageText(report));
  }
});

test("never repeats token material as account metadata", async (t) => {
  const { agentDir } = makeAgentFixture(t, "tlh-usage-token-metadata-");
  // A corrupt record that copies bearer material into metadata fields. The
  // account id below would pass the charset check and the email below would
  // pass the shape check, so redaction is what removes them.
  writeAuthFile(agentDir, {
    "openai-codex": {
      type: "oauth",
      access: CODEX_ACCESS_TOKEN,
      refresh: "metadata@example.test",
      expires: NOW_MS + 3_600_000,
      accountId: CODEX_ACCESS_TOKEN,
      email: "metadata@example.test",
      plan_type: "metadata@example.test",
    },
  });
  const { fetchImpl } = createFetchMock({
    [CODEX_URL]: () => jsonResponse({ rate_limit: { primary_window: { used_percent: 12 } } }),
  });

  const report = await buildUsageReport({
    agentDir,
    providers: ["openai-codex"],
    fetch: fetchImpl,
    nowMs: NOW_MS,
  });

  const account = report.accounts[0];
  assert.equal(account.status, "ok");
  assert.equal(account.accountKey, null);
  assert.equal(account.accountEmail, null);
  assert.equal(account.plan, null);
  assertNoTokenMaterial(report);
  assertNoTokenMaterial(formatUsageText(report));
  assert.equal(formatUsageText(report).includes("metadata@example.test"), false);
});

test("an out-of-range reset time stays per-window and never rejects the report", async (t) => {
  const { agentDir } = makeAgentFixture(t, "tlh-usage-range-");
  writeAuthFile(agentDir, {
    anthropic: anthropicCredential(),
    "openai-codex": codexCredential(),
  });
  const { fetchImpl } = createFetchMock({
    [ANTHROPIC_URL]: () => jsonResponse(anthropicUsageBody()),
    [CODEX_URL]: () =>
      jsonResponse({
        rate_limit: {
          primary_window: {
            used_percent: 5,
            limit_window_seconds: 18_000,
            resets_at: 1e30,
          },
          secondary_window: {
            used_percent: 6,
            limit_window_seconds: 604_800,
            reset_after_seconds: 1e30,
          },
        },
      }),
  });

  const report = await buildUsageReport({ agentDir, fetch: fetchImpl, nowMs: NOW_MS });

  assert.equal(report.accounts[0].status, "ok");
  assert.equal(report.accounts[1].status, "ok");
  assert.deepEqual(
    report.accounts[1].windows.map((window) => window.resetsAt),
    [null, null],
  );
});

test("a throwing provider body is contained to that provider", async (t) => {
  const { agentDir } = makeAgentFixture(t, "tlh-usage-boundary-");
  writeAuthFile(agentDir, {
    anthropic: anthropicCredential(),
    "openai-codex": codexCredential(),
  });
  const hostileBody = {};
  Object.defineProperty(hostileBody, "rate_limit", {
    enumerable: true,
    get() {
      throw new Error("hostile body");
    },
  });
  const { fetchImpl } = createFetchMock({
    [ANTHROPIC_URL]: () => jsonResponse(anthropicUsageBody()),
    [CODEX_URL]: () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => hostileBody,
    }),
  });

  const report = await buildUsageReport({ agentDir, fetch: fetchImpl, nowMs: NOW_MS });

  assert.equal(report.accounts[0].status, "ok");
  assert.equal(report.accounts[1].status, "error");
  assert.equal(report.accounts[1].message, "Subscription usage is unavailable.");
  assert.deepEqual(report.accounts[1].windows, []);
});

test("reports a malformed OAuth record as error without a request", async (t) => {
  const records = [
    { type: "oauth" },
    { type: "oauth", access: "", expires: NOW_MS + 3_600_000 },
    { type: "oauth", access: "synthetic-token", expires: "soon" },
    { type: "oauth", access: "synthetic-token", expires: null },
    { type: "oauth", access: "synthetic-token" },
    { type: "oauth", refresh: "synthetic-refresh", expires: NOW_MS + 3_600_000 },
  ];
  for (const record of records) {
    const { agentDir } = makeAgentFixture(t, "tlh-usage-malformed-record-");
    writeAuthFile(agentDir, { anthropic: record });
    const { fetchImpl, calls } = createFetchMock({});

    const report = await buildUsageReport({
      agentDir,
      providers: ["anthropic"],
      fetch: fetchImpl,
      nowMs: NOW_MS,
    });

    assert.equal(report.accounts[0].status, "error", JSON.stringify(record));
    assert.equal(report.accounts[0].message, "Stored sign-in record is invalid; sign in again.");
    assert.deepEqual(report.accounts[0].windows, []);
    assert.equal(calls.length, 0);
  }
});

test("handles a Codex response with a single window and no primary window", async (t) => {
  const { agentDir } = makeAgentFixture(t);
  writeAuthFile(agentDir, { "openai-codex": codexCredential() });
  const { fetchImpl } = createFetchMock({
    [CODEX_URL]: () =>
      jsonResponse({
        rate_limit: { secondary_window: { used_percent: 55, limit_window_seconds: 604_800 } },
      }),
  });

  const report = await buildUsageReport({
    agentDir,
    providers: ["openai-codex"],
    fetch: fetchImpl,
    nowMs: NOW_MS,
  });

  assert.equal(report.accounts[0].status, "ok");
  assert.deepEqual(report.accounts[0].windows, [
    { kind: "weekly", label: "weekly", usedPercent: 55, resetsAt: null },
  ]);
  assert.equal(report.accounts[0].plan, null);
});

test("derives the window kind from the window duration, not its position", async (t) => {
  const { agentDir } = makeAgentFixture(t);
  writeAuthFile(agentDir, { "openai-codex": codexCredential() });
  const { fetchImpl } = createFetchMock({
    [CODEX_URL]: () =>
      jsonResponse({
        rate_limit: {
          primary_window: { used_percent: 10, limit_window_seconds: 86_400 },
          secondary_window: { used_percent: 20, limit_window_seconds: 3_600 },
        },
      }),
  });

  const report = await buildUsageReport({
    agentDir,
    providers: ["openai-codex"],
    fetch: fetchImpl,
    nowMs: NOW_MS,
  });

  assert.deepEqual(
    report.accounts[0].windows.map((window) => [window.kind, window.label]),
    [
      ["daily", "daily"],
      ["custom", "custom"],
    ],
  );
});

test("reads the ChatGPT account id from JWT claims when the credential has none", async (t) => {
  const { agentDir } = makeAgentFixture(t);
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "jwt-account-0005" } };
  writeAuthFile(agentDir, {
    "openai-codex": oauthCredential(syntheticJwt(claims), { accountId: undefined }),
  });
  const { fetchImpl } = createFetchMock({ [CODEX_URL]: () => jsonResponse(codexUsageBody()) });

  const report = await buildUsageReport({
    agentDir,
    providers: ["openai-codex"],
    fetch: fetchImpl,
    nowMs: NOW_MS,
  });

  assert.equal(report.accounts[0].accountKey, "openai:chatgpt:jwt-account-0005");
});

test("aborts a slow request at the per-request timeout and reports error", async (t) => {
  const { agentDir } = makeAgentFixture(t);
  writeAuthFile(agentDir, { anthropic: anthropicCredential() });
  const fetchImpl = (input, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });

  const report = await buildUsageReport({
    agentDir,
    providers: ["anthropic"],
    fetch: fetchImpl,
    nowMs: NOW_MS,
    timeoutMs: 25,
  });

  assert.equal(report.accounts[0].status, "error");
});

test("never modifies the credential file", async (t) => {
  const { agentDir, authPath } = makeAgentFixture(t);
  writeAuthFile(agentDir, {
    anthropic: anthropicCredential(),
    "openai-codex": codexCredential(),
  });
  const before = {
    content: readFileSync(authPath, "utf8"),
    mode: statSync(authPath).mode,
    mtimeMs: statSync(authPath).mtimeMs,
    entries: readdirSync(agentDir).sort(),
  };
  const { fetchImpl } = createFetchMock({
    [ANTHROPIC_URL]: () => jsonResponse(anthropicUsageBody()),
    [CODEX_URL]: () => jsonResponse(codexUsageBody()),
  });

  await buildUsageReport({ agentDir, fetch: fetchImpl, nowMs: NOW_MS });

  assert.equal(readFileSync(authPath, "utf8"), before.content);
  assert.equal(statSync(authPath).mode, before.mode);
  assert.equal(statSync(authPath).mtimeMs, before.mtimeMs);
  assert.deepEqual(readdirSync(agentDir).sort(), before.entries);
});

test(
  "stored credential parse matches Pi's readStoredCredential contract",
  {
    skip:
      piReadStoredCredential === null
        ? "@earendil-works/pi-coding-agent is not resolvable in this checkout"
        : false,
  },
  async (t) => {
    const { agentDir, authPath } = makeAgentFixture(t);
    writeAuthFile(agentDir, {
      "openai-codex": codexCredential({ email: SYNTHETIC_EMAIL }),
      anthropic: anthropicCredential(),
    });
    const read = readStoredUsageCredential(agentDir, "openai-codex");
    assert.equal(read.status, "ok");
    const piCredential = piReadStoredCredential("openai-codex", authPath);
    assert.ok(piCredential, "Pi's reader must return the stored credential");

    assert.equal(read.credential.access, piCredential.access);
    assert.equal(read.credential.expiresAtMs, piCredential.expires);
    assert.equal(read.credential.accountId, piCredential.accountId);
    assert.equal(read.credential.email, piCredential.email);

    const apiKeyRead = readStoredUsageCredential(agentDir, "anthropic");
    assert.equal(apiKeyRead.status, "ok");
    assert.equal(
      apiKeyRead.credential.access,
      piReadStoredCredential("anthropic", authPath).access,
    );
  },
);

test("cli prints JSON and human-readable summaries with exit 0", (t) => {
  const { agentDir } = makeAgentFixture(t, "tlh-usage-cli-");

  const json = spawnSync(process.execPath, [usageScript, "--agent-dir", agentDir, "--json"], {
    encoding: "utf8",
  });
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.schemaVersion, 1);
  assert.deepEqual(report.accounts, []);

  const text = spawnSync(process.execPath, [usageScript, "--agent-dir", agentDir], {
    encoding: "utf8",
  });
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout, "No stored subscription sign-ins found.\n");

  const filtered = spawnSync(
    process.execPath,
    [usageScript, "--agent-dir", agentDir, "--provider", "openai-codex", "--json"],
    { encoding: "utf8" },
  );
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.deepEqual(
    JSON.parse(filtered.stdout).accounts.map((account) => account.status),
    ["not_configured"],
  );
});

test("cli rejects a repeated --agent-dir", (t) => {
  const { root, agentDir } = makeAgentFixture(t, "tlh-usage-cli-dup-");
  const otherAgentDir = join(root, "other-agent");
  mkdirSync(otherAgentDir, { recursive: true });

  const result = spawnSync(
    process.execPath,
    [usageScript, "--agent-dir", agentDir, "--agent-dir", otherAgentDir, "--json"],
    { encoding: "utf8" },
  );

  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /--agent-dir may only be given once/u);
  assert.match(result.stderr, /Usage: tlh usage/u);
});

test("cli exits non-zero with usage text only for bad arguments", (t) => {
  const { agentDir } = makeAgentFixture(t, "tlh-usage-cli-bad-");

  const badProvider = spawnSync(
    process.execPath,
    [usageScript, "--agent-dir", agentDir, "--provider", "gemini"],
    { encoding: "utf8" },
  );
  assert.equal(badProvider.status, 2);
  assert.equal(badProvider.stdout, "");
  assert.match(badProvider.stderr, /Unknown provider/u);
  assert.match(badProvider.stderr, /Usage: tlh usage/u);

  const missingAgentDir = spawnSync(process.execPath, [usageScript, "--json"], {
    encoding: "utf8",
  });
  assert.equal(missingAgentDir.status, 2);
  assert.match(missingAgentDir.stderr, /--agent-dir is required/u);
});
