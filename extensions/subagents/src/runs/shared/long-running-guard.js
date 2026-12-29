// Generated from extensions/subagents/src/runs/shared/long-running-guard.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export function resolveCurrentPath(toolName, args) {
    if (!toolName || !args)
        return undefined;
    const direct = ["path", "file", "filename", "target", "cwd"];
    for (const key of direct) {
        const value = args[key];
        if (typeof value === "string" && value.trim())
            return value.trim();
    }
    if (toolName === "bash") {
        const command = typeof args.command === "string" ? args.command : undefined;
        if (!command)
            return undefined;
        if (command.includes("#"))
            return undefined;
        const redirect = command.match(/(?:(?<![>\\])>>?[ \t]*|(?:^|\|)[ \t]*tee[ \t]+(?:-a[ \t]+)?(?!-))([\p{L}\p{N}._/@%+,-]+)[ \t]*$/u);
        return redirect?.[1];
    }
    return undefined;
}
