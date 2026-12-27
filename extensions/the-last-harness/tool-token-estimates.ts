/** Approximate characters per token for tool payloads. */
const CHARS_PER_TOKEN = 4;
const ESTIMATED_IMAGE_CHARS = 4800;

export function estimateToolResultTokens(content: unknown, images: "include" | "exclude"): number {
  if (!Array.isArray(content)) {
    return 0;
  }
  let total = 0;
  for (const item of content) {
    if (!item || typeof item !== "object" || !("type" in item)) {
      continue;
    }
    if (item.type === "text" && "text" in item && typeof item.text === "string") {
      total += item.text.length;
    } else if (images === "include" && item.type === "image") {
      total += ESTIMATED_IMAGE_CHARS;
    }
  }
  return estimateTokensFromChars(total);
}

export function estimateTokensFromChars(charCount: number): number {
  return charCount > 0 ? Math.ceil(charCount / CHARS_PER_TOKEN) : 0;
}

export function safeJsonLength(value: unknown): number {
  if (value == null) {
    return 0;
  }
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}
