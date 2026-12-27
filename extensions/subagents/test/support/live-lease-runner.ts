// Subprocess helper: takes a session lease like the runner does, spawns one live
// owned child group that records itself in the lease, then idles until it is
// SIGKILLed by the test. Usage: <sessionFile> <pidFile> <outputFile>
import { join } from "node:path";
import { openAttemptSessionLease } from "../../src/runs/background/attempt-session-lease.ts";
import { runPiStreaming } from "../../src/runs/background/pi-streaming.ts";

const [sessionFile, pidFile, outputFile] = process.argv.slice(2) as [string, string, string];
const child = join(import.meta.dirname, "live-child.mjs");

process.env.PI_SUBAGENT_PI_BINARY = process.execPath;
const opened = openAttemptSessionLease(sessionFile, "lease-fault-run");
if (!opened.ok) throw new Error(opened.error);
const { lease } = opened;
void runPiStreaming(
  [child, pidFile],
  process.cwd(),
  outputFile,
  () => undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  { restored: false, onChildSpawned: (groupId) => lease.recordProcessGroup(groupId) },
);
setTimeout(() => process.exit(), 120_000);
