/** Resolve inheritance only for targets already authorized by the caller. */
export function projectAgentModelResolver(
  targets: readonly string[],
  currentModel: { provider: string; id: string } | undefined,
) {
  if (!targets.length || currentModel?.provider !== "openrouter") return undefined;
  const authorized = new Set(targets);
  const inherited = `${currentModel.provider}/${currentModel.id}`;
  return (agent: unknown, model: unknown): string | undefined => {
    if (typeof agent !== "string" || !authorized.has(agent.trim())) return undefined;
    const requested = typeof model === "string" ? model.trim() : "";
    return requested && requested !== "inherit" ? undefined : inherited;
  };
}
