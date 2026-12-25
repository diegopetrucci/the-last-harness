// Subprocess helper: behaves like a runner with one live owned child group, then
// throws an uncaught error. Usage: <pidFile> <outputFile>
import * as fs from "node:fs";
import { join } from "node:path";
import { runPiStreaming } from "../../src/runs/background/pi-streaming.ts";
import { ensureKillCleanup } from "../../src/runs/background/single-step-execution.ts";

const [pidFile, outputFile] = process.argv.slice(2) as [string, string];
const child = join(import.meta.dirname, "live-child.mjs");

process.env.PI_SUBAGENT_PI_BINARY = process.execPath;
ensureKillCleanup();
void runPiStreaming([child, pidFile], process.cwd(), outputFile, () => undefined);

const poll = (): void => {
  if (!fs.existsSync(pidFile)) {
    setTimeout(poll, 10);
    return;
  }
  setTimeout(() => {
    throw new Error("simulated uncaught runner failure");
  }, 0);
};
poll();
