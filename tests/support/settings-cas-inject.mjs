// Test seam: copies the runtime scripts into a temp dir and replaces
// lib/tlh-settings-cas.mjs with a wrapper that simulates a Pi-style settings save
// landing between TLH's snapshot and its commit.
//
// Env controls (read by the wrapper):
//   CAS_INJECT_MODE    "once"   -> first snapshot is followed by a Pi save of { theme: "pi-theme" }
//                      "always" -> every snapshot is followed by a Pi save (persistent conflict)
//                      "optout" -> first snapshot is followed by a concurrent opt-out of the "fast" default
//                                  extension (changes the winning merge/defaults plan)
//   CAS_INJECT_STATE   file used to count snapshots across the process
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "../..");
const realCasUrl = pathToFileURL(join(repoRoot, "scripts/lib/tlh-settings-cas.mjs")).href;

const wrapperSource = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as real from ${JSON.stringify(realCasUrl)};
export * from ${JSON.stringify(realCasUrl)};

export function snapshotSettings(target, options) {
  const snapshot = real.snapshotSettings(target, options);
  const mode = process.env.CAS_INJECT_MODE;
  const stateFile = process.env.CAS_INJECT_STATE;
  if (mode && stateFile) {
    const count = (existsSync(stateFile) ? Number(readFileSync(stateFile, "utf8")) : 0) + 1;
    writeFileSync(stateFile, String(count));
    if (mode === "always" || count === 1) {
      let current;
      try {
        current = JSON.parse(readFileSync(target, "utf8"));
      } catch {
        return snapshot;
      }
      if (mode === "always") current.piSave = count;
      else if (mode === "optout") {
        current.tlh = { ...current.tlh, disabledDefaultExtensions: ["fast"] };
        current.packages = (current.packages ?? []).filter((p) => !String(p).includes("pi-fast"));
      } else current.theme = "pi-theme";
      writeFileSync(target, JSON.stringify(current, null, 4) + "\\n");
    }
  }
  return snapshot;
}
`;

export function makeInjectedScripts(root) {
  const scriptsDir = join(root, "injected-scripts");
  mkdirSync(scriptsDir, { recursive: true });
  cpSync(join(repoRoot, "scripts", "lib"), join(scriptsDir, "lib"), { recursive: true });
  for (const name of [
    "merge-settings.mjs",
    "tlh-defaults.mjs",
    "tlh-gnosis.mjs",
    "tlh-tickets.mjs",
  ]) {
    cpSync(join(repoRoot, "scripts", name), join(scriptsDir, name));
  }
  writeFileSync(join(scriptsDir, "lib", "tlh-settings-cas.mjs"), wrapperSource);
  return {
    mergeScript: join(scriptsDir, "merge-settings.mjs"),
    defaultsScript: join(scriptsDir, "tlh-defaults.mjs"),
    gnosisScript: join(scriptsDir, "tlh-gnosis.mjs"),
    ticketsScript: join(scriptsDir, "tlh-tickets.mjs"),
  };
}
