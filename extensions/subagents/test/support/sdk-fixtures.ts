import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { buildAsyncRunnerPlan } from "../../src/runs/background/async-execution.ts";
import {
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import {
  createProvider,
  fauxProvider,
  type Api,
  type Credential,
  type CredentialStore,
  type Model,
  type Provider,
} from "@earendil-works/pi-ai";
import { createPlainTheme } from "./themes.ts";
import { createEventBus } from "./helpers.ts";

const testModelRuntimeAuthDir = fs.mkdtempSync(path.join(os.tmpdir(), "tlh-subagents-test-auth-"));
const testModelRuntimeAuthPath = path.join(testModelRuntimeAuthDir, "auth.json");
let testModelRuntimeAuthCleaned = false;
function cleanupTestModelRuntimeAuth(): void {
  if (testModelRuntimeAuthCleaned) return;
  testModelRuntimeAuthCleaned = true;
  try {
    fs.rmSync(testModelRuntimeAuthDir, { recursive: true, force: true });
  } catch {
    // Process exit cleanup is best effort after the test runtime is gone.
  }
}
process.once("exit", cleanupTestModelRuntimeAuth);

const testModelRuntime = await ModelRuntime.create({
  authPath: testModelRuntimeAuthPath,
  modelsPath: null,
  allowModelNetwork: false,
  refreshOnCreate: false,
});

export type TestEventName =
  | "tool_call"
  | "session_start"
  | "message_start"
  | "message_update"
  | "message_end"
  | "tool_execution_start"
  | "tool_execution_end"
  | "turn_end"
  | "session_shutdown"
  | "context"
  | "before_agent_start";
export type TestEventPayload = Record<string, unknown>;
export type TestEventResult = object | void | Promise<object | void>;
export type TestEventHandler = (payload: TestEventPayload) => TestEventResult;

export interface TestEventRegistration {
  on(event: TestEventName, handler: TestEventHandler): () => void;
}

export type ExtensionAPIOverrides = Partial<Omit<ExtensionAPI, "on">> & {
  /**
   * Test-only registration seam for the overloaded upstream `ExtensionAPI.on`.
   * `makeExtensionAPI` validates the event name and callable handler before
   * adapting it to this deliberately payload-only recorder.
   */
  on?: TestEventRegistration["on"];
};

const defaultExtensionAPI = {
  registerTool(_tool: unknown): void {},
  registerCommand(_name: string, _options: unknown): void {},
  registerShortcut(_shortcut: string, _options: unknown): void {},
  registerFlag(_name: string, _options: unknown): void {},
  getFlag(_name: string): boolean | string | undefined {
    return undefined;
  },
  registerMessageRenderer(_customType: string, _renderer: unknown): void {},
  registerMarkdownTransformer(_transformer: unknown): void {},
  registerEntryRenderer(_customType: string, _renderer: unknown): void {},
  sendMessage(_message: unknown, _options?: unknown): void {},
  sendUserMessage(_content: unknown, _options?: unknown): void {},
  appendEntry(_customType: string, _data?: unknown): void {},
  appendUsage(_record: unknown): void {},
  setSessionName(_name: string): void {},
  getSessionName(): string | undefined {
    return undefined;
  },
  setLabel(_entryId: string, _label: string | undefined): void {},
  exec(_command: string, _args: string[], _options?: unknown): Promise<never> {
    return Promise.reject(new Error("test ExtensionAPI exec was not configured"));
  },
  getActiveTools(): string[] {
    return [];
  },
  getAllTools(): never[] {
    return [];
  },
  setActiveTools(_toolNames: string[]): void {},
  getCommands(): never[] {
    return [];
  },
  setModel(_model: unknown): Promise<boolean> {
    return Promise.resolve(false);
  },
  getThinkingLevel(): "off" {
    return "off";
  },
  setThinkingLevel(_level: unknown): void {},
  registerProvider(_provider: unknown, _config?: unknown): void {},
  unregisterProvider(_name: string): void {},
  getSettings() {
    return {};
  },
  registerMcpServer(_name: string, _config: unknown): void {},
  unregisterMcpServer(_name: string): void {},
  getMcpServers(): never[] {
    return [];
  },
  registerVirtualModel(_model: unknown): void {},
  unregisterVirtualModel(_provider: string, _id: string): void {},
  registerToolRenderer(_resolver: unknown): void {},
  registerPendingNamespace(_namespace: unknown, _ready: Promise<unknown>): void {},
  getPendingNamespaces: () => [],
} satisfies Omit<ExtensionAPI, "on" | "events">;

type TestModelProvider = {
  provider: string;
  models: readonly Model<Api>[];
  authenticated?: boolean;
};

interface TestModelRuntimeFixture {
  runtime: ModelRuntime;
  registry: ModelRegistry;
}

function createTestCredentialStore(providerIds: readonly string[]): CredentialStore {
  const credentials = new Map<string, Credential>(
    providerIds.map((providerId) => [providerId, { type: "api_key", key: "tlh-test-only" }]),
  );
  const tails = new Map<string, Promise<void>>();

  function enqueue<T>(providerId: string, operation: () => Promise<T>): Promise<T> {
    const previous = tails.get(providerId) ?? Promise.resolve();
    const result = previous.then(operation);
    tails.set(
      providerId,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  return {
    async read(providerId: string): Promise<Credential | undefined> {
      return credentials.get(providerId);
    },
    async list() {
      return [...credentials].map(([providerId, credential]) => ({
        providerId,
        type: credential.type,
      }));
    },
    modify(providerId, operation) {
      return enqueue(providerId, async () => {
        const next = await operation(credentials.get(providerId));
        if (next !== undefined) credentials.set(providerId, next);
        return credentials.get(providerId);
      });
    },
    delete(providerId) {
      return enqueue(providerId, async () => {
        credentials.delete(providerId);
      });
    },
  };
}

function createTestModelProvider(providerId: string, models: readonly Model<Api>[]): Provider {
  if (models.length === 0) throw new Error(`Test model provider ${providerId} needs a model`);
  if (models.some((model) => model.provider !== providerId)) {
    throw new Error(`Test model provider ${providerId} received a model from another provider`);
  }

  // The provider implementation is never called by these integration tests;
  // fauxProvider supplies a complete, typed hermetic stream owner so the
  // ModelRuntime/ModelRegistry remain real SDK instances without network I/O.
  const streamOwner = fauxProvider({ provider: `tlh-fixture-stream-${providerId}` });
  return createProvider({
    id: providerId,
    name: providerId,
    baseUrl: models[0].baseUrl,
    auth: {
      apiKey: {
        name: "TLH test credential",
        resolve: async ({ credential }) =>
          credential?.type === "api_key" && credential.key
            ? { auth: { apiKey: credential.key }, source: "stored" }
            : undefined,
      },
    },
    models,
    api: {
      stream: streamOwner.provider.stream,
      streamSimple: streamOwner.provider.streamSimple,
    },
  });
}

async function createTestModelRuntimeFixture(
  providers: readonly TestModelProvider[],
): Promise<TestModelRuntimeFixture> {
  const authenticatedProviderIds = providers
    .filter((provider) => provider.authenticated !== false)
    .map((provider) => provider.provider);
  const runtime = await ModelRuntime.create({
    credentials: createTestCredentialStore(authenticatedProviderIds),
    allowModelNetwork: false,
    modelsPath: null,
    refreshOnCreate: false,
  });
  const registered = new Set<string>();
  for (const provider of providers) {
    if (registered.has(provider.provider)) {
      throw new Error(`Duplicate test model provider ${provider.provider}`);
    }
    registered.add(provider.provider);
    runtime.registerNativeProvider(createTestModelProvider(provider.provider, provider.models));
  }
  await runtime.refresh({ allowNetwork: false });
  return { runtime, registry: new ModelRegistry(runtime) };
}

/**
 * Builds a per-test real ModelRuntime/ModelRegistry pair with static models,
 * isolated in-memory credentials, and no network-capable refresh.
 */
export async function makeModelRegistryContext(
  cwd: string,
  providers: readonly TestModelProvider[],
): Promise<{ context: ExtensionContext; runtime: ModelRuntime; registry: ModelRegistry }> {
  const fixture = await createTestModelRuntimeFixture(providers);
  const context = makeMinimalCtx(cwd);
  context.modelRegistry = fixture.registry;
  return { context, ...fixture };
}

/**
 * Creates a minimal AsyncExecutionContext for tests of buildAsyncRunnerPlan
 * and executeAsyncSingle. The `pi` field receives a fresh,
 * isolated functional EventBus from makeExtensionAPI(); the tested code paths
 * only access pi.events.emit() and only after precondition guards that fire before pi is used.
 *
 * Typed from buildAsyncRunnerPlan's parameter context (AsyncExecutionContext) so that
 * newly required fields surface here rather than at each call site.
 */
type AsyncExecutionContext = Parameters<typeof buildAsyncRunnerPlan>[1]["ctx"];

export function makeAsyncCtx(
  cwd: string,
  overrides: Partial<AsyncExecutionContext> = {},
): AsyncExecutionContext {
  return {
    pi: makeExtensionAPI(),
    cwd,
    currentSessionId: "session-1",
    currentModel: undefined,
    modelScope: undefined,
    ...overrides,
  };
}

/**
 * Creates a complete no-UI context fixture from the upstream SDK contracts.
 * SessionManager and ModelRegistry are real owner instances; only their
 * externally observable test values are replaced.
 */
function createMinimalUiContext(): ExtensionUIContext {
  const ui: ExtensionUIContext = {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: () => {},
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: async <T>(_factory: unknown, _options?: unknown): Promise<T> => {
      throw new Error("test UI context does not support custom components");
    },
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    theme: createPlainTheme(),
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "test UI context has no themes" }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  };
  return ui;
}

/**
 * Creates a minimal ExtensionContext for test fixtures while preserving the
 * complete upstream SDK contracts at every nested boundary.
 */
export function makeMinimalCtx(cwd: string): ExtensionContext {
  const sessionManager = SessionManager.inMemory(cwd);
  sessionManager.getSessionId = () => "session-123";
  sessionManager.getSessionFile = () => undefined;

  return {
    cwd,
    mode: "json",
    hasUI: false,
    ui: createMinimalUiContext(),
    sessionManager,
    modelRegistry: new ModelRegistry(testModelRuntime),
    model: undefined,
    scopedModels: [],
    isIdle: () => true,
    isProjectTrusted: () => false,
    signal: undefined,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
    getContextUsage: () => undefined,
    compact: () => {},
    getSystemPrompt: () => "",
  };
}

function isTestEventName(value: string): value is TestEventName {
  return (
    value === "tool_call" ||
    value === "session_start" ||
    value === "message_start" ||
    value === "message_update" ||
    value === "message_end" ||
    value === "tool_execution_start" ||
    value === "tool_execution_end" ||
    value === "turn_end" ||
    value === "session_shutdown" ||
    value === "context" ||
    value === "before_agent_start"
  );
}

type RegisteredExtensionHandler = (
  payload: TestEventPayload,
  context: ExtensionContext,
) => TestEventResult;

function isRegisteredExtensionHandler(value: unknown): value is RegisteredExtensionHandler {
  return typeof value === "function";
}

let testExtensionContext: ExtensionContext | undefined;
function getTestExtensionContext(): ExtensionContext {
  return (testExtensionContext ??= makeMinimalCtx(process.cwd()));
}

/**
 * Creates a complete, typed ExtensionAPI owner object with inert defaults.
 * Non-event overrides are checked against the upstream ExtensionAPI. The
 * overloaded `on` method is an explicit test-only adapter: it accepts only
 * runtime events exercised by these tests, narrows the registered value to a
 * callable handler, and records payload-only callbacks for direct invocation.
 */
export function makeExtensionAPI(overrides: ExtensionAPIOverrides = {}): ExtensionAPI {
  const { on: testOn, events: overrideEvents, ...extensionOverrides } = overrides;
  const on: ExtensionAPI["on"] = (event: string, handler: unknown): (() => void) => {
    if (!testOn || !isTestEventName(event)) return () => {};
    if (!isRegisteredExtensionHandler(handler)) return () => {};
    return testOn(event, (payload) => handler(payload, getTestExtensionContext()));
  };
  return {
    ...defaultExtensionAPI,
    ...extensionOverrides,
    on,
    events: overrideEvents ?? createEventBus(),
  };
}
