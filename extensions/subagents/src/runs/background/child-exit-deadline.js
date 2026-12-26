// Generated from extensions/subagents/src/runs/background/child-exit-deadline.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { writeSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
const index = process.execArgv.indexOf(`--import=${import.meta.url}`);
if (isMainThread && index !== -1) {
    process.execArgv.splice(index, 1);
    const deadlineAt = Number(new URL(import.meta.url).searchParams.get("deadline"));
    process.once("exit", () => {
        if (deadlineAt > 0 && Date.now() >= deadlineAt) {
            try {
                writeSync(3, Buffer.from([1]));
            }
            catch {
            }
        }
    });
}
