import { writeAtomicJson } from "./write-atomic-json.mjs";

process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});

// The runner may crash as soon as the PID file appears.
writeAtomicJson(process.argv[2], process.pid);
setTimeout(() => process.exit(0), 30_000);
