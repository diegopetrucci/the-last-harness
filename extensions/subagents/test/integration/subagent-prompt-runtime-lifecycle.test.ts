import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Context,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import {
  SUBAGENT_CHILD_AGENT_ENV,
  SUBAGENT_PROJECT_AGENT_GUIDANCE_ENV,
  SUBAGENT_SUPERVISOR_BRIDGE_ENV,
  SUBAGENT_TK_TICKET_ID_ENV,
} from "../../src/runs/shared/pi-args.ts";

const PROMPT_RUNTIME_PATH = fileURLToPath(
  new URL("../../src/runs/shared/subagent-prompt-runtime.ts", import.meta.url),
);
const REMINDER_CUSTOM_TYPE = "tlh-developer-scope-reminder";
const REMINDER_HEADER = "Developer scope reminder after compaction:";
const APPROVED_TICKET_BODY = "Approved scope: only fix the parser.";
const EXPECTED_REMINDER = [
  REMINDER_HEADER,
  "Re-run `tk show tlhf-v4ul` and compare it with the approved ticket body below. A reread never authorizes scope by itself; if the scope differs, stop and ask the architect to resolve the conflict before continuing. An explicit later architect decision in this session takes precedence over this snapshot.",
  "",
  "Approved ticket body (exact snapshot from the initial task):",
  APPROVED_TICKET_BODY,
].join("\n");
const EXPECTED_UNAVAILABLE_REMINDER = [
  REMINDER_HEADER,
  "The approved ticket body is unavailable for comparison. A `tk show tlhf-v4ul` reread never authorizes scope by itself; stop and ask the architect to confirm the approved scope before continuing.",
].join("\n");

interface LifecycleHarness {
  session: AgentSession;
  cwd: string;
  faux: ReturnType<typeof fauxProvider>;
  requestMessages: Array<Context["messages"]>;
  compactionEnds: Array<{
    reason: "manual" | "threshold" | "overflow";
    willRetry: boolean;
    aborted: boolean;
  }>;
  settingsManager: SettingsManager;
  dispose: () => Promise<void>;
}

function recordResponse(
  requestMessages: Array<Context["messages"]>,
  text: string,
  options?: Parameters<typeof fauxAssistantMessage>[1],
): FauxResponseFactory {
  return (context) => {
    requestMessages.push(structuredClone(context.messages));
    return fauxAssistantMessage(text, options);
  };
}

async function createLifecycleHarness(options: {
  contextWindow: number;
  reserveTokens: number;
  responses: FauxResponseFactory[];
  requestMessages: Array<Context["messages"]>;
  seedSession?: (sessionManager: SessionManager) => void;
  seedFiles?: Record<string, string>;
}): Promise<LifecycleHarness> {
  const root = mkdtempSync(path.join(os.tmpdir(), "tlh-subagent-compaction-lifecycle-"));
  const cwd = path.join(root, "cwd");
  const agentDir = path.join(root, "agent");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  for (const [name, content] of Object.entries(options.seedFiles ?? {})) {
    writeFileSync(path.join(cwd, name), content);
  }
  process.env.HOME = agentDir;
  process.env.USERPROFILE = agentDir;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const faux = fauxProvider({
    provider: "faux-subagent-lifecycle",
    models: [{ id: "lifecycle", contextWindow: options.contextWindow, maxTokens: 100 }],
  });
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    authPath: path.join(agentDir, "auth.json"),
  });
  modelRuntime.registerNativeProvider(faux.provider);
  faux.setResponses(options.responses);

  const settingsManager = SettingsManager.inMemory({
    compaction: {
      enabled: true,
      reserveTokens: options.reserveTokens,
      keepRecentTokens: 1,
    },
    retry: { enabled: false },
  });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    additionalExtensionPaths: [PROMPT_RUNTIME_PATH],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "You are a pinned developer lifecycle test agent.",
  });
  await loader.reload();

  let session: AgentSession | undefined;
  try {
    const sessionManager = SessionManager.inMemory(cwd);
    options.seedSession?.(sessionManager);
    session = (
      await createAgentSession({
        cwd,
        agentDir,
        model: faux.getModel(),
        modelRuntime,
        resourceLoader: loader,
        sessionManager,
        settingsManager,
        ...(options.seedFiles ? { tools: ["read"] } : { noTools: "all" as const }),
      })
    ).session;
    const compactionEnds: LifecycleHarness["compactionEnds"] = [];
    session.subscribe((event) => {
      if (event.type !== "compaction_end") return;
      compactionEnds.push({
        reason: event.reason,
        willRetry: event.willRetry,
        aborted: event.aborted,
      });
    });
    await session.bindExtensions({});

    let disposed = false;
    return {
      session,
      cwd,
      faux,
      requestMessages: options.requestMessages,
      compactionEnds,
      settingsManager,
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        try {
          await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        } catch {
          // The session may already be shut down during a failed test.
        }
        try {
          session?.dispose();
        } catch {
          // Disposal is best effort during test teardown.
        }
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    try {
      session?.dispose();
    } catch {
      // Disposal is best effort during setup failure.
    }
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      return (part as { type?: unknown; text?: unknown }).type === "text"
        ? String((part as { text?: unknown }).text ?? "")
        : "";
    })
    .join("");
}

function reminderTexts(messages: readonly unknown[]): string[] {
  return messages.flatMap((message) => {
    if (!message || typeof message !== "object") return [];
    const candidate = message as { content?: unknown };
    const text = contentText(candidate.content);
    return text.includes(REMINDER_HEADER) ? [text] : [];
  });
}

function persistedReminderTexts(session: AgentSession): string[] {
  return session.messages.flatMap((message) => {
    if (message.role !== "custom" || message.customType !== REMINDER_CUSTOM_TYPE) return [];
    return [contentText(message.content)];
  });
}

function assistantCount(session: AgentSession): number {
  return session.messages.filter((message) => message.role === "assistant").length;
}

const ENVIRONMENT_KEYS = [
  "HOME",
  "USERPROFILE",
  "PI_CODING_AGENT_DIR",
  SUBAGENT_CHILD_AGENT_ENV,
  SUBAGENT_PROJECT_AGENT_GUIDANCE_ENV,
  SUBAGENT_SUPERVISOR_BRIDGE_ENV,
  SUBAGENT_TK_TICKET_ID_ENV,
] as const;

it("follows the pinned Pi compaction lifecycle for threshold and overflow reminders", async () => {
  const environment = new Map(ENVIRONMENT_KEYS.map((key) => [key, process.env[key]]));
  const harnesses: LifecycleHarness[] = [];
  process.env[SUBAGENT_CHILD_AGENT_ENV] = "developer";
  process.env[SUBAGENT_PROJECT_AGENT_GUIDANCE_ENV] = "1";
  process.env[SUBAGENT_SUPERVISOR_BRIDGE_ENV] = "0";
  process.env[SUBAGENT_TK_TICKET_ID_ENV] = "tlhf-v4ul";

  try {
    const thresholdRequests: Array<Context["messages"]> = [];
    const threshold = await createLifecycleHarness({
      contextWindow: 500,
      reserveTokens: 450,
      responses: [
        recordResponse(thresholdRequests, "initial response"),
        recordResponse(thresholdRequests, "default summary"),
        recordResponse(thresholdRequests, "after the next real prompt"),
      ],
      requestMessages: thresholdRequests,
    });
    harnesses.push(threshold);

    await threshold.session.prompt(`first prompt\n\n## Ticket tlhf-v4ul\n${APPROVED_TICKET_BODY}`, {
      expandPromptTemplates: false,
    });
    assert.equal(threshold.faux.state.callCount, 2);
    assert.deepEqual(threshold.compactionEnds, [
      { reason: "threshold", willRetry: false, aborted: false },
    ]);
    assert.equal(assistantCount(threshold.session), 1);
    assert.equal(persistedReminderTexts(threshold.session).length, 0);
    const summary = threshold.session.messages.find(
      (message) => message.role === "compactionSummary",
    );
    assert.ok(summary);
    assert.match(String((summary as { summary?: unknown }).summary), /default summary/);

    threshold.settingsManager.setCompactionEnabled(false);
    // The reminder restores the body from the first ticketed prompt in the
    // session history, not from this later prompt's different body.
    await threshold.session.prompt("next real prompt\n\n## Ticket tlhf-v4ul\nChanged scope.", {
      expandPromptTemplates: false,
    });
    assert.equal(threshold.faux.state.callCount, 3);
    assert.equal(assistantCount(threshold.session), 2);
    assert.equal(persistedReminderTexts(threshold.session).length, 1);
    assert.deepEqual(reminderTexts(threshold.requestMessages[2] ?? []), [EXPECTED_REMINDER]);

    const overflowRequests: Array<Context["messages"]> = [];
    const overflow = await createLifecycleHarness({
      contextWindow: 500,
      reserveTokens: 0,
      responses: [
        recordResponse(overflowRequests, "overflow response", {
          stopReason: "error",
          errorMessage: "The request exceeds the context window",
        }),
        recordResponse(overflowRequests, "default overflow summary"),
        recordResponse(overflowRequests, "retried response"),
      ],
      requestMessages: overflowRequests,
    });
    harnesses.push(overflow);

    await overflow.session.prompt("overflow prompt", { expandPromptTemplates: false });
    assert.equal(overflow.faux.state.callCount, 3);
    assert.deepEqual(overflow.compactionEnds, [
      { reason: "overflow", willRetry: true, aborted: false },
    ]);
    assert.equal(persistedReminderTexts(overflow.session).length, 1);
    // The overflow prompt carried no injected ticket body, so the reminder
    // must stop the developer instead of treating a reread as authorization.
    assert.deepEqual(reminderTexts(overflow.requestMessages[2] ?? []), [
      EXPECTED_UNAVAILABLE_REMINDER,
    ]);

    // A resumed child is a new process reusing its persisted session: the
    // ticketed prompt was never seen by this process, but history still has it.
    const resumedRequests: Array<Context["messages"]> = [];
    const resumed = await createLifecycleHarness({
      contextWindow: 500,
      reserveTokens: 0,
      responses: [
        recordResponse(resumedRequests, "resumed overflow response", {
          stopReason: "error",
          errorMessage: "The request exceeds the context window",
        }),
        // The persisted history and the split resume turn are summarized separately.
        recordResponse(resumedRequests, "default resumed summary"),
        recordResponse(resumedRequests, "default resumed turn prefix summary"),
        recordResponse(resumedRequests, "resumed retried response"),
      ],
      requestMessages: resumedRequests,
      seedSession: (sessionManager) => {
        sessionManager.appendMessage({
          role: "user",
          content: [
            { type: "text", text: `first prompt\n\n## Ticket tlhf-v4ul\n${APPROVED_TICKET_BODY}` },
          ],
          timestamp: Date.now(),
        });
      },
    });
    harnesses.push(resumed);

    await resumed.session.prompt("resume prompt", { expandPromptTemplates: false });
    assert.equal(resumed.faux.state.callCount, 4);
    assert.deepEqual(resumed.compactionEnds, [
      { reason: "overflow", willRetry: true, aborted: false },
    ]);
    assert.equal(persistedReminderTexts(resumed.session).length, 1);
    assert.deepEqual(reminderTexts(resumed.requestMessages[3] ?? []), [EXPECTED_REMINDER]);
  } finally {
    for (const harness of harnesses.reverse()) await harness.dispose();
    for (const [key, value] of environment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

it("delivers the reminder to the next response after compaction between tool turns", async () => {
  const environment = new Map(ENVIRONMENT_KEYS.map((key) => [key, process.env[key]]));
  process.env[SUBAGENT_CHILD_AGENT_ENV] = "developer";
  process.env[SUBAGENT_PROJECT_AGENT_GUIDANCE_ENV] = "1";
  process.env[SUBAGENT_SUPERVISOR_BRIDGE_ENV] = "0";
  process.env[SUBAGENT_TK_TICKET_ID_ENV] = "tlhf-v4ul";

  const requests: Array<Context["messages"]> = [];
  const midRun = await createLifecycleHarness({
    contextWindow: 2000,
    reserveTokens: 1400,
    seedFiles: { "large.txt": "lorem ipsum dolor sit amet ".repeat(150) },
    responses: [
      (context) => {
        requests.push(structuredClone(context.messages));
        return fauxAssistantMessage(fauxToolCall("read", { path: "large.txt" }), {
          stopReason: "toolUse",
        });
      },
      recordResponse(requests, "default mid-run summary"),
      recordResponse(requests, "final answer"),
    ],
    requestMessages: requests,
  });

  // Whether Pi compacts again after the final response depends on millisecond
  // timestamps, so keep this run to the one compaction between tool turns.
  midRun.session.subscribe((event) => {
    if (event.type === "compaction_end") midRun.settingsManager.setCompactionEnabled(false);
  });

  try {
    // A `-p` child gets this one prompt. Pi compacts after the large tool
    // result and before the next response, inside the same run.
    await midRun.session.prompt(`first prompt\n\n## Ticket tlhf-v4ul\n${APPROVED_TICKET_BODY}`, {
      expandPromptTemplates: false,
    });
    assert.deepEqual(midRun.compactionEnds, [
      { reason: "threshold", willRetry: false, aborted: false },
    ]);
    assert.equal(midRun.faux.state.callCount, 3);
    assert.deepEqual(reminderTexts(requests[0] ?? []), []);
    assert.deepEqual(reminderTexts(requests[2] ?? []), [EXPECTED_REMINDER]);
    assert.equal(persistedReminderTexts(midRun.session).length, 1);
    const last = midRun.session.messages.at(-1);
    assert.equal(last?.role, "assistant");
    assert.equal(contentText(last?.content), "final answer");
  } finally {
    await midRun.dispose();
    for (const [key, value] of environment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
