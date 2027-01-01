import * as fs from "node:fs";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type NormalizedBuildSystemPromptOptions,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { registerNativeSupervisorClient } from "../../supervisor/native-supervisor-channel.ts";
import {
  takeChildMessageRequests,
  writeChildMessageRequestToDir,
  type ChildMessageRequest,
  type ResumeRequest,
  type SteerRequest,
} from "../background/control-channel.ts";
import {
  SUBAGENT_CHILD_AGENT_ENV,
  SUBAGENT_CHILD_INDEX_ENV,
  SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV,
  SUBAGENT_PROJECT_AGENT_GUIDANCE_ENV,
  SUBAGENT_RUN_ID_ENV,
  SUBAGENT_STEER_INBOX_ENV,
  SUBAGENT_SUPERVISOR_BRIDGE_ENV,
  SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV,
  SUBAGENT_TK_TICKET_ID_ENV,
} from "./pi-args.ts";
import {
  blockForcedSystemPrompt,
  CHILD_SUBAGENT_BOUNDARY_INSTRUCTIONS,
  CHILD_SUBAGENT_EXPLICIT_RUNTIME_SECTION,
  setStructuredChildPromptRuntime,
} from "../../../../shared/subagent-child-boundary.ts";
import {
  formatProjectAgentGuidance,
  inventoryProjectAgentGuidance,
  PACKAGED_MINOR_AGENT_ROLES,
} from "../../../../shared/project-agent-guidance.ts";
import { normalizeTicketId } from "./ticket-context.ts";

export { CHILD_SUBAGENT_BOUNDARY_INSTRUCTIONS };

const SUBAGENT_INHERIT_PROJECT_CONTEXT_ENV = "PI_SUBAGENT_INHERIT_PROJECT_CONTEXT";
const SUBAGENT_INHERIT_SKILLS_ENV = "PI_SUBAGENT_INHERIT_SKILLS";

/** Neutral fallback for custom/project agents whose prompt has no role guidance. */
export const NATIVE_SUPERVISOR_GUIDANCE = [
  "Native supervisor coordination:",
  "The inherited thread is reference-only. Do not continue that conversation or send questions, status updates, or completion handoffs to the supervisor in normal assistant text.",
  "",
  "Use `contact_supervisor` when you need supervisor coordination:",
  '- Need a decision, blocked, approval, or product/API/scope clarification: contact_supervisor({ reason: "need_decision", message: "<question>" })',
  "- Blocking supervisor requests durably pause the child. Once that blocking tool call starts, this OS process will stop; no child process keeps running during the pause.",
  "- The parent must explicitly resume the paused child unchanged, resume it with guidance, or cancel it. Do not retry the request or assume the same child process will still be live.",
  '- Meaningful progress or an unexpected discovery that changes the plan: contact_supervisor({ reason: "progress_update", message: "UPDATE: <summary>" })',
  "",
  "Do not use contact_supervisor for routine completion handoffs. If no coordination is needed, return a focused task result.",
].join("\n");

const SUBAGENT_ORCHESTRATION_SKILL_NAME_PATTERN = /<name>\s*pi-subagents\s*<\/name>/;
const SUBAGENT_ORCHESTRATION_SKILL_NAME = "pi-subagents";

function readBooleanEnv(name: string): boolean | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  return value !== "0";
}

export function stripSubagentOrchestrationSkill(prompt: string): string {
  return prompt
    .replace(/\n{0,2}<skill\s+name=["']pi-subagents["'][^>]*>[\s\S]*?<\/skill>\n{0,2}/g, "\n\n")
    .replace(/[ \t]*<skill>\s*[\s\S]*?<\/skill>\s*/g, (block) =>
      SUBAGENT_ORCHESTRATION_SKILL_NAME_PATTERN.test(block) ? "" : block,
    );
}

type ChildPromptInheritanceOptions = {
  inheritProjectContext: boolean;
  inheritSkills: boolean;
};

function isOrchestrationSkill(name: string): boolean {
  return name.trim().toLowerCase() === SUBAGENT_ORCHESTRATION_SKILL_NAME;
}

function sanitizePromptOption(value: string | undefined): string | undefined {
  return value === undefined ? undefined : stripSubagentOrchestrationSkill(value);
}

function rewriteStructuredSubagentPrompt(
  systemPromptOptions: NormalizedBuildSystemPromptOptions,
  options: ChildPromptInheritanceOptions,
  projectAgentGuidance: string,
  supervisorGuidance: string,
  tkTicketGuidance: string,
): void {
  blockForcedSystemPrompt(systemPromptOptions);
  if (!options.inheritProjectContext) {
    systemPromptOptions.contextFiles = [];
    delete systemPromptOptions.sections.project_context;
  }

  systemPromptOptions.skills = options.inheritSkills
    ? systemPromptOptions.skills.filter((skill) => !isOrchestrationSkill(skill.name))
    : [];
  if (!options.inheritSkills) {
    delete systemPromptOptions.sections.skills;
  } else if (systemPromptOptions.sections.skills !== undefined) {
    const sanitizedSkills = stripSubagentOrchestrationSkill(systemPromptOptions.sections.skills);
    if (sanitizedSkills.trim()) systemPromptOptions.sections.skills = sanitizedSkills;
    else delete systemPromptOptions.sections.skills;
  }

  systemPromptOptions.customPrompt = sanitizePromptOption(systemPromptOptions.customPrompt);
  systemPromptOptions.appendSystemPrompt =
    sanitizePromptOption(systemPromptOptions.appendSystemPrompt) ?? "";
  for (const [name, content] of Object.entries(systemPromptOptions.sections)) {
    if (name === CHILD_SUBAGENT_EXPLICIT_RUNTIME_SECTION) continue;
    const sanitized = stripSubagentOrchestrationSkill(content);
    if (sanitized !== content) systemPromptOptions.sections[name] = sanitized;
  }

  // Keep the child runtime in a dedicated structured section. Pi renders custom
  // sections after its standard context, skills, and cwd sections, so the
  // stable safety boundary remains after those sections without replacing or
  // reparsing the rendered system prompt.
  setStructuredChildPromptRuntime(systemPromptOptions.sections, "explicit", [
    projectAgentGuidance,
    supervisorGuidance,
    tkTicketGuidance,
  ]);
}

/** Rewrite a Pi 0.87 structured prompt in place. */
export function rewriteSubagentPrompt(
  systemPromptOptions: NormalizedBuildSystemPromptOptions,
  options: ChildPromptInheritanceOptions,
  projectAgentGuidance = "",
  supervisorGuidance = "",
  tkTicketGuidance = "",
): void {
  rewriteStructuredSubagentPrompt(
    systemPromptOptions,
    options,
    projectAgentGuidance,
    supervisorGuidance,
    tkTicketGuidance,
  );
}

function formatSteerMessage(request: SteerRequest): string {
  return [
    "Mid-run steering from the parent orchestrator:",
    "",
    request.message,
    "",
    "Incorporate this guidance at the next safe point. Do not restart the task unless the guidance explicitly asks you to.",
  ].join("\n");
}

function formatResumeMessage(request: ResumeRequest): string {
  return [
    "Resume follow-up from the parent orchestrator:",
    "",
    request.message,
    "",
    "Continue the current task with this follow-up at the next safe point. Do not restart the task unless the follow-up explicitly asks you to.",
  ].join("\n");
}

function formatChildMessage(request: ChildMessageRequest): string {
  return request.type === "resume" ? formatResumeMessage(request) : formatSteerMessage(request);
}

function resolveChildProjectAgentGuidance(cwd: string): string {
  const childAgentName = process.env[SUBAGENT_CHILD_AGENT_ENV];
  const childRole = PACKAGED_MINOR_AGENT_ROLES.find((role) => role === childAgentName);
  if (!childRole || process.env[SUBAGENT_PROJECT_AGENT_GUIDANCE_ENV] !== "1") return "";

  const inventory = inventoryProjectAgentGuidance(cwd, getAgentDir());
  return formatProjectAgentGuidance(inventory, childRole);
}

function hasNativeSupervisorMetadata(): boolean {
  const required = [
    SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV,
    SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV,
    SUBAGENT_RUN_ID_ENV,
    SUBAGENT_CHILD_AGENT_ENV,
  ];
  if (required.some((name) => !process.env[name]?.trim())) return false;
  const childIndex = process.env[SUBAGENT_CHILD_INDEX_ENV]?.trim();
  return childIndex !== undefined && /^\d+$/.test(childIndex);
}

function resolveChildTkTicketId(): string | undefined {
  const childAgentName = process.env[SUBAGENT_CHILD_AGENT_ENV];
  if (childAgentName !== "developer" || process.env[SUBAGENT_PROJECT_AGENT_GUIDANCE_ENV] !== "1")
    return undefined;
  return normalizeTicketId(process.env[SUBAGENT_TK_TICKET_ID_ENV]).ticketId;
}

function formatChildTkTicketGuidance(ticketId: string): string {
  return [
    "Developer ticket assignment:",
    `Ticket ID: ${ticketId}`,
    `Before making any changes, treat the injected \`## Ticket ${ticketId}\` body as the source of truth. You may run \`tk show ${ticketId}\` only to re-read it.`,
  ].join("\n");
}

/**
 * Extract the exact approved ticket body that dispatch appended to the initial
 * task via `injectTicketBody`. A repeated heading, in the task or the body,
 * makes the boundary ambiguous, so no snapshot is returned and the Developer
 * stops instead of trusting a partial body.
 */
function extractApprovedTicketBody(prompt: string, ticketId: string): string | undefined {
  const marker = `\n\n## Ticket ${ticketId}\n`;
  const index = prompt.indexOf(marker);
  if (index === -1 || index !== prompt.lastIndexOf(marker)) return undefined;
  const body = prompt.slice(index + marker.length);
  return body.trim() ? body : undefined;
}

// Long tasks reach Pi as `@task.md`, which Pi expands to this wrapper.
const PI_FILE_ARGUMENT_PREFIX = '<file name="';
const PI_FILE_ARGUMENT_SUFFIX = "\n</file>\n";

function unwrapPiFileArgument(text: string): string {
  return text.startsWith(PI_FILE_ARGUMENT_PREFIX) && text.endsWith(PI_FILE_ARGUMENT_SUFFIX)
    ? text.slice(0, -PI_FILE_ARGUMENT_SUFFIX.length)
    : text;
}

function userMessageText(entry: SessionEntry): string | undefined {
  if (entry.type !== "message" || entry.message.role !== "user") return undefined;
  const { content } = entry.message;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
    .join("");
}

/**
 * Restore the approved ticket body from persisted session history. Pi keeps
 * every entry across compaction and resumed children reuse their session, so
 * the first ticketed user prompt on the active branch is the approved task.
 */
function resolveApprovedTicketBodyFromSession(
  sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch"> | undefined,
  ticketId: string,
): string | undefined {
  let branch: SessionEntry[];
  try {
    branch = sessionManager?.getBranch() ?? [];
  } catch {
    return undefined;
  }
  if (!Array.isArray(branch)) return undefined;
  const marker = `\n\n## Ticket ${ticketId}\n`;
  for (const entry of branch) {
    const text = entry ? userMessageText(entry) : undefined;
    if (text?.includes(marker))
      return extractApprovedTicketBody(unwrapPiFileArgument(text), ticketId);
  }
  return undefined;
}

function formatDeveloperCompactionReminder(
  ticketId: string,
  approvedBody: string | undefined,
): string {
  if (approvedBody === undefined) {
    return [
      "Developer scope reminder after compaction:",
      `The approved ticket body is unavailable for comparison. A \`tk show ${ticketId}\` reread never authorizes scope by itself; stop and ask the architect to confirm the approved scope before continuing.`,
    ].join("\n");
  }
  return [
    "Developer scope reminder after compaction:",
    `Re-run \`tk show ${ticketId}\` and compare it with the approved ticket body below. A reread never authorizes scope by itself; if the scope differs, stop and ask the architect to resolve the conflict before continuing. An explicit later architect decision in this session takes precedence over this snapshot.`,
    "",
    "Approved ticket body (exact snapshot from the initial task):",
    approvedBody,
  ].join("\n");
}

function resolveChildSupervisorGuidance(): string {
  if (process.env[SUBAGENT_SUPERVISOR_BRIDGE_ENV] === "0") return "";
  // Canonical packaged minor prompts already carry role-specific guidance. The
  // parent-verified provenance sentinel prevents same-name custom agents from
  // being mistaken for those prompts.
  if (process.env[SUBAGENT_PROJECT_AGENT_GUIDANCE_ENV] === "1") return "";
  return hasNativeSupervisorMetadata() ? NATIVE_SUPERVISOR_GUIDANCE : "";
}

function registerSteeringInbox(pi: ExtensionAPI): void {
  const steerInbox = process.env[SUBAGENT_STEER_INBOX_ENV]?.trim();
  if (!steerInbox) return;
  const sendUserMessage =
    typeof pi.sendUserMessage === "function" ? pi.sendUserMessage.bind(pi) : undefined;
  if (!sendUserMessage) return;

  let canSteer = false;
  let disposed = false;
  let flushing = false;
  let started = false;
  let watcher: fs.FSWatcher | undefined;
  let interval: NodeJS.Timeout | undefined;
  const flush = (): void => {
    if (disposed || flushing || !canSteer) return;
    flushing = true;
    try {
      for (const request of takeChildMessageRequests(steerInbox)) {
        try {
          sendUserMessage(formatChildMessage(request), { deliverAs: "steer" });
        } catch {
          writeChildMessageRequestToDir(steerInbox, request);
          break;
        }
      }
    } finally {
      flushing = false;
    }
  };
  const start = (): void => {
    if (started || disposed) return;
    try {
      fs.mkdirSync(steerInbox, { recursive: true });
    } catch {
      return;
    }
    started = true;
    try {
      watcher = fs.watch(steerInbox, () => flush());
      watcher.on("error", () => {});
    } catch {
      watcher = undefined;
    }
    interval = setInterval(flush, 250);
    interval.unref?.();
  };
  const activate = (): void => {
    start();
    canSteer = true;
    flush();
  };

  pi.on("session_start", () => start());
  pi.on("message_start", activate);
  pi.on("message_update", activate);
  pi.on("message_end", activate);
  pi.on("tool_execution_start", activate);
  pi.on("tool_execution_end", activate);
  pi.on("turn_end", activate);
  pi.on("session_shutdown", () => {
    disposed = true;
    try {
      watcher?.close();
    } catch {
      // Watcher shutdown is best-effort.
    }
    if (interval) clearInterval(interval);
  });
}

export default function registerSubagentPromptRuntime(pi: ExtensionAPI): void {
  registerSteeringInbox(pi);
  let nativeSupervisorClientRegistered = false;
  let projectAgentGuidanceSnapshot = "";
  let supervisorGuidanceSnapshot = "";
  let tkTicketGuidanceSnapshot = "";
  let tkTicketIdSnapshot: string | undefined;
  const handleSessionStart = (_event: unknown, ctx: { cwd: string }): void => {
    if (!nativeSupervisorClientRegistered) {
      nativeSupervisorClientRegistered = true;
      registerNativeSupervisorClient(pi);
    }
    projectAgentGuidanceSnapshot = resolveChildProjectAgentGuidance(ctx.cwd);
    supervisorGuidanceSnapshot = resolveChildSupervisorGuidance();
    tkTicketIdSnapshot = resolveChildTkTicketId();
    tkTicketGuidanceSnapshot = tkTicketIdSnapshot
      ? formatChildTkTicketGuidance(tkTicketIdSnapshot)
      : "";
  };
  pi.on("session_start", handleSessionStart);
  // Pi emits agent_end to extensions before it checks for threshold compaction
  // after the final response, so this is true only for compaction between turns.
  let agentRunActive = false;
  pi.on("agent_start", () => {
    agentRunActive = true;
  });
  pi.on("agent_end", () => {
    agentRunActive = false;
  });
  pi.on("session_compact", (event, ctx) => {
    if (!tkTicketIdSnapshot) return;
    const approvedBody = resolveApprovedTicketBodyFromSession(
      ctx?.sessionManager,
      tkTicketIdSnapshot,
    );
    pi.sendMessage(
      {
        customType: "tlh-developer-scope-reminder",
        content: formatDeveloperCompactionReminder(tkTicketIdSnapshot, approvedBody),
        display: true,
      },
      // Steering reaches the model before its next response: the overflow retry
      // or the next turn of a run compacting between tool turns. A `-p` child
      // never drains nextTurn mid-run. Compaction outside a run must use
      // nextTurn: it joins the next real prompt, while steering would make Pi's
      // post-compaction queue look nonempty and start an extra assistant turn.
      { deliverAs: event.willRetry || agentRunActive ? "steer" : "nextTurn" },
    );
  });
  pi.on("before_agent_start", (event) => {
    const projectInheritance = readBooleanEnv(SUBAGENT_INHERIT_PROJECT_CONTEXT_ENV) ?? true;
    const skillsInheritance = readBooleanEnv(SUBAGENT_INHERIT_SKILLS_ENV) ?? true;
    rewriteSubagentPrompt(
      event.systemPromptOptions,
      { inheritProjectContext: projectInheritance, inheritSkills: skillsInheritance },
      projectAgentGuidanceSnapshot,
      supervisorGuidanceSnapshot,
      tkTicketGuidanceSnapshot,
    );
    return undefined;
  });
}
