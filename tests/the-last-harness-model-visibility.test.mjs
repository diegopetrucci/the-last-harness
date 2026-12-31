import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { InteractiveMode, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

import { createInMemoryCredentialStore } from "./support/in-memory-credential-store.mjs";
import { createIsolatedProfileFixture, withEnv } from "./test-fixture-helpers.mjs";

const jiti = createJiti(import.meta.url);
const {
  getTlhModelVisibilityConfig,
  getUnfilteredAvailableModels,
  installTlhModelVisibilityFilter,
  isTlhModelHidden,
  matchesTlhModelVisibilityPattern,
  normalizeTlhModelVisibilityConfig,
} = await jiti.import("../extensions/the-last-harness/model-visibility.ts");

function createFakeModelRegistry(models) {
  const runtime = {
    getModels: () => models,
    getAvailableSnapshot: () => models,
    getModel: (provider, modelId) =>
      models.find((model) => model.provider === provider && model.id === modelId),
    hasConfiguredAuth: () => true,
    reloadConfig: async () => {},
    getError: () => undefined,
  };
  return new ModelRegistry(runtime);
}

function modelKeys(models) {
  return models.map((model) => `${model.provider}/${model.id}`);
}

function runtimeModel(id) {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}

async function createTestModelRuntime(models, refreshModels) {
  const runtime = await ModelRuntime.create({ allowModelNetwork: false, modelsPath: null });
  runtime.registerProvider("tlh-test", {
    baseUrl: "https://tlh-test.example.invalid/v1",
    apiKey: "test-only",
    api: "openai-completions",
    models: models.map(runtimeModel),
    ...(refreshModels ? { refreshModels: async () => refreshModels().map(runtimeModel) } : {}),
  });
  return runtime;
}

function createModelMatchTestHarness(cachedModels, refreshedModels = cachedModels, onRefresh) {
  let availableModels = [...cachedModels];
  let refreshCalls = 0;
  const statusMessages = [];
  const session = { scopedModels: [] };
  const modelRuntime = Object.create({
    [Symbol.for("tlh.modelVisibilityRuntimeGetAvailableSnapshotOriginal")]() {
      return availableModels;
    },
  });
  modelRuntime.getAvailableSnapshot = () =>
    availableModels.filter((model) => !isTlhModelHidden(model));
  modelRuntime.refresh = async () => {
    refreshCalls += 1;
    availableModels = [...refreshedModels];
    onRefresh?.(session);
    return { aborted: false, errors: new Map() };
  };

  session.modelRuntime = modelRuntime;
  const interactiveMode = Object.create(InteractiveMode.prototype);
  interactiveMode.runtimeHost = { session };
  interactiveMode.showStatus = (message) => statusMessages.push(message);
  interactiveMode.showWarning = (message) => {
    throw new Error(`unexpected model refresh warning: ${message}`);
  };

  return {
    interactiveMode,
    modelRuntime,
    statusMessages,
    get refreshCalls() {
      return refreshCalls;
    },
  };
}

test("model visibility matches canonical and bare-id glob patterns with visible overrides", () => {
  const config = normalizeTlhModelVisibilityConfig({
    hidden: ["anthropic/claude-opus-4-*", "claude-3-5-sonnet-*"],
    visible: ["anthropic/claude-opus-4-6"],
    unhide: ["claude-haiku-4-5"],
  });

  assert.equal(
    matchesTlhModelVisibilityPattern(
      { provider: "anthropic", id: "claude-opus-4-5" },
      "anthropic/claude-opus-4-*",
    ),
    true,
  );
  assert.equal(
    matchesTlhModelVisibilityPattern(
      { provider: "anthropic", id: "claude-opus-4-5" },
      "claude-opus-4-*",
    ),
    true,
  );
  assert.equal(
    matchesTlhModelVisibilityPattern(
      { provider: "openai-codex", id: "gpt-5.5" },
      "claude-opus-4-*",
    ),
    false,
  );

  const defaultsOnlyConfig = normalizeTlhModelVisibilityConfig({});

  assert.equal(isTlhModelHidden({ provider: "anthropic", id: "claude-opus-4-5" }, config), true);
  assert.equal(isTlhModelHidden({ provider: "anthropic", id: "claude-opus-4-6" }, config), false);
  assert.equal(isTlhModelHidden({ provider: "anthropic", id: "claude-haiku-4-5" }, config), false);
  assert.equal(
    isTlhModelHidden({ provider: "anthropic", id: "claude-3-5-sonnet-20241022" }, config),
    true,
  );
  assert.equal(
    isTlhModelHidden({ provider: "anthropic", id: "claude-sonnet-4-6" }, defaultsOnlyConfig),
    true,
  );
  assert.equal(
    isTlhModelHidden({ provider: "openai-codex", id: "gpt-5.4" }, defaultsOnlyConfig),
    true,
  );
  assert.equal(
    isTlhModelHidden({ provider: "openai-codex", id: "gpt-6.1-terra" }, defaultsOnlyConfig),
    true,
  );
  assert.equal(
    isTlhModelHidden({ provider: "openai", id: "gpt-6.1-terra" }, defaultsOnlyConfig),
    false,
  );
});

test("visibility keeps provider patterns distinct from bare IDs containing slashes", async (t) => {
  const fixture = createIsolatedProfileFixture("tlh-model-visibility-test-", { test: t });
  const registry = createFakeModelRegistry([
    { provider: "cloud", id: "Model-X" },
    { provider: "cloud", id: "model.b" },
    { provider: "local", id: "cloud/model-x" },
    { provider: "local", id: "cloud/model.b" },
    { provider: "cloud", id: "model-c" },
    { provider: "local", id: "model.a" },
    { provider: "other", id: "MODEL.A" },
  ]);
  const modelVisibility = {
    hidden: [" CLOUD/Model-X ", "cloud/model.?", "MODEL.A"],
    visible: ["other*"],
  };

  await withEnv({ HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agent }, async () => {
    writeFileSync(
      join(fixture.agent, "settings.json"),
      JSON.stringify({ tlh: { modelVisibility } }),
    );
    installTlhModelVisibilityFilter();
    assert.deepEqual(modelKeys(registry.getAvailable()), [
      "local/cloud/model-x",
      "local/cloud/model.b",
      "cloud/model-c",
      "other/MODEL.A",
    ]);
  });
});

test("model visibility settings are isolated-profile only and normalize hidden/visible arrays", async (t) => {
  const fixture = createIsolatedProfileFixture("tlh-model-visibility-test-", { test: t });
  const settingsPath = join(fixture.agent, "settings.json");
  writeFileSync(
    settingsPath,
    `${JSON.stringify(
      {
        tlh: {
          modelVisibility: {
            disabled: true,
            hidden: [" anthropic/claude-opus-4-* ", 42, ""],
            visible: ["anthropic/claude-opus-4-6", false],
            unhide: [" claude-haiku-4-5 ", null],
          },
        },
      },
      null,
      2,
    )}\n`,
  );

  await withEnv({ HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agent }, async () => {
    assert.deepEqual(getTlhModelVisibilityConfig(), {
      disabled: true,
      hidden: ["anthropic/claude-opus-4-*"],
      visible: ["anthropic/claude-opus-4-6", "claude-haiku-4-5"],
    });
  });

  const normalPiAgent = join(fixture.home, ".pi", "agent");
  await withEnv({ HOME: fixture.home, PI_CODING_AGENT_DIR: normalPiAgent }, async () => {
    assert.equal(getTlhModelVisibilityConfig().disabled, true);
  });
});

test("model visibility reads BOM-prefixed settings like plain JSON and fails closed on malformed content", async (t) => {
  const fixture = createIsolatedProfileFixture("tlh-model-visibility-test-", { test: t });
  const settingsPath = join(fixture.agent, "settings.json");
  const settings = {
    unrelated: { keep: true },
    tlh: {
      modelVisibility: {
        hidden: ["anthropic/claude-opus-4-*"],
        visible: ["anthropic/claude-opus-4-6"],
      },
    },
  };
  const configs = [];

  await withEnv({ HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agent }, async () => {
    for (const prefix of ["", "\uFEFF"]) {
      writeFileSync(settingsPath, `${prefix}${JSON.stringify(settings)}\n`);
      configs.push(getTlhModelVisibilityConfig());
    }

    writeFileSync(settingsPath, '\uFEFF{"tlh":{"modelVisibility":');
    assert.deepEqual(getTlhModelVisibilityConfig(), {
      disabled: false,
      hidden: [],
      visible: [],
    });
  });

  assert.deepEqual(configs[0], {
    disabled: false,
    hidden: ["anthropic/claude-opus-4-*"],
    visible: ["anthropic/claude-opus-4-6"],
  });
  assert.deepEqual(configs[1], configs[0]);
});

test("installed model visibility filter is idempotent, hides defaults, and preserves an unfiltered internal escape hatch", async (t) => {
  const fixture = createIsolatedProfileFixture("tlh-model-visibility-test-", { test: t });
  const settingsPath = join(fixture.agent, "settings.json");
  const registry = createFakeModelRegistry([
    { provider: "anthropic", id: "claude-haiku-4-5" },
    { provider: "anthropic", id: "claude-opus-4-6" },
    { provider: "anthropic", id: "claude-sonnet-4-6" },
    { provider: "openai-codex", id: "gpt-5.4" },
    { provider: "openai-codex", id: "gpt-6.3-astra" },
  ]);

  await withEnv({ HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agent }, async () => {
    writeFileSync(settingsPath, `${JSON.stringify({}, null, 2)}\n`);

    installTlhModelVisibilityFilter();
    const patchedGetAvailable = ModelRegistry.prototype.getAvailable;
    const patchedFindExactModelMatch = InteractiveMode.prototype.findExactModelMatch;
    installTlhModelVisibilityFilter();
    assert.equal(ModelRegistry.prototype.getAvailable, patchedGetAvailable);
    assert.equal(InteractiveMode.prototype.findExactModelMatch, patchedFindExactModelMatch);

    assert.deepEqual(modelKeys(registry.getAvailable()), ["openai-codex/gpt-6.3-astra"]);
    assert.deepEqual(modelKeys(getUnfilteredAvailableModels(registry)), [
      "anthropic/claude-haiku-4-5",
      "anthropic/claude-opus-4-6",
      "anthropic/claude-sonnet-4-6",
      "openai-codex/gpt-5.4",
      "openai-codex/gpt-6.3-astra",
    ]);

    writeFileSync(
      settingsPath,
      `${JSON.stringify(
        {
          tlh: {
            modelVisibility: {
              hidden: ["anthropic/claude-opus-4-6"],
              unhide: ["claude-haiku-4-5", "anthropic/claude-sonnet-4-6", "openai-codex/gpt-5.4"],
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    assert.deepEqual(modelKeys(registry.getAvailable()), [
      "anthropic/claude-haiku-4-5",
      "anthropic/claude-sonnet-4-6",
      "openai-codex/gpt-5.4",
      "openai-codex/gpt-6.3-astra",
    ]);

    writeFileSync(
      settingsPath,
      `${JSON.stringify({ tlh: { modelVisibility: { disabled: true } } }, null, 2)}\n`,
    );
    assert.deepEqual(modelKeys(registry.getAvailable()), [
      "anthropic/claude-haiku-4-5",
      "anthropic/claude-opus-4-6",
      "anthropic/claude-sonnet-4-6",
      "openai-codex/gpt-5.4",
      "openai-codex/gpt-6.3-astra",
    ]);
  });
});

test("ModelRuntime filters async availability and current/refreshed snapshots while preserving the unfiltered escape hatch", async (t) => {
  const fixture = createIsolatedProfileFixture("tlh-model-visibility-test-", { test: t });
  const settingsPath = join(fixture.agent, "settings.json");
  let refreshedModels = ["hidden-refreshed", "visible-refreshed"];

  await withEnv({ HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agent }, async () => {
    writeFileSync(
      settingsPath,
      `${JSON.stringify({ tlh: { modelVisibility: { hidden: ["tlh-test/hidden-*"] } } }, null, 2)}\n`,
    );
    installTlhModelVisibilityFilter();
    const patchedGetAvailable = ModelRuntime.prototype.getAvailable;
    const patchedGetAvailableSnapshot = ModelRuntime.prototype.getAvailableSnapshot;
    installTlhModelVisibilityFilter();
    assert.equal(ModelRuntime.prototype.getAvailable, patchedGetAvailable);
    assert.equal(ModelRuntime.prototype.getAvailableSnapshot, patchedGetAvailableSnapshot);

    const runtime = await createTestModelRuntime(
      ["hidden-current", "visible-current"],
      () => refreshedModels,
    );
    const registry = new ModelRegistry(runtime);

    assert.deepEqual(
      modelKeys(runtime.getAvailableSnapshot()).filter((key) => key.startsWith("tlh-test/")),
      ["tlh-test/visible-current"],
    );

    const originalModelsGetAvailable = runtime.models.getAvailable;
    const getAvailableCalls = [];
    const providerModels = getUnfilteredAvailableModels(runtime).filter(
      (model) => model.provider === "tlh-test",
    );
    runtime.models.getAvailable = async (providerId, options) => {
      getAvailableCalls.push({ options, providerId });
      return providerModels;
    };
    const controller = new AbortController();
    const availabilityOptions = { signal: controller.signal };
    try {
      assert.deepEqual(modelKeys(await runtime.getAvailable("tlh-test", availabilityOptions)), [
        "tlh-test/visible-current",
      ]);
    } finally {
      runtime.models.getAvailable = originalModelsGetAvailable;
    }
    assert.equal(getAvailableCalls.length, 1);
    assert.equal(getAvailableCalls[0].providerId, "tlh-test");
    assert.equal(getAvailableCalls[0].options, availabilityOptions);
    assert.equal(getAvailableCalls[0].options.signal, controller.signal);

    assert.deepEqual(
      modelKeys(registry.getAvailable()).filter((key) => key.startsWith("tlh-test/")),
      ["tlh-test/visible-current"],
    );
    assert.deepEqual(
      modelKeys(getUnfilteredAvailableModels(runtime)).filter((key) => key.startsWith("tlh-test/")),
      ["tlh-test/hidden-current", "tlh-test/visible-current"],
    );
    assert.deepEqual(
      modelKeys(getUnfilteredAvailableModels(registry)).filter((key) =>
        key.startsWith("tlh-test/"),
      ),
      ["tlh-test/hidden-current", "tlh-test/visible-current"],
    );

    refreshedModels = ["hidden-after-refresh", "visible-after-refresh"];
    await runtime.refresh({ allowNetwork: false, force: true });
    assert.deepEqual(
      modelKeys(runtime.getAvailableSnapshot()).filter((key) => key.startsWith("tlh-test/")),
      ["tlh-test/visible-after-refresh"],
    );
    assert.deepEqual(modelKeys(await runtime.getAvailable("tlh-test")), [
      "tlh-test/visible-after-refresh",
    ]);
    assert.deepEqual(
      modelKeys(getUnfilteredAvailableModels(registry)).filter((key) =>
        key.startsWith("tlh-test/"),
      ),
      ["tlh-test/hidden-after-refresh", "tlh-test/visible-after-refresh"],
    );
  });
});

test("installed model visibility filter keeps getAll direct lookup unfiltered while getAvailable stays filtered", async (t) => {
  const fixture = createIsolatedProfileFixture("tlh-model-visibility-test-", { test: t });
  const settingsPath = join(fixture.agent, "settings.json");
  const registry = createFakeModelRegistry([
    { provider: "anthropic", id: "claude-opus-4-6" },
    { provider: "anthropic", id: "claude-sonnet-4-6" },
    { provider: "openai-codex", id: "gpt-6.3-astra" },
  ]);

  await withEnv({ HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agent }, async () => {
    writeFileSync(settingsPath, `${JSON.stringify({}, null, 2)}\n`);
    installTlhModelVisibilityFilter();

    assert.deepEqual(modelKeys(registry.getAvailable()), ["openai-codex/gpt-6.3-astra"]);
    assert.deepEqual(modelKeys(registry.getAll()), [
      "anthropic/claude-opus-4-6",
      "anthropic/claude-sonnet-4-6",
      "openai-codex/gpt-6.3-astra",
    ]);
    assert.deepEqual(
      registry
        .getAll()
        .find((model) => `${model.provider}/${model.id}` === "anthropic/claude-opus-4-6"),
      { provider: "anthropic", id: "claude-opus-4-6" },
    );
  });
});

test("exact /model provider/model lookup uses the unfiltered ModelRuntime snapshot without bypassing scoped models", async (t) => {
  const fixture = createIsolatedProfileFixture("tlh-model-visibility-test-", { test: t });
  const settingsPath = join(fixture.agent, "settings.json");

  await withEnv({ HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agent }, async () => {
    writeFileSync(
      settingsPath,
      `${JSON.stringify({ tlh: { modelVisibility: { hidden: ["tlh-test/hidden-*"] } } }, null, 2)}\n`,
    );
    installTlhModelVisibilityFilter();
    const runtime = await createTestModelRuntime(["hidden-exact", "hidden-scoped", "visible"]);
    const registry = new ModelRegistry(runtime);
    const interactiveMode = Object.create(InteractiveMode.prototype);
    interactiveMode.runtimeHost = {
      session: {
        scopedModels: [],
        modelRegistry: registry,
        modelRuntime: runtime,
      },
    };

    const originalRefresh = runtime.refresh.bind(runtime);
    let refreshCalls = 0;
    runtime.refresh = async (...args) => {
      refreshCalls += 1;
      throw new Error(`unexpected catalog refresh: ${args.length}`);
    };
    interactiveMode.showStatus = () => {
      throw new Error("unexpected catalog refresh status");
    };

    const hiddenExactMatch = await InteractiveMode.prototype.findExactModelMatch.call(
      interactiveMode,
      "tlh-test/hidden-exact",
    );
    assert.equal(`${hiddenExactMatch?.provider}/${hiddenExactMatch?.id}`, "tlh-test/hidden-exact");
    assert.equal(refreshCalls, 0, "hidden canonical lookup must not refresh model catalogs");

    const visibleMatch = await InteractiveMode.prototype.findExactModelMatch.call(
      interactiveMode,
      "tlh-test/visible",
    );
    assert.equal(`${visibleMatch?.provider}/${visibleMatch?.id}`, "tlh-test/visible");
    assert.equal(refreshCalls, 0, "visible canonical lookup should retain Pi's cached behavior");
    assert.deepEqual(
      modelKeys(runtime.getAvailableSnapshot()).filter((key) => key.startsWith("tlh-test/")),
      ["tlh-test/visible"],
    );

    // Bare and missing references remain delegated to Pi's normal matcher path;
    // give that path the minimal UI it needs after the hidden-canonical canary.
    runtime.refresh = originalRefresh;
    interactiveMode.showStatus = () => {};
    assert.equal(
      await InteractiveMode.prototype.findExactModelMatch.call(interactiveMode, "hidden-exact"),
      undefined,
    );
    assert.equal(
      await InteractiveMode.prototype.findExactModelMatch.call(interactiveMode, "tlh-test/missing"),
      undefined,
    );

    interactiveMode.runtimeHost.session.scopedModels = [
      { model: runtime.getModel("tlh-test", "hidden-scoped") },
    ];
    assert.equal(
      await InteractiveMode.prototype.findExactModelMatch.call(
        interactiveMode,
        "tlh-test/hidden-exact",
      ),
      undefined,
    );
    const scopedMatch = await InteractiveMode.prototype.findExactModelMatch.call(
      interactiveMode,
      "tlh-test/hidden-scoped",
    );
    assert.equal(`${scopedMatch?.provider}/${scopedMatch?.id}`, "tlh-test/hidden-scoped");
  });
});

test("exact model lookup preserves Pi's visible bare-id collision priority over a hidden canonical match", async (t) => {
  const fixture = createIsolatedProfileFixture("tlh-model-visibility-test-", { test: t });
  const settingsPath = join(fixture.agent, "settings.json");

  await withEnv({ HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agent }, async () => {
    writeFileSync(
      settingsPath,
      `${JSON.stringify({ tlh: { modelVisibility: { hidden: ["hidden-provider/model"] } } }, null, 2)}\n`,
    );
    installTlhModelVisibilityFilter();
    const hiddenCanonicalModel = { provider: "hidden-provider", id: "model" };
    const visibleBareIdModel = { provider: "visible-provider", id: "hidden-provider/model" };
    assert.equal(isTlhModelHidden(hiddenCanonicalModel), true);
    assert.equal(isTlhModelHidden(visibleBareIdModel), false);
    const harness = createModelMatchTestHarness([hiddenCanonicalModel, visibleBareIdModel]);

    const match = await InteractiveMode.prototype.findExactModelMatch.call(
      harness.interactiveMode,
      "hidden-provider/model",
    );

    assert.equal(`${match?.provider}/${match?.id}`, "visible-provider/hidden-provider/model");
    assert.deepEqual(modelKeys(harness.modelRuntime.getAvailableSnapshot()), [
      "visible-provider/hidden-provider/model",
    ]);
    assert.equal(harness.refreshCalls, 0);
    assert.deepEqual(harness.statusMessages, []);
  });
});

test("exact model lookup resolves a refresh-only hidden canonical model after Pi delegates", async (t) => {
  const fixture = createIsolatedProfileFixture("tlh-model-visibility-test-", { test: t });
  const settingsPath = join(fixture.agent, "settings.json");

  await withEnv({ HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agent }, async () => {
    writeFileSync(
      settingsPath,
      `${JSON.stringify({ tlh: { modelVisibility: { hidden: ["refresh-provider/hidden-model"] } } }, null, 2)}\n`,
    );
    installTlhModelVisibilityFilter();
    const refreshedHiddenModel = { provider: "refresh-provider", id: "hidden-model" };
    assert.equal(isTlhModelHidden(refreshedHiddenModel), true);
    const harness = createModelMatchTestHarness([], [refreshedHiddenModel]);

    const match = await InteractiveMode.prototype.findExactModelMatch.call(
      harness.interactiveMode,
      "refresh-provider/hidden-model",
    );

    assert.equal(`${match?.provider}/${match?.id}`, "refresh-provider/hidden-model");
    assert.deepEqual(harness.modelRuntime.getAvailableSnapshot(), []);
    assert.equal(harness.refreshCalls, 1);
    assert.deepEqual(harness.statusMessages, ["Refreshing model catalogs…"]);
  });
});

test("post-refresh hidden fallback respects a model scope activated while Pi refreshes", async (t) => {
  const fixture = createIsolatedProfileFixture("tlh-model-visibility-test-", { test: t });
  const settingsPath = join(fixture.agent, "settings.json");

  await withEnv({ HOME: fixture.home, PI_CODING_AGENT_DIR: fixture.agent }, async () => {
    writeFileSync(
      settingsPath,
      `${JSON.stringify({ tlh: { modelVisibility: { hidden: ["refresh-provider/hidden-model"] } } }, null, 2)}\n`,
    );
    installTlhModelVisibilityFilter();
    const refreshedHiddenModel = { provider: "refresh-provider", id: "hidden-model" };
    const scopedModel = { provider: "scope-provider", id: "scoped-model" };
    assert.equal(isTlhModelHidden(refreshedHiddenModel), true);
    const harness = createModelMatchTestHarness([], [refreshedHiddenModel], (session) => {
      session.scopedModels = [{ model: scopedModel }];
    });

    const match = await InteractiveMode.prototype.findExactModelMatch.call(
      harness.interactiveMode,
      "refresh-provider/hidden-model",
    );

    assert.equal(match, undefined);
    assert.deepEqual(modelKeys(getUnfilteredAvailableModels(harness.modelRuntime)), [
      "refresh-provider/hidden-model",
    ]);
    assert.deepEqual(harness.interactiveMode.runtimeHost.session.scopedModels, [
      { model: scopedModel },
    ]);
    assert.equal(harness.refreshCalls, 1);
    assert.deepEqual(harness.statusMessages, ["Refreshing model catalogs…"]);
  });
});

const PICKER_CHOICES = {
  anthropic: ["claude-fable-5-2", "claude-opus-5-5", "claude-opus-5-6"],
  openai: ["gpt-6.2-sol", "gpt-6.3-astra"],
  "openai-codex": ["gpt-6.2-sol", "gpt-6.3-astra"],
};

async function withStockRuntime(t, settings, run) {
  const fixture = createIsolatedProfileFixture("tlh-model-visibility-test-", { test: t });
  writeFileSync(join(fixture.agent, "settings.json"), JSON.stringify(settings));
  const env = {
    HOME: fixture.home,
    PI_CODING_AGENT_DIR: fixture.agent,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: undefined,
    OPENAI_API_KEY: undefined,
  };
  await withEnv(env, async () => {
    installTlhModelVisibilityFilter();
    const credentials = createInMemoryCredentialStore();
    await credentials.modify("anthropic", async () => ({ type: "api_key", key: "test-only" }));
    const runtime = await ModelRuntime.create({
      credentials,
      allowModelNetwork: false,
      modelsPath: null,
      refreshOnCreate: false,
    });
    await run(runtime, credentials);
  });
}

// Store synthetic credentials directly: a real login or token refresh needs the network.
async function storeCredential(runtime, credentials, providerId, type) {
  const credential =
    type === "oauth"
      ? {
          type,
          access: "test-only",
          refresh: "test-only",
          expires: Date.now() + 3_600_000,
          accountId: "test-only",
          clientId: "test-only",
        }
      : { type, key: "test-only" };
  await credentials.modify(providerId, async () => credential);
  await runtime.refresh({ allowNetwork: false });
}

function ids(models, provider) {
  return models
    .filter((model) => model.provider === provider)
    .map((model) => model.id)
    .sort();
}

/** Assert every browsing surface: runtime (native picker, --list-models) and registry. */
async function assertBrowsable(runtime, provider, expected) {
  const registry = new ModelRegistry(runtime);
  assert.deepEqual(ids(runtime.getAvailableSnapshot(), provider), expected);
  assert.deepEqual(ids(await runtime.getAvailable(), provider), expected);
  assert.deepEqual(ids(await runtime.getAvailable(provider), provider), expected);
  assert.deepEqual(ids(registry.getAvailable(), provider), expected);
}

for (const subscription of ["openai", "openai-codex"]) {
  test(`curated picker with Anthropic and a ${subscription} subscription`, async (t) => {
    await withStockRuntime(t, {}, async (runtime, credentials) => {
      await storeCredential(runtime, credentials, subscription, "oauth");
      await assertBrowsable(runtime, "anthropic", PICKER_CHOICES.anthropic);
      await assertBrowsable(runtime, subscription, PICKER_CHOICES[subscription]);
      // Dispatch is not narrowed by browsing: Sonnet and Luna stay available to subagents.
      const dispatchable = getUnfilteredAvailableModels(runtime);
      assert.ok(ids(dispatchable, "anthropic").includes("claude-sonnet-5-6"));
      assert.ok(ids(dispatchable, subscription).includes("gpt-6-luna"));
    });
  });
}

test("openai filtering follows the effective login across key switches and refresh", async (t) => {
  await withStockRuntime(t, {}, async (runtime, credentials) => {
    const allOpenAi = runtime
      .getModels("openai")
      .map((model) => model.id)
      .sort();
    assert.equal(allOpenAi.length, 39);

    await storeCredential(runtime, credentials, "openai", "oauth");
    await assertBrowsable(runtime, "openai", PICKER_CHOICES.openai);
    await runtime.refresh({ allowNetwork: false, force: true });
    await assertBrowsable(runtime, "openai", PICKER_CHOICES.openai);

    await runtime.setRuntimeApiKey("openai", "test-only");
    await assertBrowsable(runtime, "openai", allOpenAi);
    await runtime.removeRuntimeApiKey("openai");
    await assertBrowsable(runtime, "openai", PICKER_CHOICES.openai);

    await storeCredential(runtime, credentials, "openai", "api_key");
    await assertBrowsable(runtime, "openai", allOpenAi);
    await storeCredential(runtime, credentials, "openai", "oauth");
    await assertBrowsable(runtime, "openai", PICKER_CHOICES.openai);
  });
});

test("unknown auth does not apply the openai subscription filter", () => {
  const model = { provider: "openai", id: "gpt-4o" };
  const config = normalizeTlhModelVisibilityConfig({});
  const oauthRuntime = {
    getAvailableSnapshot: () => [],
    getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
    getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
    isUsingOAuth: (providerId) => providerId === "openai",
  };
  const oauthRegistry = {
    ...oauthRuntime,
    getAvailableSnapshot: undefined,
    isUsingOAuth: (candidate) => candidate.provider === "openai",
  };
  assert.equal(isTlhModelHidden(model, config, oauthRuntime), true);
  assert.equal(isTlhModelHidden(model, config, oauthRegistry), true);
  assert.equal(
    isTlhModelHidden({ provider: "openai", id: "gpt-7-future" }, config, oauthRuntime),
    false,
  );
  for (const source of [
    undefined,
    {},
    { ...oauthRuntime, getProviderAuthStatus: () => undefined },
    { ...oauthRuntime, getProviderAuthStatus: () => ({ source: "runtime" }) },
    // Stale OAuth metadata never outranks the current public auth status.
    { ...oauthRuntime, getProviderAuthStatus: () => ({ configured: false }) },
    { ...oauthRuntime, getProviderAuthStatus: () => ({ configured: false, source: "stored" }) },
    { ...oauthRuntime, getProviderAuthStatus: () => ({ configured: true, source: "environment" }) },
    { ...oauthRuntime, getProviderAuthStatus: () => ({ configured: true }) },
    { ...oauthRuntime, getProviderAuthStatus: () => ({ source: "stored" }) },
    {
      ...oauthRuntime,
      isUsingOAuth: () => {
        throw new Error("unavailable");
      },
    },
  ]) {
    assert.equal(isTlhModelHidden(model, config, source), false);
  }
});

test("openai subscription hides respect user visibility and exact canonical selection", async (t) => {
  const modelVisibility = {
    visible: ["openai/gpt-4o"],
    hidden: ["openai/gpt-6.3-astra"],
  };
  await withStockRuntime(t, { tlh: { modelVisibility } }, async (runtime, credentials) => {
    await storeCredential(runtime, credentials, "openai", "oauth");
    await assertBrowsable(runtime, "openai", ["gpt-4o", "gpt-6.2-sol"]);

    const interactiveMode = Object.create(InteractiveMode.prototype);
    interactiveMode.runtimeHost = { session: { scopedModels: [], modelRuntime: runtime } };
    interactiveMode.showStatus = () => {
      throw new Error("unexpected catalog refresh status");
    };
    const match = await interactiveMode.findExactModelMatch("openai/gpt-5.5");
    assert.equal(`${match?.provider}/${match?.id}`, "openai/gpt-5.5");

    // Refresh-only discovery: the first cached read is empty.
    const prototype = Object.getPrototypeOf(runtime);
    const key = Symbol.for("tlh.modelVisibilityRuntimeGetAvailableSnapshotOriginal");
    const original = prototype[key];
    let refreshed = false;
    runtime.getAvailableSnapshot = () => [];
    prototype[key] = function () {
      return refreshed ? original.call(this) : [];
    };
    runtime.refresh = async () => {
      refreshed = true;
      return { aborted: false, errors: new Map() };
    };
    interactiveMode.showStatus = () => {};
    try {
      const refreshedMatch = await interactiveMode.findExactModelMatch("openai/gpt-5.5");
      assert.equal(`${refreshedMatch?.provider}/${refreshedMatch?.id}`, "openai/gpt-5.5");
    } finally {
      prototype[key] = original;
    }
  });
});

test("an API key leaves all 39 stock openai chat models browsable", async (t) => {
  await withStockRuntime(t, {}, async (runtime, credentials) => {
    await storeCredential(runtime, credentials, "openai", "api_key");
    assert.equal(ids(await runtime.getAvailable(), "openai").length, 39);
  });
});
