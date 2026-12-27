// These installer fixtures supply a local tk. Simulate an unavailable archive
// so configure-install uses that command even on networked GitHub runners.
import { basename } from "node:path";

if (basename(process.argv[1] ?? "") === "tlh-tickets.mjs") {
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (options?.headers?.["User-Agent"] === "tlh-tickets-installer") {
      throw new Error("offline tk fixture");
    }
    return fetch(url, options);
  };
}

export const offlineTkNodeOptions = [process.env.NODE_OPTIONS, `--import=${import.meta.url}`]
  .filter(Boolean)
  .join(" ");
