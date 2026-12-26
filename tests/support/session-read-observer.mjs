import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

// These fixtures each fit in one chunk. Count concurrent reads independently
// of when Node finishes closing a stream after delivering its data.
const create = fs.createReadStream;
let pending = 0;
let peak = 0;
let reads = 0;
let failed = false;
let seenTarget = false;
fs.createReadStream = function (file, ...args) {
  if (file === process.env.TLH_TEST_FAIL_RESCAN) {
    if (seenTarget) {
      failed = true;
      throw new Error(`EMFILE: private fixture ${file}`);
    }
    seenTarget = true;
  }
  const input = create.call(this, file, ...args);
  reads++;
  peak = Math.max(peak, ++pending);
  input.once("data", () => pending--);
  return input;
};
syncBuiltinESMExports();
process.on("exit", () => console.error(JSON.stringify({ reads, peak, failed })));
