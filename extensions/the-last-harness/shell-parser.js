// Generated from extensions/the-last-harness/shell-parser.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export const ENV_SHORT_OPTIONS_WITH_VALUES = new Set(["-C", "-P", "-a", "-u"]);
const ENV_LONG_OPTIONS_WITH_VALUES = new Set(["--argv0", "--chdir", "--unset"]);
const ENV_SHORT_OPTIONS_WITHOUT_VALUES = new Set(["-0", "-i", "-v"]);
const ENV_LONG_OPTIONS_WITHOUT_VALUES = new Set(["--ignore-environment", "--null"]);
const ENV_SHORT_SPLIT_STRING_OPTIONS = new Set(["-S"]);
const ENV_LONG_SPLIT_STRING_OPTIONS = new Set(["--split-string"]);
const SHELL_COMMAND_WRAPPERS = new Set(["bash", "sh"]);
const SHELL_OPTIONS_WITH_VALUES = new Set(["-o", "-O", "--rcfile", "--init-file"]);
export const MAX_WRAPPED_SHELL_GIT_COMMIT_RECURSION_DEPTH = 4;
export function readHereDocSpec(command, startIndex) {
    if (command[startIndex] !== "<" ||
        command[startIndex + 1] !== "<" ||
        command[startIndex + 2] === "<") {
        return undefined;
    }
    let index = startIndex + 2;
    let allowIndent = false;
    if (command[index] === "-") {
        allowIndent = true;
        index += 1;
    }
    while (command[index] === " " || command[index] === "\t") {
        index += 1;
    }
    const quote = command[index];
    if (quote === "'" || quote === '"') {
        const endIndex = command.indexOf(quote, index + 1);
        if (endIndex === -1) {
            return undefined;
        }
        const delimiter = command.slice(index + 1, endIndex);
        return delimiter ? { spec: { delimiter, allowIndent }, endIndex: endIndex + 1 } : undefined;
    }
    const delimiterStart = index;
    while (index < command.length && !/[\s;&|<>]/.test(command[index])) {
        index += 1;
    }
    const delimiter = command.slice(delimiterStart, index);
    return delimiter ? { spec: { delimiter, allowIndent }, endIndex: index } : undefined;
}
export function readHereDocBodies(command, startIndex, specs) {
    const bodies = [];
    let index = startIndex;
    for (const spec of specs) {
        const bodyStart = index;
        let foundDelimiter = false;
        while (index <= command.length) {
            const lineEnd = command.indexOf("\n", index);
            const nextIndex = lineEnd === -1 ? command.length : lineEnd + 1;
            const line = lineEnd === -1 ? command.slice(index) : command.slice(index, lineEnd);
            const comparableLine = spec.allowIndent ? line.replace(/^\t+/, "") : line;
            if (comparableLine === spec.delimiter) {
                bodies.push(command.slice(bodyStart, index));
                index = nextIndex;
                foundDelimiter = true;
                break;
            }
            if (lineEnd === -1) {
                index = command.length;
                break;
            }
            index = nextIndex;
        }
        if (!foundDelimiter) {
            bodies.push(command.slice(bodyStart));
            return { bodies, nextIndex: command.length };
        }
    }
    return { bodies, nextIndex: index };
}
export function extractHereDocBodies(segment) {
    let quote;
    let escaped = false;
    const hereDocs = [];
    for (let index = 0; index < segment.length; index += 1) {
        const character = segment[index];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (quote === "'") {
            if (character === "'") {
                quote = undefined;
            }
            continue;
        }
        if (quote === '"') {
            if (character === "\\") {
                escaped = true;
                continue;
            }
            if (character === '"') {
                quote = undefined;
            }
            continue;
        }
        if (quote === "`") {
            if (character === "`") {
                quote = undefined;
            }
            continue;
        }
        if (character === "\\") {
            escaped = true;
            continue;
        }
        if (character === "'" || character === '"' || character === "`") {
            quote = character;
            continue;
        }
        if (character === "<" && segment[index + 1] === "<") {
            const spec = readHereDocSpec(segment, index);
            if (spec) {
                hereDocs.push(spec.spec);
                index = spec.endIndex - 1;
                continue;
            }
        }
        if (character === "\n") {
            return hereDocs.length > 0 ? readHereDocBodies(segment, index + 1, hereDocs).bodies : [];
        }
    }
    return [];
}
export function normalizeTrailingLineEnding(value) {
    return value.replace(/\r?\n$/, "");
}
export function readProcessSubstitutionBody(command, startIndex) {
    let quote;
    let escaped = false;
    const hereDocs = [];
    let depth = 1;
    for (let index = startIndex; index < command.length; index += 1) {
        const character = command[index];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (quote === "'") {
            if (character === "'") {
                quote = undefined;
            }
            continue;
        }
        if (quote === '"') {
            if (character === "\\") {
                escaped = true;
                continue;
            }
            if (character === '"') {
                quote = undefined;
            }
            continue;
        }
        if (quote === "`") {
            if (character === "`") {
                quote = undefined;
            }
            continue;
        }
        if (character === "\\") {
            escaped = true;
            continue;
        }
        if (character === "'" || character === '"' || character === "`") {
            quote = character;
            continue;
        }
        if (character === "<" && command[index + 1] === "<") {
            const spec = readHereDocSpec(command, index);
            if (spec) {
                hereDocs.push(spec.spec);
                index = spec.endIndex - 1;
                continue;
            }
        }
        if (character === "\n" && hereDocs.length > 0) {
            const { nextIndex } = readHereDocBodies(command, index + 1, hereDocs);
            index = nextIndex - 1;
            hereDocs.length = 0;
            continue;
        }
        if (character === "(") {
            depth += 1;
            continue;
        }
        if (character !== ")") {
            continue;
        }
        depth -= 1;
        if (depth === 0) {
            return { body: command.slice(startIndex, index), endIndex: index + 1 };
        }
    }
    return undefined;
}
function readShellCommandSegment(command, startIndex) {
    let quote;
    let escaped = false;
    const hereDocs = [];
    for (let index = startIndex; index < command.length; index += 1) {
        const character = command[index];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (quote === "'") {
            if (character === "'") {
                quote = undefined;
            }
            continue;
        }
        if (quote === '"') {
            if (character === "\\") {
                escaped = true;
                continue;
            }
            if (character === '"') {
                quote = undefined;
            }
            continue;
        }
        if (quote === "`") {
            if (character === "`") {
                quote = undefined;
            }
            continue;
        }
        if (character === "\\") {
            escaped = true;
            continue;
        }
        if (character === "'" || character === '"' || character === "`") {
            quote = character;
            continue;
        }
        if (character === "<" && command[index + 1] === "(") {
            const processSubstitution = readProcessSubstitutionBody(command, index + 2);
            if (processSubstitution) {
                index = processSubstitution.endIndex - 1;
                continue;
            }
        }
        if (character === "<" && command[index + 1] === "<") {
            const spec = readHereDocSpec(command, index);
            if (spec) {
                hereDocs.push(spec.spec);
                index = spec.endIndex - 1;
                continue;
            }
        }
        if (character !== "\n" && character !== ";" && character !== "&" && character !== "|") {
            continue;
        }
        if (character === "\n" && hereDocs.length > 0) {
            const { nextIndex } = readHereDocBodies(command, index + 1, hereDocs);
            return { segment: command.slice(startIndex, nextIndex), nextIndex };
        }
        const next = command[index + 1];
        const separatorLength = (character === "&" && next === "&") || (character === "|" && (next === "|" || next === "&"))
            ? 2
            : 1;
        return {
            segment: command.slice(startIndex, index),
            nextIndex: index + separatorLength,
        };
    }
    return { segment: command.slice(startIndex), nextIndex: command.length };
}
export function splitShellCommandSegments(command) {
    if (!command) {
        return [{ segment: "", separator: "" }];
    }
    const segments = [];
    let startIndex = 0;
    while (startIndex < command.length) {
        const { segment, nextIndex } = readShellCommandSegment(command, startIndex);
        segments.push({
            segment,
            separator: command.slice(startIndex + segment.length, nextIndex),
        });
        if (nextIndex <= startIndex) {
            break;
        }
        startIndex = nextIndex;
    }
    return segments;
}
export function tokenizeShellWords(command) {
    const tokens = [];
    let current = "";
    let quote;
    let escaped = false;
    for (let index = 0; index < command.length; index += 1) {
        const character = command[index];
        if (escaped) {
            current += character;
            escaped = false;
            continue;
        }
        if (quote === "'") {
            if (character === "'") {
                quote = undefined;
                continue;
            }
            current += character;
            continue;
        }
        if (quote === '"') {
            if (character === "\\") {
                escaped = true;
                continue;
            }
            if (character === '"') {
                quote = undefined;
                continue;
            }
            current += character;
            continue;
        }
        if (quote === "`") {
            if (character === "`") {
                quote = undefined;
                continue;
            }
            current += character;
            continue;
        }
        if (character === "\\") {
            escaped = true;
            continue;
        }
        if (character === "'" || character === '"' || character === "`") {
            quote = character;
            continue;
        }
        if (character === "<" && command[index + 1] === "(") {
            const processSubstitution = readProcessSubstitutionBody(command, index + 2);
            if (processSubstitution) {
                current += command.slice(index, processSubstitution.endIndex);
                index = processSubstitution.endIndex - 1;
                continue;
            }
        }
        if (/\s/.test(character)) {
            if (current) {
                tokens.push(current);
                current = "";
            }
            continue;
        }
        current += character;
    }
    if (current) {
        tokens.push(current);
    }
    return tokens;
}
export function isShellVariableAssignmentToken(token) {
    return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}
export function stripLeadingShellCommandPrefixes(tokens) {
    let startIndex = 0;
    while (startIndex < tokens.length) {
        const token = tokens[startIndex];
        const lowerToken = token.toLowerCase();
        if (["!", "if", "then", "else", "do", "command"].includes(lowerToken)) {
            startIndex += 1;
            continue;
        }
        if (isShellVariableAssignmentToken(token)) {
            startIndex += 1;
            continue;
        }
        break;
    }
    return tokens.slice(startIndex);
}
export function commandBasename(token) {
    const normalizedToken = token.toLowerCase();
    const slashIndex = normalizedToken.lastIndexOf("/");
    return slashIndex === -1 ? normalizedToken : normalizedToken.slice(slashIndex + 1);
}
export function isSupportedEnvCommand(command) {
    return commandBasename(command) === "env";
}
function normalizeCaseInsensitiveLongOptionToken(token) {
    return token.startsWith("--") ? token.toLowerCase() : token;
}
function isSupportedEnvOptionWithoutValue(token) {
    const normalizedToken = normalizeCaseInsensitiveLongOptionToken(token);
    return (ENV_SHORT_OPTIONS_WITHOUT_VALUES.has(token) ||
        ENV_LONG_OPTIONS_WITHOUT_VALUES.has(normalizedToken));
}
function isSupportedEnvOptionWithValue(token) {
    const normalizedToken = normalizeCaseInsensitiveLongOptionToken(token);
    return (ENV_SHORT_OPTIONS_WITH_VALUES.has(token) || ENV_LONG_OPTIONS_WITH_VALUES.has(normalizedToken));
}
function isSupportedEnvOptionWithAttachedValue(token) {
    const normalizedToken = normalizeCaseInsensitiveLongOptionToken(token);
    return (normalizedToken.startsWith("--argv0=") ||
        normalizedToken.startsWith("--chdir=") ||
        normalizedToken.startsWith("--unset="));
}
function isEnvSplitStringOption(token) {
    const normalizedToken = normalizeCaseInsensitiveLongOptionToken(token);
    return (ENV_SHORT_SPLIT_STRING_OPTIONS.has(token) || ENV_LONG_SPLIT_STRING_OPTIONS.has(normalizedToken));
}
function getAttachedEnvSplitStringCommand(token) {
    const normalizedToken = normalizeCaseInsensitiveLongOptionToken(token);
    if (normalizedToken.startsWith("--split-string=")) {
        return token.slice(token.indexOf("=") + 1);
    }
    if (token.startsWith("-S") && token.length > 2) {
        return token.slice(2);
    }
    return undefined;
}
export function stripLeadingOptionTerminator(tokens) {
    return tokens[0] === "--" ? tokens.slice(1) : tokens;
}
export function buildEnvSplitStringEffectiveTokens(payload, remainingTokens) {
    return stripLeadingOptionTerminator([...tokenizeShellWords(payload), ...remainingTokens]);
}
export function getEnvSplitStringEffectiveTokens(tokens, splitStringIndex) {
    const attachedPayload = getAttachedEnvSplitStringCommand(tokens[splitStringIndex] ?? "");
    const payload = attachedPayload ?? tokens[splitStringIndex + 1];
    if (payload === undefined) {
        return undefined;
    }
    const remainingTokens = attachedPayload !== undefined
        ? tokens.slice(splitStringIndex + 1)
        : tokens.slice(splitStringIndex + 2);
    return buildEnvSplitStringEffectiveTokens(payload, remainingTokens);
}
function getShortEnvLeadingOptionParseResult(tokens, index) {
    const token = tokens[index];
    if (!token || token === "-" || !token.startsWith("-") || token.startsWith("--")) {
        return undefined;
    }
    const shortOptions = token.slice(1);
    for (let optionIndex = 0; optionIndex < shortOptions.length; optionIndex += 1) {
        const option = `-${shortOptions[optionIndex]}`;
        if (ENV_SHORT_OPTIONS_WITHOUT_VALUES.has(option)) {
            continue;
        }
        if (ENV_SHORT_OPTIONS_WITH_VALUES.has(option)) {
            const attachedValue = shortOptions.slice(optionIndex + 1);
            if (attachedValue) {
                return { kind: "continue", nextIndex: index + 1 };
            }
            return tokens[index + 1] === undefined
                ? { kind: "missing-value" }
                : { kind: "continue", nextIndex: index + 2 };
        }
        if (ENV_SHORT_SPLIT_STRING_OPTIONS.has(option)) {
            const attachedPayload = shortOptions.slice(optionIndex + 1);
            const payload = attachedPayload || tokens[index + 1];
            if (payload === undefined) {
                return { kind: "split-string", effectiveTokens: undefined };
            }
            const remainingTokens = attachedPayload ? tokens.slice(index + 1) : tokens.slice(index + 2);
            return {
                kind: "split-string",
                effectiveTokens: buildEnvSplitStringEffectiveTokens(payload, remainingTokens),
            };
        }
        return { kind: "unknown-option" };
    }
    return { kind: "continue", nextIndex: index + 1 };
}
export function getEnvLeadingOptionParseResult(tokens, index) {
    const token = tokens[index] ?? "";
    if (isShellVariableAssignmentToken(token) || isSupportedEnvOptionWithoutValue(token)) {
        return { kind: "continue", nextIndex: index + 1 };
    }
    if (isSupportedEnvOptionWithValue(token)) {
        return tokens[index + 1] === undefined
            ? { kind: "missing-value" }
            : { kind: "continue", nextIndex: index + 2 };
    }
    if (isSupportedEnvOptionWithAttachedValue(token)) {
        return { kind: "continue", nextIndex: index + 1 };
    }
    if (isEnvSplitStringOption(token) || getAttachedEnvSplitStringCommand(token) !== undefined) {
        return {
            kind: "split-string",
            effectiveTokens: getEnvSplitStringEffectiveTokens(tokens, index),
        };
    }
    const shortOptionParseResult = getShortEnvLeadingOptionParseResult(tokens, index);
    if (shortOptionParseResult) {
        return shortOptionParseResult;
    }
    if (token.startsWith("-")) {
        return { kind: "unknown-option" };
    }
    return { kind: "not-an-option" };
}
export function scanEnvOptions(tokens, start) {
    let index = start;
    while (index < tokens.length) {
        if (tokens[index] === "--") {
            index++;
            break;
        }
        const parseResult = getEnvLeadingOptionParseResult(tokens, index);
        if (parseResult.kind !== "continue")
            return { index, parseResult };
        index = parseResult.nextIndex;
    }
    return { index, parseResult: { kind: "not-an-option" } };
}
export function unwrapLeadingEnvCommandTokens(tokens) {
    if (!isSupportedEnvCommand(tokens[0] ?? "")) {
        return undefined;
    }
    const { index, parseResult } = scanEnvOptions(tokens, 1);
    if (parseResult.kind === "missing-value")
        return [];
    if (parseResult.kind !== "not-an-option")
        return undefined;
    return tokens.slice(index);
}
export function normalizeShellCommandTokensFromTokens(tokens) {
    let normalizedTokens = stripLeadingShellCommandPrefixes(tokens);
    while (true) {
        const unwrappedTokens = unwrapLeadingEnvCommandTokens(normalizedTokens);
        if (!unwrappedTokens) {
            return normalizedTokens;
        }
        normalizedTokens = stripLeadingShellCommandPrefixes(unwrappedTokens);
    }
}
export function normalizeShellCommandTokens(segment) {
    return normalizeShellCommandTokensFromTokens(tokenizeShellWords(segment));
}
function getShellCommandPrefix(command) {
    let quote;
    let escaped = false;
    for (let index = 0; index < command.length; index += 1) {
        const character = command[index];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (quote === "'") {
            if (character === "'") {
                quote = undefined;
            }
            continue;
        }
        if (quote === '"') {
            if (character === "\\") {
                escaped = true;
                continue;
            }
            if (character === '"') {
                quote = undefined;
            }
            continue;
        }
        if (quote === "`") {
            if (character === "`") {
                quote = undefined;
            }
            continue;
        }
        if (character === "\\") {
            escaped = true;
            continue;
        }
        if (character === "'" || character === '"' || character === "`") {
            quote = character;
            continue;
        }
        if (character === "\n") {
            return command.slice(0, index);
        }
    }
    return command;
}
function renderPrintfEscape(format, index) {
    const specifier = format[index + 1];
    if (specifier === undefined) {
        return undefined;
    }
    if (specifier === "n") {
        return { output: "\n", nextIndex: index + 1 };
    }
    return undefined;
}
function renderPrintfCycle(format, args, startIndex) {
    let output = "";
    let nextIndex = startIndex;
    for (let index = 0; index < format.length; index += 1) {
        const character = format[index];
        if (character === "\\") {
            const escapeResult = renderPrintfEscape(format, index);
            if (!escapeResult) {
                return undefined;
            }
            output += escapeResult.output;
            index = escapeResult.nextIndex;
            continue;
        }
        if (character !== "%") {
            output += character;
            continue;
        }
        const specifier = format[index + 1];
        if (specifier === undefined) {
            return undefined;
        }
        index += 1;
        if (specifier === "%") {
            output += "%";
            continue;
        }
        if (specifier !== "s") {
            return undefined;
        }
        output += args[nextIndex] ?? "";
        nextIndex += 1;
    }
    return { output, nextIndex };
}
export function renderPrintfOutput(args) {
    let formatIndex = 0;
    if (args[formatIndex] === "--") {
        formatIndex += 1;
    }
    const format = args[formatIndex];
    if (format === undefined) {
        return "";
    }
    const values = args.slice(formatIndex + 1);
    if (format.length === 0) {
        return "";
    }
    let output = "";
    let nextIndex = 0;
    do {
        const cycle = renderPrintfCycle(format, values, nextIndex);
        if (!cycle) {
            return undefined;
        }
        output += cycle.output;
        if (cycle.nextIndex === nextIndex && nextIndex < values.length) {
            return undefined;
        }
        nextIndex = cycle.nextIndex;
    } while (nextIndex < values.length);
    return output;
}
export function renderEchoOutput(args) {
    let index = 0;
    let appendTrailingNewline = true;
    while (/^-n+$/.test(args[index] ?? "")) {
        appendTrailingNewline = false;
        index += 1;
    }
    if (args[index] === "--") {
        index += 1;
    }
    return `${args.slice(index).join(" ")}${appendTrailingNewline ? "\n" : ""}`;
}
export function getObviousShellSegmentOutput(segment) {
    const commandPrefix = getShellCommandPrefix(segment);
    const tokens = stripLeadingShellCommandPrefixes(tokenizeShellWords(commandPrefix.trim()));
    if (tokens.length === 0) {
        return "";
    }
    const command = tokens[0]?.toLowerCase();
    if (command === "cat") {
        const hereDocBodies = extractHereDocBodies(segment);
        if (hereDocBodies.length === 0 || tokens.slice(1).some((token) => !token.startsWith("<<"))) {
            return undefined;
        }
        return hereDocBodies.join("");
    }
    if (command === "printf") {
        return renderPrintfOutput(tokens.slice(1));
    }
    if (command === "echo") {
        return renderEchoOutput(tokens.slice(1));
    }
    return undefined;
}
export function getProcessSubstitutionOutput(command) {
    let output = "";
    for (const { segment, separator } of splitShellCommandSegments(command)) {
        if (separator && separator !== ";" && separator !== "\n") {
            return undefined;
        }
        const trimmedSegment = segment.trim();
        if (!trimmedSegment) {
            continue;
        }
        const segmentOutput = getObviousShellSegmentOutput(trimmedSegment);
        if (segmentOutput === undefined) {
            return undefined;
        }
        output += segmentOutput;
    }
    return output;
}
function isSupportedShellCommandWrapper(command) {
    return SHELL_COMMAND_WRAPPERS.has(commandBasename(command));
}
export function getWrappedShellCommandFromTokens(tokens) {
    const normalizedTokens = normalizeShellCommandTokensFromTokens(tokens);
    if (normalizedTokens.length === 0 || !isSupportedShellCommandWrapper(normalizedTokens[0])) {
        return undefined;
    }
    for (let index = 1; index < normalizedTokens.length; index += 1) {
        const token = normalizedTokens[index];
        const lowerToken = token.toLowerCase();
        if (token === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(token)) {
            const commandToken = normalizedTokens[index + 1];
            return commandToken === "--" ? normalizedTokens[index + 2] : commandToken;
        }
        if (SHELL_OPTIONS_WITH_VALUES.has(lowerToken) || lowerToken === "+o") {
            if (normalizedTokens[index + 1] === undefined) {
                return undefined;
            }
            index += 1;
            continue;
        }
        if (lowerToken.startsWith("--rcfile=") || lowerToken.startsWith("--init-file=")) {
            continue;
        }
        if (/^\+[A-Za-z]+$/.test(token)) {
            continue;
        }
        if (!token.startsWith("-")) {
            return undefined;
        }
    }
    return undefined;
}
export function getWrappedShellCommand(segment) {
    return getWrappedShellCommandFromTokens(tokenizeShellWords(segment));
}
