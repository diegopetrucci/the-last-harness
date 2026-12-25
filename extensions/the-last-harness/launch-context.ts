import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { getMcpToolKind } from "./mcp-tools.js";
import type {
  StartupPromptResourceMetadata,
  TlhLaunchContextAllocation,
  TlhLaunchContextTokenAllocation,
} from "./types.js";

const CHARS_PER_TOKEN = 4;

type TlhLaunchContextCharacterAllocation = Record<keyof TlhLaunchContextTokenAllocation, number>;

type EstimateTlhLaunchContextAllocationOptions = {
  contextWindow: number | undefined;
  baseSystemPrompt: string;
  launchSystemPrompt: string;
  promptMetadata: StartupPromptResourceMetadata;
  activeToolNames: readonly string[];
  allTools: readonly ToolInfo[];
};

function estimateTokensFromChars(charCount: number): number {
  return charCount > 0 ? Math.ceil(charCount / CHARS_PER_TOKEN) : 0;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function serializedLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

// Look up a rare four-code-unit substring of each claim. Many skills share long
// prefixes and suffixes, so indexing just the start or end gives poor selectivity.
// A hash collision only adds candidates: every match is checked against the text.
function substringKey(text: string, offset: number): number {
  const first = text.charCodeAt(offset) * 31 + text.charCodeAt(offset + 1);
  const second = text.charCodeAt(offset + 2) * 31 + text.charCodeAt(offset + 3);
  return (first * 31 * 31 + second) & 0xffff;
}

class PromptIndex {
  private readonly heads = new Uint32Array(65536);
  private readonly counts = new Uint32Array(65536);
  private readonly next: Uint32Array;
  private readonly claimed: Uint8Array;

  constructor(private readonly prompt: string) {
    this.next = new Uint32Array(prompt.length);
    this.claimed = new Uint8Array(prompt.length);
    // One-based links leave zero as the terminator. Prepending in reverse
    // order preserves the first still-unclaimed match, including overlaps.
    for (let i = prompt.length - 4; i >= 0; i--) {
      const key = substringKey(prompt, i);
      this.counts[key]++;
      this.next[i] = this.heads[key];
      this.heads[key] = i + 1;
    }
  }

  private tryClaim(offset: number, length: number): boolean {
    if (this.claimed.subarray(offset, offset + length).includes(1)) return false;
    this.claimed.fill(1, offset, offset + length);
    return true;
  }

  consume(value: string): number {
    if (value.length < 4) {
      for (let i = this.prompt.indexOf(value); i !== -1; i = this.prompt.indexOf(value, i + 1)) {
        if (this.tryClaim(i, value.length)) return value.length;
      }
      return 0;
    }
    let anchor = 0;
    let key = substringKey(value, anchor);
    for (let i = 1; i <= value.length - 4 && this.counts[key] > 1; i++) {
      const candidate = substringKey(value, i);
      if (this.counts[candidate] < this.counts[key]) {
        key = candidate;
        anchor = i;
      }
    }
    for (let link = this.heads[key]; link !== 0; link = this.next[link - 1]) {
      const start = link - 1 - anchor;
      if (
        start >= 0 &&
        this.prompt.startsWith(value, start) &&
        this.tryClaim(start, value.length)
      ) {
        return value.length;
      }
    }
    return 0;
  }

  maskedPrompt(): string {
    const bytes = Buffer.from(this.prompt, "utf16le");
    for (let i = 0; i < this.claimed.length; i++) {
      if (this.claimed[i]) bytes.writeUInt16LE(0, i * 2);
    }
    return bytes.toString("utf16le");
  }
}

// Claim only metadata that is already present in Pi's base prompt. This keeps resource
// attribution from adding the same text a second time to the launch total.
class PromptContributionTracker {
  private unclaimedPrompt: string;
  private index?: PromptIndex;

  constructor(prompt: string, skillCount: number) {
    this.unclaimedPrompt = prompt;
    // A cold index can cost more than native indexOf below 500 skills,
    // particularly on constrained runtimes. Limit indexing to large prompts
    // and cap its 5 bytes per UTF-16 code unit plus 512 KiB at 5.5 MiB.
    if (skillCount >= 500 && prompt.length >= 131_072 && prompt.length <= 1_048_576) {
      this.index = new PromptIndex(prompt);
    }
  }

  consume(value: string): number {
    if (!value) {
      return 0;
    }
    if (this.index) {
      if (!value.includes("\0")) return this.index.consume(value);
      // A literal NUL can match an earlier claim's mask, even across a
      // boundary. Continue with the original string semantics in this case.
      this.unclaimedPrompt = this.index.maskedPrompt();
      this.index = undefined;
    }
    const index = this.unclaimedPrompt.indexOf(value);
    if (index === -1) {
      return 0;
    }
    this.unclaimedPrompt = `${this.unclaimedPrompt.slice(0, index)}${"\0".repeat(value.length)}${this.unclaimedPrompt.slice(index + value.length)}`;
    return value.length;
  }
}

function activeToolsForEstimate(
  activeToolNames: readonly string[],
  allTools: readonly ToolInfo[],
): ToolInfo[] {
  const toolsByName = new Map(allTools.map((tool) => [tool.name, tool]));
  const seen = new Set<string>();
  const activeTools: ToolInfo[] = [];
  for (const name of activeToolNames) {
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    const tool = toolsByName.get(name);
    if (tool) {
      activeTools.push(tool);
    }
  }
  return activeTools;
}

function consumeContextMetadata(
  tracker: PromptContributionTracker,
  promptMetadata: StartupPromptResourceMetadata,
): number {
  let chars = 0;
  for (const contextFile of promptMetadata.contextFiles) {
    chars += tracker.consume(contextFile.path);
    chars += tracker.consume(contextFile.content);
  }
  return chars;
}

function consumeSkillMetadata(
  tracker: PromptContributionTracker,
  promptMetadata: StartupPromptResourceMetadata,
): number {
  let chars = 0;
  for (const skill of promptMetadata.skills) {
    chars += tracker.consume(escapeXml(skill.name));
    chars += tracker.consume(escapeXml(skill.description));
    chars += tracker.consume(escapeXml(skill.filePath));
  }
  return chars;
}

// Process all tools in a single pass with one shared `seen` set so each guideline
// is claimed against the tracker at most once. Returns the char counts split by
// MCP vs non-MCP for bucket attribution.
function consumeToolGuidelinesPartitioned(
  tracker: PromptContributionTracker,
  tools: readonly ToolInfo[],
): { mcp: number; nonMcp: number } {
  let mcpChars = 0;
  let nonMcpChars = 0;
  const seen = new Set<string>();
  for (const tool of tools) {
    const isMcp = getMcpToolKind(tool.name, tool) !== undefined;
    for (const guideline of tool.promptGuidelines ?? []) {
      const normalized = guideline.trim();
      if (!normalized || seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      const claimed = tracker.consume(normalized);
      if (isMcp) {
        mcpChars += claimed;
      } else {
        nonMcpChars += claimed;
      }
    }
  }
  return { mcp: mcpChars, nonMcp: nonMcpChars };
}

// Prompt guidelines are embedded in the base system prompt and claimed above. The
// provider-facing definition adds the remaining model-visible tool metadata/schema.
function toolDefinitionChars(tools: readonly ToolInfo[]): number {
  if (tools.length === 0) {
    return 0;
  }
  return serializedLength(
    tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
  );
}

function tokenAllocationFromChars(
  chars: TlhLaunchContextCharacterAllocation,
): TlhLaunchContextTokenAllocation {
  return {
    tlh: estimateTokensFromChars(chars.tlh),
    agentsClaude: estimateTokensFromChars(chars.agentsClaude),
    skills: estimateTokensFromChars(chars.skills),
    tools: estimateTokensFromChars(chars.tools),
    mcp: estimateTokensFromChars(chars.mcp),
    other: estimateTokensFromChars(chars.other),
  };
}

export function estimateTlhLaunchContextAllocation(
  options: EstimateTlhLaunchContextAllocationOptions,
): TlhLaunchContextAllocation | undefined {
  if (
    typeof options.contextWindow !== "number" ||
    !Number.isFinite(options.contextWindow) ||
    options.contextWindow <= 0
  ) {
    return undefined;
  }

  const includeSkills = options.activeToolNames.includes("read");
  const tracker = new PromptContributionTracker(
    options.baseSystemPrompt,
    includeSkills ? options.promptMetadata.skills.length : 0,
  );
  const activeTools = activeToolsForEstimate(options.activeToolNames, options.allTools);
  const mcpActiveTools = activeTools.filter(
    (tool) => getMcpToolKind(tool.name, tool) !== undefined,
  );
  const agentsClaudeChars = consumeContextMetadata(tracker, options.promptMetadata);
  const skillsChars = includeSkills ? consumeSkillMetadata(tracker, options.promptMetadata) : 0;
  // Single pass across all active tools preserves the one-claim-per-guideline invariant.
  const guidelineChars = consumeToolGuidelinesPartitioned(tracker, activeTools);
  const embeddedToolChars = guidelineChars.mcp + guidelineChars.nonMcp;
  const baseInstructionChars = Math.max(
    0,
    options.baseSystemPrompt.length - agentsClaudeChars - skillsChars - embeddedToolChars,
  );
  const appendedTlhChars = options.launchSystemPrompt.startsWith(options.baseSystemPrompt)
    ? options.launchSystemPrompt.length - options.baseSystemPrompt.length
    : 0;

  return {
    contextWindow: options.contextWindow,
    estimatedTokens: tokenAllocationFromChars({
      // The ticket defines Pi's base runtime/system instructions as TLH context. We have no
      // provider protocol-overhead input, so do not invent an Other estimate.
      tlh: baseInstructionChars + appendedTlhChars,
      agentsClaude: agentsClaudeChars,
      skills: skillsChars,
      // Compute combined definition chars once; subtract the MCP partition to avoid
      // counting JSON array framing twice and keep tools + mcp == the pre-split total.
      tools:
        guidelineChars.nonMcp +
        toolDefinitionChars(activeTools) -
        toolDefinitionChars(mcpActiveTools),
      mcp: guidelineChars.mcp + toolDefinitionChars(mcpActiveTools),
      other: 0,
    }),
  };
}
