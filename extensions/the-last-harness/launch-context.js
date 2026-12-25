// Generated from extensions/the-last-harness/launch-context.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { getMcpToolKind } from "./mcp-tools.js";
const CHARS_PER_TOKEN = 4;
function estimateTokensFromChars(charCount) {
    return charCount > 0 ? Math.ceil(charCount / CHARS_PER_TOKEN) : 0;
}
function escapeXml(value) {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}
function serializedLength(value) {
    try {
        return JSON.stringify(value)?.length ?? 0;
    }
    catch {
        return 0;
    }
}
function substringKey(text, offset) {
    const first = text.charCodeAt(offset) * 31 + text.charCodeAt(offset + 1);
    const second = text.charCodeAt(offset + 2) * 31 + text.charCodeAt(offset + 3);
    return (first * 31 * 31 + second) & 0xffff;
}
class PromptIndex {
    prompt;
    heads = new Uint32Array(65536);
    counts = new Uint32Array(65536);
    next;
    claimed;
    constructor(prompt) {
        this.prompt = prompt;
        this.next = new Uint32Array(prompt.length);
        this.claimed = new Uint8Array(prompt.length);
        for (let i = prompt.length - 4; i >= 0; i--) {
            const key = substringKey(prompt, i);
            this.counts[key]++;
            this.next[i] = this.heads[key];
            this.heads[key] = i + 1;
        }
    }
    tryClaim(offset, length) {
        if (this.claimed.subarray(offset, offset + length).includes(1))
            return false;
        this.claimed.fill(1, offset, offset + length);
        return true;
    }
    consume(value) {
        if (value.length < 4) {
            for (let i = this.prompt.indexOf(value); i !== -1; i = this.prompt.indexOf(value, i + 1)) {
                if (this.tryClaim(i, value.length))
                    return value.length;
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
            if (start >= 0 &&
                this.prompt.startsWith(value, start) &&
                this.tryClaim(start, value.length)) {
                return value.length;
            }
        }
        return 0;
    }
    maskedPrompt() {
        const bytes = Buffer.from(this.prompt, "utf16le");
        for (let i = 0; i < this.claimed.length; i++) {
            if (this.claimed[i])
                bytes.writeUInt16LE(0, i * 2);
        }
        return bytes.toString("utf16le");
    }
}
class PromptContributionTracker {
    unclaimedPrompt;
    index;
    constructor(prompt, skillCount) {
        this.unclaimedPrompt = prompt;
        if (skillCount >= 500 && prompt.length >= 131_072 && prompt.length <= 1_048_576) {
            this.index = new PromptIndex(prompt);
        }
    }
    consume(value) {
        if (!value) {
            return 0;
        }
        if (this.index) {
            if (!value.includes("\0"))
                return this.index.consume(value);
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
function activeToolsForEstimate(activeToolNames, allTools) {
    const toolsByName = new Map(allTools.map((tool) => [tool.name, tool]));
    const seen = new Set();
    const activeTools = [];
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
function consumeContextMetadata(tracker, promptMetadata) {
    let chars = 0;
    for (const contextFile of promptMetadata.contextFiles) {
        chars += tracker.consume(contextFile.path);
        chars += tracker.consume(contextFile.content);
    }
    return chars;
}
function consumeSkillMetadata(tracker, promptMetadata) {
    let chars = 0;
    for (const skill of promptMetadata.skills) {
        chars += tracker.consume(escapeXml(skill.name));
        chars += tracker.consume(escapeXml(skill.description));
        chars += tracker.consume(escapeXml(skill.filePath));
    }
    return chars;
}
function consumeToolGuidelinesPartitioned(tracker, tools) {
    let mcpChars = 0;
    let nonMcpChars = 0;
    const seen = new Set();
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
            }
            else {
                nonMcpChars += claimed;
            }
        }
    }
    return { mcp: mcpChars, nonMcp: nonMcpChars };
}
function toolDefinitionChars(tools) {
    if (tools.length === 0) {
        return 0;
    }
    return serializedLength(tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
    })));
}
function tokenAllocationFromChars(chars) {
    return {
        tlh: estimateTokensFromChars(chars.tlh),
        agentsClaude: estimateTokensFromChars(chars.agentsClaude),
        skills: estimateTokensFromChars(chars.skills),
        tools: estimateTokensFromChars(chars.tools),
        mcp: estimateTokensFromChars(chars.mcp),
        other: estimateTokensFromChars(chars.other),
    };
}
export function estimateTlhLaunchContextAllocation(options) {
    if (typeof options.contextWindow !== "number" ||
        !Number.isFinite(options.contextWindow) ||
        options.contextWindow <= 0) {
        return undefined;
    }
    const includeSkills = options.activeToolNames.includes("read");
    const tracker = new PromptContributionTracker(options.baseSystemPrompt, includeSkills ? options.promptMetadata.skills.length : 0);
    const activeTools = activeToolsForEstimate(options.activeToolNames, options.allTools);
    const mcpActiveTools = activeTools.filter((tool) => getMcpToolKind(tool.name, tool) !== undefined);
    const agentsClaudeChars = consumeContextMetadata(tracker, options.promptMetadata);
    const skillsChars = includeSkills ? consumeSkillMetadata(tracker, options.promptMetadata) : 0;
    const guidelineChars = consumeToolGuidelinesPartitioned(tracker, activeTools);
    const embeddedToolChars = guidelineChars.mcp + guidelineChars.nonMcp;
    const baseInstructionChars = Math.max(0, options.baseSystemPrompt.length - agentsClaudeChars - skillsChars - embeddedToolChars);
    const appendedTlhChars = options.launchSystemPrompt.startsWith(options.baseSystemPrompt)
        ? options.launchSystemPrompt.length - options.baseSystemPrompt.length
        : 0;
    return {
        contextWindow: options.contextWindow,
        estimatedTokens: tokenAllocationFromChars({
            tlh: baseInstructionChars + appendedTlhChars,
            agentsClaude: agentsClaudeChars,
            skills: skillsChars,
            tools: guidelineChars.nonMcp +
                toolDefinitionChars(activeTools) -
                toolDefinitionChars(mcpActiveTools),
            mcp: guidelineChars.mcp + toolDefinitionChars(mcpActiveTools),
            other: 0,
        }),
    };
}
