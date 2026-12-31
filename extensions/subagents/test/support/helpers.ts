// Keep this module free of runtime Pi imports. SDK-backed contexts live in sdk-fixtures.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMockPi as _createMockPi } from "./mock-pi.ts";
import type { MockPi } from "./mock-pi.ts";
import type { AgentConfig } from "../../src/agents/agents.ts";
import type { SubagentState } from "../../src/shared/types.ts";
import type { RunnerSubagentStep } from "../../src/runs/shared/parallel-utils.ts";
import type { Api, Model } from "@earendil-works/pi-ai";

export type { MockPi };

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createMockPi(): MockPi {
  return _createMockPi();
}

export function createTempDir(prefix = "pi-subagent-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  recordTempDirOwner(dir);
  return dir;
}

// Test-only leak attribution (see VALIDATING.md): when the guard runners set
// TLH_TEMP_DIR_OWNER_LOG, append "<basename>\t<creating file>". Each test file
// runs in its own Node process, so the entry script is the test file (or the
// runner script for detached children).
//
// The entry script is captured once here, at module load before any
// MockPi.install(), because install() rewrites process.argv[1] to the mock CLI
// path; reading argv at call time would attribute every temp dir created while
// the mock is installed to the mock instead of the test file. Write failures
// are ignored.
const testEntryScript = process.argv[1];

function recordTempDirOwner(dir: string): void {
  const logPath = process.env.TLH_TEMP_DIR_OWNER_LOG;
  if (!logPath) return;
  try {
    let owner = "unknown";
    if (testEntryScript) {
      const rel = path.relative(process.cwd(), path.resolve(testEntryScript));
      owner = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : testEntryScript;
    }
    fs.appendFileSync(logPath, `${path.basename(dir)}\t${owner}\n`);
  } catch {
    // Attribution is best effort.
  }
}

export function removeTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Test cleanup is best effort when a fixture already removed the directory.
  }
}

export function createEventBus() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  return {
    on(channel: string, handler: (payload: unknown) => void) {
      const channelListeners = listeners.get(channel) ?? new Set();
      channelListeners.add(handler);
      listeners.set(channel, channelListeners);
      return () => {
        channelListeners.delete(handler);
        if (channelListeners.size === 0) listeners.delete(channel);
      };
    },
    emit(channel: string, payload: unknown) {
      for (const handler of listeners.get(channel) ?? []) handler(payload);
    },
  };
}

export interface CapturedEvent {
  event: string;
  data: unknown;
}

export interface TestExecutorResult<T> {
  content: Array<{ text?: string }>;
  isError?: boolean;
  details?: T;
}

export interface TestExecutor<TResult, TUpdate = unknown> {
  execute(
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    onUpdate: ((result: TUpdate) => void) | undefined,
    ctx: unknown,
  ): Promise<TResult>;
}

export interface TestExecutorModule<TResult, TUpdate = unknown> {
  createSubagentExecutor: (...args: unknown[]) => TestExecutor<TResult, TUpdate>;
}

// AgentConfig is imported from production so test fixtures stay in sync with the
// real shape; exporting it lets test files import the type from this helper.
export type { AgentConfig };

/**
 * Creates a minimal AgentConfig for test fixtures.
 */
export function makeAgent(name: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name,
    description: `Test agent: ${name}`,
    systemPrompt: "",
    systemPromptMode: "replace",
    inheritProjectContext: false,
    inheritSkills: false,
    source: "user",
    filePath: "",
    ...overrides,
  };
}

/**
 * Creates a complete RunnerSubagentStep fixture typed from the production interface.
 * Only `agent` and `task` are required; all optional fields may be supplied via
 * overrides. Defaults `inheritProjectContext` and `inheritSkills` to `false`.
 */
export function makeRunnerStep(
  agent: string,
  task: string,
  overrides: Partial<RunnerSubagentStep> = {},
): RunnerSubagentStep {
  return {
    agent,
    task,
    inheritProjectContext: false,
    inheritSkills: false,
    ...overrides,
  };
}

/**
 * Creates a complete SubagentState fixture with inert runtime services. Tests
 * can override only the state maps relevant to the behavior under inspection.
 */
export function makeSubagentState(overrides: Partial<SubagentState> = {}): SubagentState {
  return {
    baseCwd: process.cwd(),
    currentSessionId: null,
    asyncJobs: new Map(),
    cleanupTimers: new Map(),
    lastUiContext: null,
    poller: null,
    watcher: null,
    resultFileCoalescer: {
      schedule: () => false,
      clear: () => {},
    },
    ...overrides,
  };
}

/**
 * Creates a minimal Model<Api> fixture typed from the production interface.
 * Defaults are inert (zero cost, empty input types). Supply `contextWindow` and
 * other fields via overrides when the test logic depends on them.
 *
 * `api` and `baseUrl` are derived from the effective provider so the fixture
 * stays coherent when `provider` is overridden. Explicit `api` or `baseUrl`
 * values in `overrides` take precedence over the derived values.
 */
export function makeModel(
  id: string,
  overrides: Partial<Model<Api>> & { provider?: string; contextWindow?: number } = {},
): Model<Api> {
  const provider = overrides.provider ?? "anthropic";
  // Derive coherent api/baseUrl from provider so overriding provider to "openai"
  // or "mock" does not leave Anthropic metadata in the fixture.
  const derivedApi: Api =
    provider === "openai"
      ? ("openai-completions" as Api)
      : provider === "anthropic"
        ? ("anthropic-messages" as Api)
        : (provider as Api);
  const derivedBaseUrl =
    provider === "openai"
      ? "https://api.openai.com"
      : provider === "anthropic"
        ? "https://api.anthropic.com"
        : "";
  return {
    id,
    name: id,
    api: derivedApi,
    provider,
    baseUrl: derivedBaseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
    ...overrides,
  };
}

/**
 * Dynamically import a required test module.
 *
 * Relative paths are resolved from the embedded package root. Import failures
 * intentionally propagate: a missing dependency or broken source must fail the
 * suite instead of being converted into a skipped test.
 */
export async function tryImport<T>(specifier: string): Promise<T> {
  if (!specifier.startsWith(".") && !specifier.startsWith("/")) {
    return (await import(specifier)) as T;
  }
  const projectRoot = path.resolve(__dirname, "..", "..");
  const abs = path.resolve(projectRoot, specifier);
  const url = pathToFileURL(abs).href;
  return (await import(url)) as T;
}

export const events = {
  assistantMessage(
    text: string,
    model = "mock/test-model",
    stopReason: "stop" | "tool_use" = "stop",
  ): object {
    return {
      type: "message_end",
      message: {
        role: "assistant",
        content:
          stopReason === "tool_use"
            ? [
                { type: "text", text },
                { type: "toolCall", name: "bash", arguments: { command: "echo test" } },
              ]
            : [{ type: "text", text }],
        model,
        stopReason,
        usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
      },
    };
  },

  /** `toolCallId` mirrors Pi's per-call id so tests can model out-of-order parallel ends. */
  toolStart(toolName: string, args: Record<string, unknown> = {}, toolCallId?: string): object {
    return {
      type: "tool_execution_start",
      toolName,
      args,
      ...(toolCallId ? { toolCallId } : {}),
    };
  },

  /**
   * Streaming assistant delta envelope. It is not a ChildProtocolEvent: runners
   * may only treat it as proof of liveness.
   */
  assistantMessageUpdate(text = "streaming"): object {
    return {
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text }] },
    };
  },

  /** Pi sends the output here first and repeats it in the `toolResult` message. */
  toolEnd(toolName: string, toolCallId?: string, output = ""): object {
    return {
      type: "tool_execution_end",
      toolName,
      result: { content: [{ type: "text", text: output }] },
      isError: false,
      ...(toolCallId ? { toolCallId } : {}),
    };
  },

  toolResult(toolName: string, text: string, isError = false): object {
    return {
      type: "message_end",
      message: {
        role: "toolResult",
        toolName,
        isError,
        content: [{ type: "text", text }],
      },
    };
  },

  compactionStart(reason: "manual" | "threshold" | "overflow" = "manual"): object {
    return { type: "compaction_start", reason };
  },

  compactionEnd(
    reason: "manual" | "threshold" | "overflow" = "manual",
    options: { aborted?: boolean; willRetry?: boolean; errorMessage?: string } = {},
  ): object {
    return {
      type: "compaction_end",
      reason,
      aborted: options.aborted ?? false,
      willRetry: options.willRetry ?? false,
      ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
    };
  },
};
