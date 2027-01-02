import { safeTerminalText } from "./display-text.ts";
import { MAX_SUBAGENT_TERMINAL_ATTEMPTS } from "./terminal-result.ts";
import type { SubagentTerminalResult } from "./types.ts";

export function formatTerminalFactsBody(
  result: SubagentTerminalResult | undefined,
  formatSignal: (signal: string) => string = safeTerminalText,
): string | undefined {
  const attempts = result?.facts.attempts;
  if (!attempts?.length) return undefined;
  return attempts
    .slice(0, MAX_SUBAGENT_TERMINAL_ATTEMPTS)
    .map((attempt) => {
      const exit = attempt.exit.signal
        ? `signal=${formatSignal(attempt.exit.signal)}`
        : `exit=${attempt.exit.code === null ? "?" : attempt.exit.code}`;
      const tokens =
        attempt.providerTokens.status === "available"
          ? `tokens=${attempt.providerTokens.usage.total}`
          : "tokens=?";
      const tools = `tools=${attempt.requestedToolCalls.edit}/${attempt.requestedToolCalls.write}/${attempt.requestedToolCalls.bash}`;
      const workspace = `workspace=${safeTerminalText(attempt.workspace.attribution)}`;
      return `#${attempt.attempt} ${exit}, duration=${Math.round(attempt.durationMs)}ms, ${tokens}, ${tools}, ${workspace}`;
    })
    .join("; ");
}
