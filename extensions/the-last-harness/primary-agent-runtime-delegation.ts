import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { projectAgentModelResolver } from "../shared/project-agent-model.js";
import { isRecord } from "./common.js";
import { applyProviderAwareSubagentModels } from "./model-defaults.js";
import {
  collectSubagentTargets,
  isEmbeddedSubagentTarget,
} from "../the-last-harness-subagent-safety.mjs";
import type { AgentPrompt, SubagentMetadata } from "./types.js";

export type ActiveModel = NonNullable<ExtensionContext["model"]>;

export function primaryToolAllowlist(primary: AgentPrompt | undefined): string[] {
  return primary?.tools.length
    ? primary.tools
    : ["read", "grep", "find", "ls", "bash", "subagent", "subagent_supervisor"];
}

function matchesSubagentName(value: unknown, target: string): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === target;
}

export function subagentCallTargetsAgent(input: unknown, target: string): boolean {
  return subagentCallTargetsMatching(input, (agent) => matchesSubagentName(agent, target));
}

export function rushResumeDelegationReason(): string {
  return "TLH Rush may not use subagent action=resume because resuming by run id or index can continue a prior developer subagent without an explicit safe target. Rush must edit directly or start a new allowed subagent with an explicit agent target.";
}

export function rushSteerDelegationReason(): string {
  return "TLH Rush may not use subagent action=steer because an opaque steer carries no agent field, so TLH cannot prove the steered child is not a developer subagent. Rush must edit directly.";
}

export function rushDeveloperDelegationReason(): string {
  return "TLH Rush may not delegate implementation to developer. Rush must edit directly; use code-reviewer, repo-scout, diff-summarizer, librarian, or oracle only when Rush prompt rules allow it.";
}

export function collectSubagentCallTargetsMatching(
  input: unknown,
  predicate: (agent: string) => boolean,
): string[] {
  return collectSubagentTargets(input).filter((agent) => predicate(agent));
}

function subagentCallTargetsMatching(
  input: unknown,
  predicate: (agent: string) => boolean,
): boolean {
  return collectSubagentCallTargetsMatching(input, predicate).length > 0;
}

/**
 * Generic provider-aware defaults must never rewrite an embedded definition.
 * The only mutable exception is OpenRouter's omitted-model session inheritance.
 */
export function applyProviderAwareModelsToNonProjectTargets(
  input: unknown,
  agents: ReadonlyMap<string, SubagentMetadata>,
  availableModels: Parameters<typeof applyProviderAwareSubagentModels>[2],
  currentProvider: string | undefined,
  currentModel: Parameters<typeof applyProviderAwareSubagentModels>[4],
  options: Parameters<typeof applyProviderAwareSubagentModels>[5],
): void {
  if (!isRecord(input)) return;
  // applyProviderAwareSubagentModels also walks `tasks`; only use it for a
  // single target here, then handle task targets individually so an embedded
  // definition can never be rewritten and generic tasks are not visited twice.
  if (
    (!Array.isArray(input.tasks) || input.tasks.length === 0) &&
    !isEmbeddedSubagentTarget(input.agent)
  ) {
    applyProviderAwareSubagentModels(
      input,
      agents,
      availableModels,
      currentProvider,
      currentModel,
      options,
    );
    return;
  }
  if (!Array.isArray(input.tasks)) return;
  for (const task of input.tasks) {
    if (isRecord(task) && !isEmbeddedSubagentTarget(task.agent)) {
      applyProviderAwareSubagentModels(
        task,
        agents,
        availableModels,
        currentProvider,
        currentModel,
        options,
      );
    }
  }
}

export function applyOpenRouterModelToProjectTargets(
  input: unknown,
  projectTargets: readonly string[],
  currentModel: ActiveModel | undefined,
): void {
  if (!isRecord(input)) return;
  const resolveModel = projectAgentModelResolver(projectTargets, currentModel);
  if (!resolveModel) return;
  const apply = (target: unknown): void => {
    if (!isRecord(target)) return;
    const model = resolveModel(target.agent, target.model);
    if (model) target.model = model;
  };
  apply(input);
  if (Array.isArray(input.tasks)) {
    for (const task of input.tasks) apply(task);
  }
}
