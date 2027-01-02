// Generated from extensions/shared/project-agent-model.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export function projectAgentModelResolver(targets, currentModel) {
    if (!targets.length || currentModel?.provider !== "openrouter")
        return undefined;
    const authorized = new Set(targets);
    const inherited = `${currentModel.provider}/${currentModel.id}`;
    return (agent, model) => {
        if (typeof agent !== "string" || !authorized.has(agent.trim()))
            return undefined;
        const requested = typeof model === "string" ? model.trim() : "";
        return requested && requested !== "inherit" ? undefined : inherited;
    };
}
