// Generated from extensions/subagents/src/runs/shared/lifecycle-privacy.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export function isProtectedPausedLifecycle(input) {
    if (!input)
        return false;
    if (input.state === "pausing")
        return true;
    return (input.state !== "running" &&
        (input.pause?.kind === "awaiting_supervisor" || input.pause?.kind === "cohort_pause"));
}
export function protectedLifecycleText(label) {
    switch (label) {
        case "error":
            return "Lifecycle status requires attention.";
        case "diagnosis":
        default:
            return "Lifecycle state was refreshed for this paused run.";
    }
}
export function formatProtectedLifecycleCleanup(cleanup) {
    if (cleanup.terminated)
        return "confirmed.";
    if (cleanup.attempted ||
        cleanup.escalatedToSigkill ||
        cleanup.liveProcessesDetected !== undefined)
        return "unconfirmed.";
    return "pending confirmation.";
}
