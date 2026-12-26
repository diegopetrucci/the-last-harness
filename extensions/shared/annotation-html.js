// Generated from extensions/shared/annotation-html.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export function inlineJson(value) {
    return JSON.stringify(value)
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e")
        .replace(/&/g, "\\u0026");
}
export function escapeInlineScriptSource(value) {
    return value.replace(/<\/(script)/gi, "<\\/$1");
}
export function renderAnnotationHtml(template, replacements) {
    return template.replace(/"__INLINE_DATA__"|__INLINE_[A-Z_]+__/g, (marker) => replacements[marker] ?? marker);
}
