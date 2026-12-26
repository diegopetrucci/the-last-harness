import { writeSync } from "node:fs";
import { isMainThread } from "node:worker_threads";

// Only the direct Pi process owns fd 3. Do not forward this preload to forks.
const index = process.execArgv.indexOf(`--import=${import.meta.url}`);
if (isMainThread && index !== -1) {
  process.execArgv.splice(index, 1);
  const deadlineAt = Number(new URL(import.meta.url).searchParams.get("deadline"));
  process.once("exit", () => {
    // The runner may be blocked until well after both exit and expiry. Send
    // positive evidence only, independently of stdout and its protocol limits.
    if (deadlineAt > 0 && Date.now() >= deadlineAt) {
      try {
        writeSync(3, Buffer.from([1]));
      } catch {
        // The runner can already be gone. Preserve Pi's own exit status.
      }
    }
  });
}
