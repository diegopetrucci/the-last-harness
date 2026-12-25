import assert from "node:assert/strict";
import test from "node:test";

import { fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

import { createInMemoryCredentialStore } from "./support/in-memory-credential-store.mjs";
import { createIsolatedProfileFixture, withEnv } from "./test-fixture-helpers.mjs";

const jiti = createJiti(import.meta.url);
const { registerContextCap } = await jiti.import("../extensions/the-last-harness/context-cap.ts");
const { createTlhFooter } = await jiti.import("../extensions/the-last-harness/footer.ts");

const PROVIDER = "footer-session-stats";
const WIDTH = 160;
const theme = { fg: (_color, text) => text };
const footerData = {
  getGitBranch: () => undefined,
  getAvailableProviderCount: () => 1,
  getExtensionStatuses: () => new Map(),
};

function createUsage(totalTokens, cost) {
  return {
    input: totalTokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
  };
}

function appendTurn(sessionManager, { tokens, cost, model = "small" }) {
  sessionManager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "hi" }],
    timestamp: 0,
  });
  return sessionManager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: PROVIDER,
    provider: PROVIDER,
    model,
    usage: createUsage(tokens, cost),
    stopReason: "stop",
    timestamp: 0,
  });
}

async function withRealSession(t, run) {
  const fixture = createIsolatedProfileFixture("tlh-footer-session-stats-", {
    cwd: true,
    test: t,
  });
  const env = {
    HOME: fixture.home,
    PI_CODING_AGENT_DIR: fixture.agent,
    PI_OFFLINE: "1",
    PI_SUBAGENT_CHILD: undefined,
    PI_SUBAGENT_CHILD_AGENT: undefined,
    PI_SUBAGENT_PROJECT_AGENT_GUIDANCE: undefined,
  };
  await withEnv(env, async () => {
    const faux = fauxProvider({
      provider: PROVIDER,
      models: [
        { id: "small", contextWindow: 100_000, reasoning: true },
        { id: "large", contextWindow: 1_000_000 },
      ],
    });
    const modelRuntime = await ModelRuntime.create({
      credentials: createInMemoryCredentialStore(),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.create(fixture.cwd, fixture.agent);
    let createFooter;
    const resourceLoader = new DefaultResourceLoader({
      cwd: fixture.cwd,
      agentDir: fixture.agent,
      settingsManager,
      extensionFactories: [
        (pi) => {
          registerContextCap(pi);
          pi.on("session_start", (_event, ctx) => {
            createFooter = () => createTlhFooter(pi, ctx, theme, () => "architect", footerData);
          });
        },
      ],
      noExtensions: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noSkills: true,
      noThemes: true,
      systemPrompt: "Footer session stats fixture.",
      appendSystemPrompt: [],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: fixture.cwd,
      agentDir: fixture.agent,
      modelRuntime,
      model: modelRuntime.getModel(PROVIDER, "small"),
      resourceLoader,
      sessionManager: SessionManager.inMemory(fixture.cwd),
      settingsManager,
      sessionStartEvent: { type: "session_start", reason: "startup" },
    });
    try {
      await session.bindExtensions({ mode: "print" });
      await run({ session, modelRuntime, createFooter });
    } finally {
      session.dispose();
    }
  });
}

function countSessionWalks(sessionManager) {
  const counter = { walks: 0 };
  for (const method of ["getEntries", "getBranch"]) {
    const original = sessionManager[method].bind(sessionManager);
    sessionManager[method] = (...args) => {
      counter.walks++;
      return original(...args);
    };
  }
  return counter;
}

function createStubFooter({ sessionManager, getContextUsage }) {
  return createTlhFooter(
    { getThinkingLevel: () => "off", getActiveTools: () => [], getAllTools: () => [] },
    {
      model: { id: "test-model", contextWindow: 100_000 },
      sessionManager: {
        getCwd: () => "/tmp/workspace",
        getSessionName: () => undefined,
        ...sessionManager,
      },
      getContextUsage,
      ui: { getEditorText: () => "" },
      isIdle: () => true,
    },
    theme,
    () => "architect",
    footerData,
  );
}

test("footer walks a real Pi session once per change, not once per render", async (t) => {
  await withRealSession(t, async ({ session, createFooter }) => {
    const { sessionManager } = session;
    appendTurn(sessionManager, { tokens: 20_000, cost: 0.5 });
    const footer = createFooter();
    const counter = countSessionWalks(sessionManager);

    footer.render(WIDTH);
    const walksPerChange = counter.walks;
    assert.ok(walksPerChange > 0, "the first render reads the session");
    for (let i = 0; i < 100; i++) footer.render(WIDTH);
    assert.equal(counter.walks, walksPerChange);

    appendTurn(sessionManager, { tokens: 30_000, cost: 0.5 });
    for (let i = 0; i < 100; i++) footer.render(WIDTH);
    assert.equal(counter.walks, walksPerChange * 2);
  });
});

test("footer that stays open matches a new footer after every change to a real Pi session", async (t) => {
  await withRealSession(t, async ({ session, modelRuntime, createFooter }) => {
    const { sessionManager } = session;
    const footer = createFooter();
    const expectFooter = (change, ...expected) => {
      const lines = footer.render(WIDTH);
      assert.deepEqual(lines, createFooter().render(WIDTH), change);
      for (const text of expected) {
        assert.ok(lines.join("\n").includes(text), `${change}: ${text} in ${lines.join(" | ")}`);
      }
    };

    expectFooter("empty session", "small • medium • 0.0%/100k");

    const firstResponse = appendTurn(sessionManager, { tokens: 20_000, cost: 0.5 });
    expectFooter("response", "20.0%/100k", "$0.500");

    sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: "call",
      toolName: "bash",
      content: [{ type: "text", text: "word ".repeat(4_000) }],
      isError: false,
      usage: createUsage(10, 0.25),
      timestamp: 0,
    });
    expectFooter("tool result", "25.0%/100k", "$0.750");

    session.setThinkingLevel("high");
    expectFooter("thinking level", "small • high • 25.0%/100k");

    await session.setModel(modelRuntime.getModel(PROVIDER, "large"));
    expectFooter("model switch", "large • 6.3%/400k");
    await session.prompt("/toggle-context-cap");
    expectFooter("context cap off, same model object and leaf", "large • 2.5%/1.0M");
    await session.prompt("/toggle-context-cap");
    expectFooter("context cap on, same model object and leaf", "large • 6.3%/400k");

    sessionManager.appendCompaction("summary", firstResponse, 25_000);
    expectFooter("compaction", "?/400k", "$0.750");
    const lastResponse = appendTurn(sessionManager, { tokens: 40_000, cost: 0.5 });
    expectFooter("response after compaction", "10.0%/400k", "$1.250");

    await session.navigateTree(firstResponse, { summarize: false });
    expectFooter("older leaf", "5.0%/400k", "$1.250");
    await session.navigateTree(lastResponse, { summarize: false });
    expectFooter("newer leaf", "10.0%/400k", "$1.250");

    appendTurn(sessionManager, { tokens: 80_000, cost: 0.5 });
    sessionManager.branch(lastResponse);
    expectFooter("entries appended before returning to the same leaf", "10.0%/400k", "$1.750");

    sessionManager.resetLeaf();
    expectFooter("no leaf", "0.0%/400k", "$1.750");
    const entryCount = sessionManager.getEntryCount();
    sessionManager.newSession();
    while (sessionManager.getEntryCount() < entryCount) {
      sessionManager.appendCustomEntry("filler");
    }
    sessionManager.resetLeaf();
    expectFooter("another session with as many entries and no leaf", "0.0%/400k");
    assert.ok(!footer.render(WIDTH).join("\n").includes("$"));

    modelRuntime.registerVirtualModel({
      provider: "router",
      id: "auto",
      name: "Auto",
      thinkingLevels: ["low"],
      contextWindow: 50_000,
      route: () => assert.fail("no request is sent"),
    });
    await session.setModel(modelRuntime.getModel("router", "auto"));
    appendTurn(sessionManager, { tokens: 20_000, cost: 0.5, model: "large" });
    session.refreshContext();
    expectFooter("virtual model uses the window of the model it routed to", "5.0%/400k");
    await session.prompt("/toggle-context-cap");
    expectFooter("context cap off for the routed model", "2.0%/1.0M");
  });
});

test("footer reads the session on every render when it cannot tell whether it changed", () => {
  let cost = 1;
  let percent = 10;
  const footer = createStubFooter({
    sessionManager: {
      getEntries: () => [
        { type: "message", message: { role: "assistant", usage: { cost: { total: cost } } } },
      ],
      getSessionId: () => "session",
      getLeafId: () => "leaf",
    },
    getContextUsage: () => ({ tokens: 1, contextWindow: 100_000, percent }),
  });
  assert.match(footer.render(WIDTH).join("\n"), /10\.0%\/100k\n\$1\.000/);
  cost = 2;
  percent = 20;
  assert.match(footer.render(WIDTH).join("\n"), /20\.0%\/100k\n\$2\.000/);
});

test("footer reads the session again after a failed read", () => {
  let failure = new Error("usage unavailable");
  const footer = createStubFooter({
    sessionManager: {
      getEntries: () => [],
      getSessionId: () => "session",
      getLeafId: () => "leaf",
      getEntryCount: () => 1,
    },
    getContextUsage: () => {
      if (failure) throw failure;
      return { tokens: 1, contextWindow: 100_000, percent: 10 };
    },
  });
  assert.throws(() => footer.render(WIDTH), failure);
  failure = undefined;
  assert.match(footer.render(WIDTH).join("\n"), /10\.0%\/100k/);
});
