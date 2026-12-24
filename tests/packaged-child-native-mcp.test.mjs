import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { TLH_PINNED_PI_VERSION } from "./support/bundled-pins.mjs";
import { buildPiArgs } from "../extensions/subagents/src/runs/shared/pi-args.js";

// Go/no-go gate for Pi-native MCP: a restricted child (explicit --tools allowlist plus
// `codemode`; TLH appends the `mcp__*` and MCP resource entries) must reach MCP servers through the real pinned Pi runtime. Every
// assertion is derived from Pi's `--mode json` / `--mode rpc` event stream or from what the
// fixture server processes themselves observed; the model is a deterministic faux provider.
const testsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(testsDir, "..");
const supportDir = join(testsDir, "support");
const fixtureServerPath = join(supportDir, "packaged-child-native-mcp-fixture.mjs");
const fauxProviderPath = join(supportDir, "packaged-child-native-mcp-faux-provider.mjs");
const piBinPath = join(
  repoRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "pi.cmd" : "pi",
);

// The restricted child's `--tools` value comes from TLH's real child argv builder for an agent
// that declares `read, codemode`, so this gate covers the argv TLH actually emits.
// The ambient environment may carry a stale adapter sentinel; the argv builder must not add one.
const ambientAdapterSentinel = process.env.MCP_DIRECT_TOOLS;
delete process.env.MCP_DIRECT_TOOLS;
const builtChild = buildPiArgs({
  baseArgs: ["-p"],
  task: "go",
  sessionEnabled: false,
  inheritProjectContext: false,
  inheritSkills: false,
  supervisorBridge: false,
  tools: ["read", "codemode"],
});
if (ambientAdapterSentinel !== undefined) process.env.MCP_DIRECT_TOOLS = ambientAdapterSentinel;
const builtChildArgs = builtChild.args;
const RESTRICTED_TOOLS = builtChildArgs[builtChildArgs.indexOf("--tools") + 1];

function isolatedEnv(root, extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.startsWith("PI_") ||
      key.startsWith("TLH_") ||
      /(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i.test(key)
    ) {
      continue;
    }
    env[key] = value;
  }
  return {
    ...env,
    HOME: join(root, "home"),
    USERPROFILE: join(root, "home"),
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    TLH_SKIP_TELEMETRY: "1",
    TLH_SKIP_UPDATE_CHECK: "1",
    TMPDIR: join(root, "tmp"),
    FAUX_REQUEST_LOG: join(root, "requests.log"),
    ...extra,
  };
}

/** Creates a temp profile with five fixture servers: `cm` (codemode), `def` (deferred), `dir` (direct), `hid` (hidden), and `res` (codemode, with resources). */
function createProfile() {
  const root = mkdtempSync(join(tmpdir(), "tlh-native-mcp-child-"));
  for (const dir of ["agent", "workspace", "home", "tmp"]) mkdirSync(join(root, dir));
  const logPath = join(root, "fixture.log");
  const server = (name, exposure, extraEnv = {}) => ({
    command: process.execPath,
    args: [fixtureServerPath],
    env: { FIXTURE_NAME: name, FIXTURE_LOG: logPath, ...extraEnv },
    exposure,
  });
  writeFileSync(
    join(root, "agent", "mcp.json"),
    `${JSON.stringify({
      mcpServers: {
        cm: server("cm", "codemode"),
        def: server("def", "deferred"),
        dir: server("dir", "direct"),
        hid: server("hid", "hidden"),
        res: server("res", "codemode", { FIXTURE_RESOURCES: "1" }),
      },
    })}\n`,
  );
  const readLog = () =>
    existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const requestLogPath = join(root, "requests.log");
  const readRequests = () =>
    existsSync(requestLogPath)
      ? readFileSync(requestLogPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  return { root, cwd: join(root, "workspace"), readLog, readRequests, spawned: [] };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

async function waitFor(predicate, description, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${description}`);
}

/** Spawns the real pinned `pi` with the faux model and collects its JSONL event stream. */
function startPi(profile, { mode, tools, steps }) {
  const stepsPath = join(profile.root, "steps.json");
  writeFileSync(stepsPath, JSON.stringify(steps));
  const args = [
    ...(mode === "json" ? ["-p", "--mode", "json"] : ["--mode", "rpc"]),
    "--no-session",
    "--extension",
    fauxProviderPath,
    "--model",
    "faux/child",
    "--tools",
    tools,
    ...(mode === "json" ? ["go"] : []),
  ];
  const child = spawn(piBinPath, args, {
    cwd: profile.cwd,
    env: isolatedEnv(profile.root, { FAUX_STEPS: stepsPath }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  profile.spawned.push(child);
  const events = [];
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    let newline = stdout.indexOf("\n");
    while (newline !== -1) {
      const line = stdout.slice(0, newline);
      stdout = stdout.slice(newline + 1);
      if (line.trim()) events.push(JSON.parse(line));
      newline = stdout.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal })),
  );
  const send = (command) => child.stdin.write(`${JSON.stringify(command)}\n`);
  if (mode === "json") child.stdin.end();
  return {
    child,
    events,
    send,
    exited,
    stderr: () => stderr,
    debug: () => JSON.stringify({ stderr, events: events.map((event) => event.type) }),
  };
}

const toolEnds = (events, toolName) =>
  events.filter((event) => event.type === "tool_execution_end" && event.toolName === toolName);
const resultText = (event) => event.result.content.map((part) => part.text ?? "").join("\n");

const PI_EXIT_TIMEOUT_MS = 60_000;

/** Waits for the child to exit, failing (rather than hanging) after a bound. */
async function awaitExit(pi, timeoutMs = PI_EXIT_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`pi did not exit within ${timeoutMs}ms\n${pi.debug()}`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([pi.exited, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function runToCompletion(profile, options) {
  const pi = startPi(profile, { mode: "json", ...options });
  const { code } = await awaitExit(pi);
  assert.equal(code, 0, pi.debug());
  return pi;
}

function assertNoFixtureProcessesLeft(profile) {
  const pids = [...new Set(profile.readLog().map((entry) => entry.pid))];
  assert.ok(pids.length > 0, "fixture servers must have started");
  for (const pid of pids) {
    assert.equal(isAlive(pid), false, `fixture server pid ${pid} must exit with the child`);
  }
}

function withProfile(body) {
  return async () => {
    const profile = createProfile();
    try {
      await body(profile);
    } finally {
      // Never leave a stray pi child or fixture servers behind, even when an assertion failed or
      // a case hung: SIGKILL pi first and wait (bounded) for it to be reaped.
      await Promise.all(
        profile.spawned.map(async (child) => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const closed = new Promise((resolve) => child.once("close", resolve));
          child.kill("SIGKILL");
          await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 10_000))]);
        }),
      );
      for (const pid of new Set(profile.readLog().map((entry) => entry.pid))) {
        if (isAlive(pid)) process.kill(pid, "SIGKILL");
      }
      rmSync(profile.root, { recursive: true, force: true });
      assert.equal(existsSync(profile.root), false, "temp profile must be removed");
    }
  };
}

test(
  "restricted child calls a codemode-exposure MCP server from codemode and sees isError resolve",
  { timeout: 120_000 },
  withProfile(async (profile) => {
    const code = `
      const ok = await tools.mcp__cm__read_fixture({});
      const failed = await tools.mcp__cm__fail_fixture({});
      return JSON.stringify({ ok: ok.content[0].text, failedIsError: failed.isError, failed: failed.content[0].text });
    `;
    const pi = await runToCompletion(profile, {
      tools: RESTRICTED_TOOLS,
      steps: [{ tool: "codemode", args: { code } }, { text: "done" }],
    });

    const [script] = toolEnds(pi.events, "codemode");
    assert.equal(script.isError, false, resultText(script));
    assert.match(resultText(script), /^Script completed/);
    const returned = JSON.parse(resultText(script).split("\n").at(-1));
    assert.deepEqual(returned, {
      ok: "FIXTURE_OK:cm",
      failedIsError: true,
      failed: "FIXTURE_ERROR:cm",
    });

    // The MCP calls came from the codemode script, through Pi's tool pipeline.
    const scriptCallId = script.toolCallId;
    for (const name of ["mcp__cm__read_fixture", "mcp__cm__fail_fixture"]) {
      const [end] = toolEnds(pi.events, name);
      assert.equal(end.parentToolCallId, scriptCallId, `${name} must be a codemode child call`);
    }
    assert.equal(toolEnds(pi.events, "mcp__cm__fail_fixture")[0].isError, true);
    const calls = profile.readLog().filter((entry) => entry.event === "tools/call" && entry.tool);
    assert.deepEqual(
      calls.map((entry) => `${entry.server}:${entry.tool}`),
      ["cm:read_fixture", "cm:fail_fixture"],
    );
    assertNoFixtureProcessesLeft(profile);
  }),
);

test(
  "restricted child reaches deferred and direct servers from codemode, declares only the direct tool, and cannot reach hidden ones",
  { timeout: 120_000 },
  withProfile(async (profile) => {
    const code = `
      const outcome = {};
      for (const server of ["def", "dir", "hid"]) {
        try {
          const result = await tools["mcp__" + server + "__read_fixture"]({});
          outcome[server] = result.content[0].text;
        } catch (error) {
          outcome[server] = String(error.message);
        }
      }
      return JSON.stringify(outcome);
    `;
    const pi = await runToCompletion(profile, {
      tools: RESTRICTED_TOOLS,
      steps: [
        { tool: "codemode", args: { code } },
        // The direct-exposure tool is declared to the model, so it can also be called directly.
        { tool: "mcp__dir__read_fixture" },
        { text: "done" },
      ],
    });

    const [script] = toolEnds(pi.events, "codemode");
    assert.equal(script.isError, false, resultText(script));
    const returned = JSON.parse(resultText(script).split("\n").at(-1));
    assert.equal(returned.def, "FIXTURE_OK:def");
    assert.equal(returned.dir, "FIXTURE_OK:dir");
    assert.match(returned.hid, /does not exist/, "hidden servers are unreachable");
    for (const name of ["mcp__def__read_fixture", "mcp__dir__read_fixture"]) {
      assert.ok(
        toolEnds(pi.events, name).some((end) => end.parentToolCallId === script.toolCallId),
        `${name} must be a codemode child call`,
      );
    }

    // The direct call made by the model itself has no codemode parent and succeeds.
    const directCalls = toolEnds(pi.events, "mcp__dir__read_fixture");
    const modelCall = directCalls.find((end) => !end.parentToolCallId);
    assert.ok(modelCall, "the model must be able to call the declared direct tool");
    assert.equal(modelCall.isError, false);

    // What Pi actually declared to the model: the direct tool only, no deferred/codemode/hidden.
    const requests = profile.readRequests();
    assert.ok(requests.length > 0, "the faux provider must record its requests");
    const declaration = JSON.stringify(requests[0]);
    assert.match(declaration, /mcp__dir__read_fixture/, "the direct tool must be declared");
    for (const name of [
      "mcp__cm__read_fixture",
      "mcp__def__read_fixture",
      "mcp__hid__read_fixture",
    ]) {
      assert.equal(declaration.includes(name), false, `${name} must not be declared`);
    }

    const calls = profile.readLog().filter((entry) => entry.event === "tools/call" && entry.tool);
    assert.deepEqual(
      calls.map((entry) => `${entry.server}:${entry.tool}`),
      ["def:read_fixture", "dir:read_fixture", "dir:read_fixture"],
      "hidden servers must never receive a call",
    );
    assertNoFixtureProcessesLeft(profile);
  }),
);

test(
  "restricted child reads MCP resources through read_mcp_resource from codemode",
  { timeout: 120_000 },
  withProfile(async (profile) => {
    // Resource tools register once a resource-capable server connects, and a codemode script
    // snapshots its tools when it starts. A first script that touches the server guarantees the
    // connection, so the second script sees the resource tools.
    const warmUp = "return (await tools.mcp__res__read_fixture({})).content[0].text;";
    const read = `
      const read = await tools.read_mcp_resource({ server: "res", uri: "fixture://res/doc" });
      return JSON.stringify(read.contents ?? read.structuredContent ?? read);
    `;
    const pi = await runToCompletion(profile, {
      tools: RESTRICTED_TOOLS,
      steps: [
        { tool: "codemode", args: { code: warmUp } },
        { tool: "codemode", args: { code: read } },
        { text: "done" },
      ],
    });
    const [, script] = toolEnds(pi.events, "codemode");
    assert.equal(script.isError, false, resultText(script));
    assert.match(resultText(script), /RESOURCE_OK:res/);
    const [end] = toolEnds(pi.events, "read_mcp_resource");
    assert.equal(end.parentToolCallId, script.toolCallId);
    const reads = profile
      .readLog()
      .filter((entry) => entry.event === "resources/read" && entry.uri);
    assert.deepEqual(
      reads.map((entry) => `${entry.server}:${entry.uri}`),
      ["res:fixture://res/doc"],
    );
    assertNoFixtureProcessesLeft(profile);
  }),
);

test(
  "tools outside the allowlist are not callable from codemode",
  { timeout: 120_000 },
  withProfile(async (profile) => {
    const code = `
      const outcome = {};
      for (const name of ["write", "edit", "bash"]) {
        try {
          await tools[name]({ path: "escape.txt", content: "x", command: "true" });
          outcome[name] = "called";
        } catch (error) {
          outcome[name] = String(error.message);
        }
      }
      outcome.listed = ALL_TOOLS.map((tool) => tool.name).filter((name) => !name.startsWith("mcp__") && !name.endsWith("_mcp_resource") && !name.includes("mcp_resource"));
      return JSON.stringify(outcome);
    `;
    const pi = await runToCompletion(profile, {
      tools: RESTRICTED_TOOLS,
      steps: [{ tool: "codemode", args: { code } }, { text: "done" }],
    });
    const [script] = toolEnds(pi.events, "codemode");
    const outcome = JSON.parse(resultText(script).split("\n").at(-1));
    for (const name of ["write", "edit", "bash"]) {
      assert.match(
        outcome[name],
        /does not exist/,
        `${name} must not be callable: ${resultText(script)}`,
      );
    }
    assert.deepEqual(outcome.listed, ["read"]);
    assert.equal(
      toolEnds(pi.events, "write").length +
        toolEnds(pi.events, "edit").length +
        toolEnds(pi.events, "bash").length,
      0,
    );
    assert.equal(existsSync(join(profile.cwd, "escape.txt")), false);
    assertNoFixtureProcessesLeft(profile);
  }),
);

test(
  "aborting a running codemode MCP call ends it and cancels it on the server",
  { timeout: 120_000 },
  withProfile(async (profile) => {
    const pi = startPi(profile, {
      mode: "rpc",
      tools: RESTRICTED_TOOLS,
      steps: [
        {
          tool: "codemode",
          args: { code: "return JSON.stringify(await tools.mcp__cm__slow_fixture({}));" },
        },
        { text: "unreachable after abort" },
      ],
    });
    try {
      pi.send({ type: "prompt", message: "go" });
      await waitFor(
        () =>
          profile
            .readLog()
            .some((entry) => entry.event === "tools/call" && entry.tool === "slow_fixture"),
        `the slow MCP call to reach the fixture\n${pi.debug()}`,
      );
      assert.equal(toolEnds(pi.events, "codemode").length, 0, "the script must still be running");

      pi.send({ type: "abort" });
      await waitFor(
        () => pi.events.some((event) => event.type === "agent_settled"),
        "agent_settled",
      );
      assert.equal(pi.events.find((event) => event.type === "agent_settled").aborted, true);
      const [script] = toolEnds(pi.events, "codemode");
      assert.ok(script, `the aborted codemode call must end\n${pi.debug()}`);
      assert.equal(script.isError, true);
      await waitFor(
        () => profile.readLog().some((entry) => entry.event === "slow_fixture:cancelled"),
        "the server to observe the MCP cancellation",
      );
    } finally {
      pi.child.stdin.end();
    }
    const { code } = await awaitExit(pi);
    assert.equal(code, 0, pi.debug());
    assertNoFixtureProcessesLeft(profile);
  }),
);

test("buildPiArgs appends the TLH-owned MCP entries for a codemode-declaring agent", () => {
  assert.equal(
    RESTRICTED_TOOLS,
    "read,codemode,mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource",
  );
  assert.equal("MCP_DIRECT_TOOLS" in builtChild.env, false);
});

test("the test runs against the repo-pinned Pi", () => {
  const { version } = JSON.parse(
    readFileSync(
      join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
      "utf8",
    ),
  );
  assert.equal(version, TLH_PINNED_PI_VERSION);
});
