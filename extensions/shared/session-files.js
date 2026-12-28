// Generated from extensions/shared/session-files.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export const SUBAGENT_ARTIFACTS_DIR = "subagent-artifacts";
export const RUN_HISTORY_FILENAME = "run-history.jsonl";
export function isSessionFileName(name) {
    return name.endsWith(".jsonl") && name !== RUN_HISTORY_FILENAME;
}
