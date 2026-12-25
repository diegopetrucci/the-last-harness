import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicJson } from "../../shared/atomic-json.ts";
import { readRawAttributionStatus } from "../../shared/utils.ts";
import { ROOT_STATES } from "./async-status-boundary.ts";

// A TLH version reads a state it does not know as "failed", so versions share a
// list only when they know the same states.
const LIST_FORMAT = `1:${[...ROOT_STATES].join(",")}`;

// Longer than the coarsest file timestamps (2 seconds).
const MIN_UNCHANGED_MS = 5_000;

export interface FinishedRuns {
  /** True while the entry's status.json is still the file that was read as finished. */
  isUnchanged(entry: string): boolean;
  /** Record an entry that was read as finished after `isUnchanged` returned false. */
  remember(entry: string): void;
  save(): void;
}

function readList(listPath: string): Map<string, unknown> {
  const list = readRawAttributionStatus(listPath);
  const runs = list?.format === LIST_FORMAT ? list.runs : undefined;
  return new Map(typeof runs === "object" && runs !== null ? Object.entries(runs) : []);
}

/**
 * Lets a restore scan skip runs that an earlier scan already read as finished.
 *
 * The list is only a hint: a run missing from it is read and reconciled as
 * usual, so a lost, damaged or outdated list costs time and nothing else. A
 * listed run is skipped only while its status.json is the same unmodified file.
 * Every change gives it a new timestamp, but a coarse clock can repeat one, so a
 * file is listed only once its timestamps are too old to be repeated.
 */
export function openFinishedRuns(
  listPath: string,
  asyncDirRoot: string,
  scanStartedAt: number,
): FinishedRuns {
  const listed = readList(listPath);
  const finished = new Map<string, string>();
  // Identities are taken before the read: a file replaced in between can never match again.
  const candidates = new Map<string, string>();
  let added = false;
  return {
    isUnchanged(entry) {
      let stat: fs.Stats | undefined;
      try {
        stat = fs.lstatSync(path.join(asyncDirRoot, entry, "status.json"), {
          throwIfNoEntry: false,
        });
      } catch {
        return false;
      }
      if (!stat?.isFile()) return false;
      const identity = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      if (listed.get(entry) === identity) {
        finished.set(entry, identity);
        return true;
      }
      if (scanStartedAt - Math.max(stat.mtimeMs, stat.ctimeMs) >= MIN_UNCHANGED_MS)
        candidates.set(entry, identity);
      return false;
    },
    remember(entry) {
      const identity = candidates.get(entry);
      if (identity === undefined) return;
      finished.set(entry, identity);
      added = true;
    },
    save() {
      if (!added && finished.size === listed.size) return;
      try {
        writeAtomicJson(listPath, { format: LIST_FORMAT, runs: Object.fromEntries(finished) });
      } catch {
        // Best effort: the next scan reads the unlisted runs again.
      }
    },
  };
}
