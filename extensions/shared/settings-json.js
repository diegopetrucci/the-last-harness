// Generated from extensions/shared/settings-json.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export function parseSettingsJson(text) {
    const value = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (!value || typeof value !== "object" || Array.isArray(value))
        return undefined;
    return value;
}
