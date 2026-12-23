import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  convertAdapterLayers,
  convertGlobalAdapterConfig,
  parseLoose,
} from "../scripts/lib/native-mcp-convert.mjs";

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "tlh-native-mcp-"));
  const agentDir = join(root, "agent");
  const homeDir = join(root, "home");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(homeDir, ".config", "mcp"), { recursive: true });
  const paths = {
    shared: join(homeDir, ".config", "mcp", "mcp.json"),
    agent: join(agentDir, "mcp.json"),
    adapter: join(agentDir, "mcp-adapter.json"),
  };
  for (const [key, content] of Object.entries(files)) {
    writeFileSync(paths[key], typeof content === "string" ? content : JSON.stringify(content));
  }
  return { root, agentDir, homeDir, paths };
}

function run(files, adapterFormat = "v5", env = {}) {
  const fx = fixture(files);
  try {
    return convertGlobalAdapterConfig({
      agentDir: fx.agentDir,
      homeDir: fx.homeDir,
      adapterFormat,
      env,
    });
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
}

function servers(files, adapterFormat = "v5") {
  const result = run(files, adapterFormat);
  assert.equal(result.kind, "converted");
  return { ...result, servers: JSON.parse(result.text).mcpServers };
}

const sh = (extra = {}) => ({ command: "node", ...extra });
const http = (extra = {}) => ({ url: "https://example.test/mcp", ...extra });

test("unknown adapter format and exclusive mode skip", () => {
  assert.deepEqual(run({ agent: { mcpServers: {} } }, "unknown"), {
    kind: "skip",
    reason: "unknown-adapter-format",
  });
  assert.deepEqual(
    run({ agent: { mcpServers: {} } }, "v5", { PI_MCP_CONFIG_MODE: " Exclusive " }),
    {
      kind: "skip",
      reason: "exclusive-config-mode",
    },
  );
});

test("aliased config files and unreadable native config skip", () => {
  const fx = fixture({ agent: { mcpServers: { a: sh() } } });
  try {
    rmSync(fx.paths.shared, { force: true });
    symlinkSync(fx.paths.agent, fx.paths.shared);
    const args = { agentDir: fx.agentDir, homeDir: fx.homeDir, adapterFormat: "v5", env: {} };
    assert.equal(convertGlobalAdapterConfig(args).reason, "aliased-config-files");
    rmSync(fx.paths.shared);
    writeFileSync(fx.paths.agent, "{ not json");
    assert.equal(convertGlobalAdapterConfig(args).reason, "unreadable-native-config");
    writeFileSync(fx.paths.agent, '{"mcpServers":{}}');
    writeFileSync(fx.paths.shared, "{ broken");
    assert.equal(convertGlobalAdapterConfig(args).report.unreadableLayers, 1);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("v5: native-only servers stay byte-for-byte, overridden ones are rewritten", () => {
  const verbatim = '{ "command":"node",   "args": ["a"] ,"exposure":"direct" }';
  const text = `{\n\t"$schema": "x",\n\t"autoEnableCodemode": false,\n\t"mcpServers": {\n\t\t"keep": ${verbatim},\n\t\t"over": {"command":"node","exposure":"direct"}\n\t}\n}\n`;
  const r = servers({
    agent: text,
    adapter: { mcpServers: { over: { directTools: "search" }, fresh: sh({ disabled: true }) } },
  });
  assert.ok(r.text.includes(verbatim), "verbatim entry text preserved");
  assert.equal(JSON.parse(r.text).$schema, "x");
  assert.equal(JSON.parse(r.text).autoEnableCodemode, false);
  assert.equal(r.servers.over.exposure, "deferred");
  assert.equal(r.servers.fresh.enabled, false);
  assert.equal(r.report.serversKeptVerbatim, 1);
  assert.equal(r.report.serversConverted, 2);
});

test("v5: adapter-only keys dropped and reported by key; import kinds listed without reading files", () => {
  const r = servers({
    agent: { mcpServers: { a: sh() }, settings: { toolPrefix: "x" }, claudePlugins: {} },
    shared: { mcpServers: {}, imports: ["cursor", "weird-kind", "cursor"] },
  });
  const out = JSON.parse(r.text);
  for (const key of ["settings", "imports", "claudePlugins", "mcp-servers"])
    assert.equal(out[key], undefined);
  assert.deepEqual(r.report.adapterOnlyTopLevelKeys, ["settings", "imports", "claudePlugins"]);
  assert.deepEqual(r.report.importKinds, ["cursor", "other"]);
});

test("pre-v5: every adapter-format entry is rewritten; native-shaped entries are kept", () => {
  const r = servers(
    {
      agent: {
        mcpServers: {
          legacy: sh({ requestTimeoutMs: 1500 }),
          already: { command: "node", exposure: "direct" },
        },
        imports: ["codex"],
      },
      shared: { "mcp-servers": { fromShared: http({ headers: { X: "${TOKEN}" } }) } },
    },
    "pre-v5",
  );
  assert.equal(r.servers.legacy.timeout, 1.5);
  assert.equal(r.servers.already.exposure, "direct");
  assert.equal(r.servers.fromShared.headers.X, "${TOKEN}");
  assert.equal(r.report.serversKeptVerbatim, 1);
  assert.equal(r.report.serversConverted, 2);
  assert.deepEqual(r.report.importKinds, ["codex"]);
});

test("pre-v5 conversion is idempotent (also v5)", () => {
  const files = {
    agent: {
      mcpServers: {
        a: sh({ env: { K: "$env:V" }, includeTools: ["x"], directTools: ["x"] }),
      },
    },
  };
  const first = run(files, "pre-v5");
  const second = run({ agent: first.text }, "pre-v5");
  assert.equal(second.text, first.text);
  assert.equal(second.changed, false);
  const third = run({ agent: first.text }, "v5");
  assert.equal(third.text, first.text);
});

test("precedence: shared < agent native < mcp-adapter.json, shallow per field", () => {
  const r = servers({
    shared: { mcpServers: { s: sh({ args: ["shared"], env: { A: "1" } }) } },
    agent: { mcpServers: { s: { command: "node", env: { B: "2" } } } },
    adapter: { mcpServers: { s: { requestTimeoutMs: 2000 } } },
  });
  assert.deepEqual(r.servers.s.env, { B: "2" });
  assert.deepEqual(r.servers.s.args, ["shared"]);
  assert.equal(r.servers.s.timeout, 2);
});

test("URL change drops inherited URL-bound credentials; same URL keeps them", () => {
  const base = http({ headers: { Authorization: "Bearer x" }, oauth: { clientId: "id" } });
  const changed = servers({
    shared: { mcpServers: { s: base } },
    adapter: { mcpServers: { s: { url: "https://other.test/mcp" } } },
  });
  assert.equal(changed.servers.s.url, "https://other.test/mcp");
  assert.equal(changed.servers.s.headers, undefined);
  assert.equal(changed.servers.s.oauth, undefined);
  assert.equal(changed.report.serversNeedingOAuthSignIn, 1);
  const same = servers({
    shared: { mcpServers: { s: base } },
    adapter: { mcpServers: { s: { url: base.url, requestTimeoutMs: 1000 } } },
  });
  assert.equal(same.servers.s.headers.Authorization, "Bearer x");
  assert.equal(same.report.serversNeedingOAuthSignIn, 0);
});

test("switching transport clears the other transport's fields", () => {
  const r = servers({
    shared: { mcpServers: { s: sh({ args: ["a"], env: { A: "1" } }) } },
    adapter: { mcpServers: { s: http() } },
  });
  assert.equal(r.servers.s.command, undefined);
  assert.equal(r.servers.s.env, undefined);
  assert.equal(r.servers.s.url, "https://example.test/mcp");
});

test("exposure mapping: disabled, directTools, timeout, protocol", () => {
  const r = servers({
    agent: { mcpServers: {} },
    adapter: {
      mcpServers: {
        d: sh({ disabled: true }),
        direct: sh({ directTools: true }),
        search: sh({ directTools: "search" }),
        list: sh({ directTools: ["alpha"] }),
        proto: sh({ protocolVersion: "2026-07-28" }),
        legacy: sh({ protocolVersion: "legacy", requestTimeoutMs: -1 }),
      },
    },
  });
  assert.equal(r.servers.d.enabled, false);
  assert.equal(r.servers.direct.exposure, "direct");
  assert.equal(r.servers.search.exposure, "deferred");
  assert.deepEqual(r.servers.list.toolExposure, { alpha: "direct" });
  assert.equal(r.servers.proto.protocol, "2026-07-28");
  assert.equal(r.servers.legacy.protocol, undefined);
  assert.equal(r.report.droppedFields.protocolVersion, 1);
  assert.equal(r.report.droppedFields.requestTimeoutMs, 1);
});

test("excludeTools -> hidden with alias/prefix expansion; unsupported shapes disable the server", () => {
  const r = servers({
    adapter: {
      mcpServers: {
        ex: sh({ excludeTools: ["danger", "ex_other", "pre*"] }),
        q: sh({ excludeTools: ["a?b"] }),
        lead: sh({ excludeTools: ["*suffix"] }),
      },
    },
  });
  const te = r.servers.ex.toolExposure;
  assert.equal(te.danger, "hidden");
  assert.equal(te.other, "hidden");
  assert.equal(te.ex_other, "hidden");
  assert.equal(te["pre*"], "hidden");
  assert.equal(r.servers.ex.enabled, undefined);
  assert.equal(r.servers.q.enabled, false);
  assert.equal(r.servers.lead.enabled, false);
  assert.equal(r.report.serversDisabledForSafety, 2);
  assert.equal(r.report.disabledForSafetyByReason.excludeTools, 2);
});

test("includeTools -> hidden catch-all last, exclude wins", () => {
  const r = servers({
    adapter: {
      mcpServers: { s: sh({ directTools: true, includeTools: ["a", "b*"], excludeTools: ["b2"] }) },
    },
  });
  const te = r.servers.s.toolExposure;
  assert.equal(te.a, "direct");
  assert.equal(te.b2, "hidden");
  assert.equal(te["b*"], "direct");
  const keys = Object.keys(te);
  assert.equal(keys.at(-1), "*");
  assert.equal(te["*"], "hidden");
  assert.ok(keys.indexOf("b2") < keys.indexOf("b*"));
});

test("approveTools gates disable the server; false/[] do not; settings.approveTools applies", () => {
  const r = servers({
    adapter: {
      mcpServers: {
        a: sh({ approveTools: true }),
        b: sh({ approveTools: ["x"] }),
        c: sh({ approveTools: "destructive" }),
        d: sh({ approveTools: false }),
        e: sh({ approveTools: [] }),
      },
    },
  });
  for (const k of ["a", "b", "c"]) assert.equal(r.servers[k].enabled, false);
  for (const k of ["d", "e"]) assert.equal(r.servers[k].enabled, undefined);
  assert.equal(r.report.disabledForSafetyByReason.approveTools, 3);

  const s = servers({
    agent: { mcpServers: { native: { command: "node" } } },
    shared: {
      settings: { approveTools: true },
      mcpServers: { x: sh(), y: sh({ approveTools: false }) },
    },
  });
  assert.equal(s.servers.x.enabled, false);
  assert.equal(s.servers.y.enabled, undefined);
  assert.equal(s.servers.native.enabled, false, "never widen: native-only server is gated too");
  assert.equal(s.report.settingsApproveToolsApplied, true);
});

test("auth forms", () => {
  const r = servers({
    adapter: {
      mcpServers: {
        o: http({ auth: "oauth" }),
        f: http({ auth: false, headers: { A: "b" } }),
        p: http({ auth: { provider: "prov" } }),
        bt: http({ auth: "bearer", bearerToken: "tok-${KEY}" }),
        be: http({ auth: "bearer", bearerTokenEnv: "MY_TOKEN" }),
        cmd: http({ auth: "bearer", bearerToken: "!gh auth token" }),
        badenv: http({ auth: "bearer", bearerTokenEnv: "my-token" }),
        conflict: http({ auth: "bearer", bearerToken: "t", headers: { authorization: "x" } }),
        store: http({ auth: "bearer", bearerTokenStore: "s", bearerToken: "t" }),
      },
    },
  });
  assert.equal(r.servers.o.auth, undefined);
  assert.equal(r.servers.f.auth, undefined);
  assert.deepEqual(r.servers.p.auth, { provider: "prov" });
  assert.equal(r.servers.bt.headers.Authorization, "Bearer tok-${KEY}");
  assert.equal(r.servers.be.headers.Authorization, "Bearer ${MY_TOKEN}");
  for (const k of ["cmd", "badenv", "conflict"]) assert.equal(r.servers[k], undefined);
  assert.equal(r.report.omittedByReason["inexpressible-bearer"], 3);
  assert.equal(r.servers.store.headers.Authorization, "Bearer t");
  assert.equal(r.report.droppedFields.bearerTokenStore, 1);
});

test("project scope omits provider auth servers (seam)", () => {
  const layers = [
    {
      id: "p",
      format: "adapter",
      value: { mcpServers: { a: http({ auth: { provider: "x" } }), b: sh() } },
    },
  ];
  const r = convertAdapterLayers({ layers, scope: "project" });
  const out = JSON.parse(r.text).mcpServers;
  assert.equal(out.a, undefined);
  assert.ok(out.b);
  assert.equal(r.report.omittedByReason["provider-auth-in-project"], 1);
});

test("dropped fields and omitted transports are reported", () => {
  const r = servers({
    adapter: {
      mcpServers: {
        a: http({
          requestHeadersCommand: "x",
          caFile: "f",
          httpTransport: "streamable-http",
          lifecycle: "lazy",
          idleTimeout: 5,
          toolPrefix: "none",
          searchKeywords: ["k"],
          exposeResources: false,
          tasks: {},
          trace: true,
          debug: true,
          custom: 1,
        }),
        b: sh({ inheritEnv: true }),
        sock: { socket: "/tmp/s" },
        sse: http({ type: "sse" }),
        sse2: http({ httpTransport: "sse" }),
      },
    },
  });
  assert.deepEqual(Object.keys(r.servers).sort(), ["a", "b"]);
  for (const f of [
    "requestHeadersCommand",
    "caFile",
    "httpTransport",
    "lifecycle",
    "idleTimeout",
    "toolPrefix",
    "searchKeywords",
    "exposeResources",
    "tasks",
    "trace",
    "debug",
    "other",
  ]) {
    assert.equal(r.report.droppedFields[f], 1, f);
  }
  assert.equal(r.report.droppedFields.inheritEnv, 1);
  assert.equal(r.report.omittedByReason["socket-transport"], 1);
  assert.equal(r.report.omittedByReason["sse-transport"], 2);
});

test("oauth subfields are mapped or dropped", () => {
  const r = servers({
    adapter: {
      mcpServers: {
        a: http({
          oauth: {
            clientId: "id",
            clientSecret: "$env:SECRET",
            scope: "s",
            redirectUri: "http://127.0.0.1:{port}/cb",
            clientMetadataUrl: "https://x.test/m",
            grantType: "authorization_code",
          },
        }),
        cc: http({ oauth: { grantType: "client_credentials" } }),
      },
    },
  });
  assert.deepEqual(r.servers.a.oauth, {
    clientId: "id",
    clientSecret: "${SECRET}",
    scope: "s",
    callbackUrl: "http://127.0.0.1/cb",
  });
  assert.equal(r.report.droppedFields["oauth.clientMetadataUrl"], 1);
  assert.equal(r.servers.cc, undefined);
  assert.equal(r.report.omittedByReason["unsupported-oauth-grant"], 1);
});

test("interpolation: env/headers/clientSecret convert exactly, elsewhere server is omitted", () => {
  const r = servers({
    adapter: {
      mcpServers: {
        ok: sh({
          env: {
            A: "${X}",
            B: "$env:Y",
            C: "{env:Z}",
            D: "pre-${X}-post",
            E: "!echo hi",
            F: "!!literal ${X}",
            G: "cost $5 $$",
          },
        }),
        hdr: http({ headers: { H: "Bearer ${T}" } }),
        defaulted: sh({ env: { A: "${X:-d}" } }),
        badname: sh({ env: { A: "${1X}" } }),
        args: sh({ args: ["--k", "${K}"] }),
        url: { url: "https://${HOST}/mcp" },
        cwd: sh({ cwd: "$env:HOME" }),
      },
    },
  });
  assert.deepEqual(r.servers.ok.env, {
    A: "${X}",
    B: "${Y}",
    C: "${Z}",
    D: "pre-${X}-post",
    E: "!echo hi",
    F: "$!literal ${X}",
    G: "cost $$5 $$$$",
  });
  assert.equal(r.servers.hdr.headers.H, "Bearer ${T}");
  assert.deepEqual(Object.keys(r.servers).sort(), ["hdr", "ok"]);
  assert.equal(r.report.omittedByReason["inexpressible-interpolation"], 2);
  assert.equal(r.report.omittedByReason["interpolated-field"], 3);
});

test("names Pi rejects or that collide after -/_ normalization are omitted", () => {
  const r = servers({
    agent: { mcpServers: { "my-srv": { command: "node" } } },
    adapter: {
      mcpServers: {
        my_srv: sh(),
        "bad name": sh(),
        "a-b": sh(),
        a_b: sh(),
        fine: sh(),
      },
    },
  });
  assert.deepEqual(Object.keys(r.servers).sort(), ["fine", "my-srv"]);
  assert.equal(r.report.omittedByReason["invalid-name"], 1);
  assert.equal(r.report.omittedByReason["namespace-collision"], 3);
});

test("OAuth sign-in count covers enabled HTTP servers without auth or Authorization", () => {
  const r = servers({
    adapter: {
      mcpServers: {
        a: http(),
        b: http({ headers: { Authorization: "x" } }),
        c: http({ disabled: true }),
        d: sh(),
        e: http({ auth: { provider: "p" } }),
      },
    },
  });
  assert.equal(r.report.serversNeedingOAuthSignIn, 1);
});

test("report never contains names, URLs, values or secrets", () => {
  const r = run({
    agent: { mcpServers: { "secret-name-1": { command: "node" } }, settings: { x: 1 } },
    adapter: {
      mcpServers: {
        "secret-name-2": http({
          url: "https://host-secret.test/x",
          lifecycle: "lazy",
          headers: { A: "val-secret" },
        }),
        "secret-name-3": sh({ approveTools: true, env: { K: "${V:-val-secret}" } }),
        "secret-name-4": sh({ excludeTools: ["tool-secret?"], unknownKeySecret: 1 }),
      },
    },
    shared: { imports: ["cursor", "name-secret-kind"] },
  });
  const text = JSON.stringify(r.report);
  for (const needle of ["secret", "host-", "val-"]) assert.ok(!text.includes(needle), needle);
  assert.deepEqual(Object.keys(r.report).sort(), [
    "adapterOnlyTopLevelKeys",
    "disabledForSafetyByReason",
    "droppedFields",
    "importKinds",
    "omittedByReason",
    "serversConverted",
    "serversDisabledForSafety",
    "serversKeptVerbatim",
    "serversNeedingOAuthSignIn",
    "serversOmitted",
    "settingsApproveToolsApplied",
    "unreadableLayers",
  ]);
});

test("missing files produce an empty native config", () => {
  const r = run({}, "v5");
  assert.equal(r.kind, "converted");
  assert.deepEqual(JSON.parse(r.text), { mcpServers: {} });
});

test("literalEnv: env values are escaped, never interpreted", () => {
  const r = servers({
    adapter: {
      mcpServers: {
        s: sh({ literalEnv: true, env: { A: "${X}", B: "!touch /tmp/pwn", C: "a$b" } }),
      },
    },
  });
  assert.deepEqual(r.servers.s.env, { A: "$${X}", B: "$!touch /tmp/pwn", C: "a$$b" });
});

test("inheritEnv: false disables the server; true is dropped and reported", () => {
  const r = servers({
    adapter: { mcpServers: { off: sh({ inheritEnv: false }), on: sh({ inheritEnv: true }) } },
  });
  assert.equal(r.servers.off.enabled, false);
  assert.equal(r.servers.on.enabled, undefined);
  assert.equal(r.report.disabledForSafetyByReason.inheritEnv, 1);
  assert.equal(r.report.droppedFields.inheritEnv, 2);
});

test("v5 rerun with the shared layer present is a no-op", () => {
  const shared = { mcpServers: { s: sh({ includeTools: ["x"], directTools: ["x"] }) } };
  const first = run({ shared });
  assert.deepEqual(JSON.parse(first.text).mcpServers.s.toolExposure, {
    x: "direct",
    "*": "hidden",
  });
  const second = run({ shared, agent: first.text });
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);
});

test("v5 rerun with an mcp-adapter.json overlay is a no-op", () => {
  const files = {
    shared: { mcpServers: { s: sh() } },
    adapter: {
      mcpServers: { s: { includeTools: ["x"], directTools: ["x"], excludeTools: ["y"] } },
    },
  };
  const first = run(files);
  const second = run({ ...files, agent: first.text });
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);
});

test("pre-v5 native-looking entries convert adapter secret syntax", () => {
  const r = servers(
    { agent: { mcpServers: { s: sh({ timeout: 5, env: { A: "!!x", B: "$HOME" } }) } } },
    "pre-v5",
  );
  assert.deepEqual(r.servers.s.env, { A: "$!x", B: "$$HOME" });
  assert.equal(r.servers.s.timeout, 5);
  assert.equal(r.report.serversKeptVerbatim, 0);
});

test("empty or whitespace-only layer files are treated as absent", () => {
  for (const content of ["", "  \n"]) {
    const r = run({ agent: content, shared: content, adapter: content });
    assert.equal(r.kind, "converted");
    assert.equal(r.report.unreadableLayers, 0);
  }
});

test("convertAdapterLayers never surfaces parser messages", () => {
  const secret = "hunter2-secret";
  const result = convertAdapterLayers({
    layers: [],
    target: { layerId: "t", text: `{"token": "${secret}" oops` },
    scope: "global",
  });
  assert.deepEqual(result, { skip: "unreadable-native-config" });
});

test("over-cap excludeTools names become an over-approximating hidden pattern", () => {
  const r = servers({
    adapter: {
      mcpServers: {
        s: sh({
          directTools: ["get_pull_request_review_comments", "other"],
          includeTools: ["get_pull_request_review_comments", "pr*", "other"],
          excludeTools: ["get_pull_request_review_comments", "pre*"],
        }),
      },
    },
  });
  const te = r.servers.s.toolExposure;
  assert.equal(r.servers.s.enabled, undefined);
  assert.equal(te["get*pull*request*review*comments"], "hidden");
  assert.equal(te.get_pull_request_review_comments, undefined);
  assert.equal(te.other, "direct");
  const keys = Object.keys(te);
  const patterns = keys.filter((k) => k.includes("*"));
  assert.equal(patterns[0].startsWith("get*") || patterns[0] === "pre*", true);
  assert.equal(keys.at(-1), "*");
  assert.equal(r.report.droppedFields["excludeTools-approximated"], 1);
  assert.equal(r.report.serversDisabledForSafety, 0);
});

test("URL change drops bearer credentials and provider auth but keeps oauth: false", () => {
  const r = servers({
    shared: {
      mcpServers: {
        a: http({ auth: "bearer", bearerToken: "t", bearerTokenEnv: "T", oauth: false }),
        b: http({ auth: { provider: "p" } }),
        c: http({ auth: "bearer", bearerTokenEnv: "T" }),
      },
    },
    adapter: {
      mcpServers: {
        a: { url: "https://other.test/a" },
        b: { url: "https://other.test/b" },
        c: { url: "https://other.test/c" },
      },
    },
  });
  assert.equal(r.servers.a.headers, undefined);
  assert.equal(r.servers.b.auth, undefined);
  assert.equal(r.servers.c.headers, undefined);
  assert.equal(r.report.serversNeedingOAuthSignIn, 3);
  // oauth: false survives the merge (the adapter keeps it); nothing native to write for it.
  assert.equal(r.servers.a.oauth, undefined);
});

test("HTTP to stdio override clears headers and auth", () => {
  const r = servers({
    shared: { mcpServers: { s: http({ headers: { X: "1" }, auth: { provider: "p" } }) } },
    adapter: { mcpServers: { s: sh() } },
  });
  assert.equal(r.servers.s.command, "node");
  assert.equal(r.servers.s.headers, undefined);
  assert.equal(r.servers.s.auth, undefined);
  assert.equal(r.servers.s.url, undefined);
});

test("pre-v5 ignores mcp-adapter.json", () => {
  const r = servers(
    {
      agent: { mcpServers: { s: sh() } },
      adapter: { mcpServers: { s: { disabled: true }, extra: sh() } },
    },
    "pre-v5",
  );
  assert.deepEqual(Object.keys(r.servers), ["s"]);
  assert.equal(r.servers.s.enabled, undefined);
});

test("mcp-adapter.json settings.approveTools: false overrides shared true", () => {
  const r = servers({
    shared: { settings: { approveTools: true }, mcpServers: { s: sh() } },
    adapter: { settings: { approveTools: false } },
  });
  assert.equal(r.servers.s.enabled, undefined);
  assert.equal(r.report.settingsApproveToolsApplied, false);
});

test("native hidden exposure touched by another layer becomes enabled: false", () => {
  const r = servers({
    agent: { mcpServers: { s: { command: "node", exposure: "hidden" } } },
    adapter: { mcpServers: { s: { requestTimeoutMs: 2000 } } },
  });
  assert.equal(r.servers.s.enabled, false);
  assert.equal(r.servers.s.timeout, 2);
});

test("inexpressible includeTools entries are dropped and reported", () => {
  const r = servers({ adapter: { mcpServers: { s: sh({ includeTools: ["a?b", "ok"] }) } } });
  assert.deepEqual(r.servers.s.toolExposure, { ok: "codemode", "*": "hidden" });
  assert.equal(r.report.droppedFields.includeTools, 1);
});

test("parseLoose keeps string contents intact while stripping trailing commas", () => {
  const cases = [
    '{"a":"x,}y","b":["p,]q"]}',
    '{"k,}":1,"j,]":[2]}',
    '{"a":"say \\",}\\" now,]"}',
    '{"a":"back\\\\",\n"b":"s,}"}',
    '{"a":"http://x,}/* not a comment */ // nor this,]"}',
  ];
  for (const text of cases) assert.deepEqual(parseLoose(text), JSON.parse(text), text);
});

test("parseLoose still removes real JSONC trailing commas and comments", () => {
  assert.deepEqual(parseLoose('{"a":[1,2,],"b":{"c":"d,}",},}'), { a: [1, 2], b: { c: "d,}" } });
  assert.deepEqual(parseLoose('{"a":[1, /* c */ ],\n"b":2, // note\n}'), { a: [1], b: 2 });
});
