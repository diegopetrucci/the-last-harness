/**
 * Offline routing of bundled model defaults for a ChatGPT (`openai`) subscription
 * login, using the stock catalog, a real ModelRuntime, and the real entry points.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

import { packagedProviderDefault } from "./support/bundled-agent-defaults.mjs";
import { createInMemoryCredentialStore } from "./support/in-memory-credential-store.mjs";
import { createIsolatedProfileFixture, withEnv } from "./test-fixture-helpers.mjs";
import {
  createPiHarness,
  createToolCallContext,
  registerTlhPrimaryAgentRuntime,
} from "./the-last-harness-primary-agent-runtime-test-helpers.mjs";

const jiti = createJiti(import.meta.url);
const load = (name) => jiti.import(`../extensions/the-last-harness/${name}.ts`);
const { applyProviderAwareSubagentModels, selectProviderAwareAgentDefaults } =
  await load("model-defaults");
const { loadPrimaryAgents, loadSubagentMetadata } = await load("prompts");
const { getUnfilteredAvailableModels, installTlhModelVisibilityFilter } =
  await load("model-visibility");
const { isUsingSubscriptionLogin } = await load("subscription-auth");
const { registerSubagentSettingsCommand } = await load("subagent-settings");
const { computeModelEffortDrift } = await load("model-effort-reconcile");
const { getProviderAwareFallbackModels } =
  await import("../extensions/the-last-harness-subagent-safety.mjs");

const primaries = loadPrimaryAgents();
const subagents = loadSubagentMetadata();
const agents = new Map(subagents.map((agent) => [agent.name, agent]));

const codex = (name) => packagedProviderDefault(name, "openai-codex");
const anthropic = (name) => packagedProviderDefault(name, "anthropic");
const developer = codex("developer");
const sessionId = codex("architect").id;
const anthropicSessionId = anthropic("architect").id;
/** A bundled Codex default as dispatched through the given OpenAI provider. */
const via = (provider, name) => `${provider}/${codex(name).id}:${codex(name).effort}`;
const anthropicRef = (name) => `${anthropic(name).ref}:${anthropic(name).effort}`;

async function withRuntime(t, logins, run, settings = {}) {
  const fixture = createIsolatedProfileFixture("tlh-chatgpt-oauth-test-", {
    cwd: true,
    test: t,
  });
  writeFileSync(join(fixture.agent, "settings.json"), JSON.stringify(settings));
  const env = {
    HOME: fixture.home,
    PI_CODING_AGENT_DIR: fixture.agent,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: undefined,
    OPENAI_API_KEY: undefined,
    XAI_API_KEY: undefined,
    OPENROUTER_API_KEY: undefined,
  };
  await withEnv(env, async () => {
    installTlhModelVisibilityFilter();
    const credentials = createInMemoryCredentialStore();
    for (const [provider, type] of Object.entries(logins)) {
      await credentials.modify(provider, async () =>
        type === "oauth"
          ? {
              type,
              access: "test-only",
              refresh: "test-only",
              expires: Date.now() + 3_600_000,
              accountId: "test-only",
              clientId: "test-only",
            }
          : { type, key: "test-only" },
      );
    }
    const runtime = await ModelRuntime.create({
      credentials,
      allowModelNetwork: false,
      modelsPath: null,
      refreshOnCreate: false,
    });
    await runtime.refresh({ allowNetwork: false });
    await run({ runtime, registry: new ModelRegistry(runtime), fixture });
  });
}

function route(registry, input, currentProvider, currentId) {
  applyProviderAwareSubagentModels(
    input,
    agents,
    getUnfilteredAvailableModels(registry),
    currentProvider,
    currentProvider && { provider: currentProvider, id: currentId },
    { openaiSubscription: isUsingSubscriptionLogin(registry, "openai") },
  );
  return input;
}

function primaryModel(registry, name, currentProvider) {
  const { model, thinking } = selectProviderAwareAgentDefaults(
    primaries.get(name),
    getUnfilteredAvailableModels(registry),
    currentProvider,
    undefined,
    isUsingSubscriptionLogin(registry, "openai"),
  );
  return model && `${model.provider}/${model.id}:${thinking}`;
}

test("openai subscription alone resolves bundled Codex defaults, including hidden ones", async (t) => {
  await withRuntime(t, { openai: "oauth" }, ({ registry }) => {
    // The developer default is hidden from browsing for the subscription but stays dispatchable.
    assert.ok(!registry.getAvailable().some((model) => model.id === developer.id));
    for (const name of primaries.keys()) {
      assert.equal(primaryModel(registry, name, "openai"), via("openai", name));
    }
    for (const provider of ["openai", undefined]) {
      assert.equal(
        route(registry, { agent: "developer" }, provider, sessionId).model,
        via("openai", "developer"),
      );
    }
    // No opposite provider: the review roles stay on the current session model.
    assert.equal(
      route(registry, { agent: "oracle" }, "openai", sessionId).model,
      via("openai", "oracle"),
    );
  });
});

test("opposite-provider review and its retry model use the openai subscription", async (t) => {
  await withRuntime(t, { openai: "oauth", anthropic: "oauth" }, ({ registry }) => {
    const review = route(registry, { agent: "code-reviewer" }, "anthropic", anthropicSessionId);
    assert.equal(review.model, via("openai", "code-reviewer"));

    const fromOpenai = route(registry, { agent: "oracle" }, "openai", sessionId);
    assert.equal(fromOpenai.model, anthropicRef("oracle"));
    assert.deepEqual(getProviderAwareFallbackModels(fromOpenai), [
      `openai/${sessionId}:${codex("oracle").effort}`,
    ]);
  });
});

test("with both subscriptions the active one wins, otherwise Codex keeps precedence", async (t) => {
  const logins = {
    openai: "oauth",
    "openai-codex": "oauth",
    anthropic: "oauth",
  };
  await withRuntime(t, logins, ({ registry }) => {
    for (const [session, expected] of [
      ["openai", "openai"],
      ["openai-codex", "openai-codex"],
    ]) {
      assert.equal(
        route(registry, { agent: "developer" }, session, sessionId).model,
        via(expected, "developer"),
      );
      assert.equal(primaryModel(registry, "rush", session), via(expected, "rush"));
    }
    assert.equal(
      route(registry, { agent: "oracle" }, "anthropic", anthropicSessionId).model,
      via("openai-codex", "oracle"),
    );
  });
});

test("legacy Codex alone and plain API keys keep their previous routing", async (t) => {
  await withRuntime(t, { "openai-codex": "oauth" }, ({ registry }) => {
    assert.equal(
      route(registry, { agent: "developer" }, "openai-codex", sessionId).model,
      via("openai-codex", "developer"),
    );
  });
  await withRuntime(t, { openai: "api_key", anthropic: "oauth" }, ({ registry }) => {
    assert.equal(
      route(registry, { agent: "developer" }, "openai", sessionId).model,
      anthropicRef("developer"),
    );
    assert.equal(
      route(registry, { agent: "oracle" }, "anthropic", anthropicSessionId).model,
      anthropicRef("oracle"),
    );
    assert.equal(primaryModel(registry, "rush", "openai"), anthropicRef("rush"));
  });
});

test("a runtime API key override immediately disables subscription routing", async (t) => {
  await withRuntime(t, { openai: "oauth" }, async ({ runtime, registry }) => {
    await runtime.setRuntimeApiKey("openai", "test-only");
    assert.equal(route(registry, { agent: "developer" }, "openai", sessionId).model, undefined);
    await runtime.removeRuntimeApiKey("openai");
    assert.equal(
      route(registry, { agent: "developer" }, "openai", sessionId).model,
      via("openai", "developer"),
    );
  });
});

test("unknown auth, absent models, and literal references are never aliased", () => {
  const openai = [{ provider: "openai", id: developer.id }];
  const metadata = agents.get("developer");
  const select = (agent, models, subscription) =>
    selectProviderAwareAgentDefaults(agent, models, "openai", undefined, subscription).model;

  assert.equal(isUsingSubscriptionLogin({}, "openai"), false);
  assert.equal(select(metadata, openai, undefined), undefined);
  assert.equal(select(metadata, [], true), undefined);
  assert.equal(select({ ...metadata, tlhModelDefaultsSource: "legacy" }, openai, true), undefined);
  // An agent that names `openai` itself is taken at its word.
  const custom = {
    ...metadata,
    tlhModelDefaults: [
      ...metadata.tlhModelDefaults,
      { provider: "openai", models: [{ provider: "openai", id: "custom" }] },
    ],
  };
  assert.equal(select(custom, openai, true), undefined);

  for (const override of [developer.ref, "custom/model"]) {
    const input = { agent: "developer" };
    applyProviderAwareSubagentModels(input, agents, openai, "openai", undefined, {
      openaiSubscription: true,
      agentOverrides: new Map([["developer", { model: override }]]),
    });
    assert.equal(input.model, override);
  }
});

test("dispatch, /subagent-settings preview, and session start agree on openai OAuth", async (t) => {
  await withRuntime(t, { openai: "oauth" }, async ({ registry, fixture }) => {
    const pi = createPiHarness();
    registerSubagentSettingsCommand(pi);
    const runtime = registerTlhPrimaryAgentRuntime(pi, { env: {} });
    const model = registry.find("openai", sessionId);
    const notifications = [];
    const ctx = createToolCallContext([], notifications, {
      cwd: fixture.cwd,
      model,
      modelRegistry: registry,
    });

    await runtime.applySessionStart({
      ...ctx,
      model: registry.find("openai", "gpt-4o"),
    });
    assert.equal(`${pi.model?.provider}/${pi.model?.id}`, `openai/${sessionId}`);

    const event = {
      toolName: "subagent",
      input: { agent: "developer", task: "Implement" },
    };
    const toolCall = pi.events.find((entry) => entry.name === "tool_call").handler;
    await toolCall(event, ctx);
    assert.equal(event.input.model, via("openai", "developer"));

    await pi.commands.get("subagent-settings").handler("status developer", ctx);
    assert.ok(notifications.at(-1).message.includes(`effective ${via("openai", "developer")}.`));
  });
});

test("offline reconcile keeps exact packaged defaults", () => {
  const settings = {
    subagents: { agentOverrides: { developer: { model: "openai/gpt-4o" } } },
  };
  const packaged = (provider) =>
    computeModelEffortDrift(primaries, subagents, settings, provider)[0].packaged;
  assert.deepEqual(packaged("openai"), {
    model: undefined,
    thinking: developer.effort,
  });
  assert.deepEqual(packaged("openai-codex"), {
    model: developer.ref,
    thinking: developer.effort,
  });
});
