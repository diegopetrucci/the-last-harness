// Generated from extensions/shared/model-context-window-policy-keys.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export const MODEL_CONTEXT_WINDOW_POLICY_KEY_NAME = "the-last-harness.model-context-window-policy";
export const MODEL_CONTEXT_WINDOW_POLICY_STATE_KEY_NAME = "the-last-harness.model-context-window-policy-state";
export function modelIdentityKey(model) {
    if (typeof model.provider !== "string" ||
        typeof model.id !== "string" ||
        model.provider.length === 0 ||
        model.id.length === 0)
        return undefined;
    return JSON.stringify([model.provider, model.id]);
}
