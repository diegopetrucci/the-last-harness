export function inlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

export function escapeInlineScriptSource(value: string): string {
  return value.replace(/<\/(script)/gi, "<\\/$1");
}

export function renderAnnotationHtml(
  template: string,
  replacements: Record<string, string>,
): string {
  // Scan only the template so markers inside data and assets stay literal. A callback
  // also preserves replacement patterns like $& in messages and minified Monaco JS.
  return template.replace(
    /"__INLINE_DATA__"|__INLINE_[A-Z_]+__/g,
    (marker) => replacements[marker] ?? marker,
  );
}
