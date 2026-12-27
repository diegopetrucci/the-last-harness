export const SAFE_PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const SAFE_MODEL_ID = /^(?!\/)(?!.*\/$)[^\s\0]+$/;
export const OPENAI_PROVIDERS: ReadonlySet<string> = new Set(["openai", "openai-codex"]);
export const ANTHROPIC_PROVIDERS: ReadonlySet<string> = new Set(["anthropic"]);
