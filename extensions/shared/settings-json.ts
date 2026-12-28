/** Strip Pi's optional leading BOM. Non-object roots have no settings. Invalid JSON still throws. */
export function parseSettingsJson(text: string): Record<string, unknown> | undefined {
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
