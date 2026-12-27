/** Global Symbol.for key names for the context-window policy handoff between TLH loaders. */
export const MODEL_CONTEXT_WINDOW_POLICY_KEY_NAME = "the-last-harness.model-context-window-policy";
export const MODEL_CONTEXT_WINDOW_POLICY_STATE_KEY_NAME =
  "the-last-harness.model-context-window-policy-state";

export function modelIdentityKey(model: { provider?: unknown; id?: unknown }): string | undefined {
  if (
    typeof model.provider !== "string" ||
    typeof model.id !== "string" ||
    model.provider.length === 0 ||
    model.id.length === 0
  )
    return undefined;
  return JSON.stringify([model.provider, model.id]);
}
