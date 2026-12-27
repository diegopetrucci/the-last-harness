// Only the installer fixture's ticket subprocess should take the offline fallback.
// tests/tlh-tickets covers managed downloads and pin verification separately.
import { basename } from "node:path";

if (
  basename(process.argv[1] ?? "") === "tlh-tickets.mjs" &&
  process.argv.includes("configure-install")
) {
  globalThis.fetch = async () => {
    throw new Error("Offline installer fixture");
  };
}
