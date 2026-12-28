/** Debug transcripts and run history share the session suffix but are not sessions. */
export const SUBAGENT_ARTIFACTS_DIR = "subagent-artifacts";
export const RUN_HISTORY_FILENAME = "run-history.jsonl";

export function isSessionFileName(name: string): boolean {
  return name.endsWith(".jsonl") && name !== RUN_HISTORY_FILENAME;
}
