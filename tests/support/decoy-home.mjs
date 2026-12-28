// Preloaded by the test runners. Every test file gets its own home with a decoy
// normal-Pi profile, so none can reach the real ~/.pi/agent. If the file used that
// profile, the home stays behind under a name that says so, and the runner's check
// for leftovers fails the run. Pi's read locks change the directory timestamp,
// but an in-place write changes only the file.
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const testFile = process.argv[1] ?? "";
const isRunner = process.execArgv.includes("--test");

if (testFile.endsWith(".test.mjs") && !isRunner) {
  const home = mkdtempSync(join(tmpdir(), "tlh-decoy-home-"));
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  for (const name of ["settings.json", "models-store.json"]) {
    writeFileSync(join(agentDir, name), "{}\n");
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.PI_CODING_AGENT_DIR;

  const snapshot = () => {
    const files = readdirSync(agentDir)
      .sort()
      .map((name) => {
        const file = lstatSync(join(agentDir, name), { bigint: true, throwIfNoEntry: false });
        return `${name}:${file?.mtimeNs}:${file?.size}`;
      });
    return `${statSync(agentDir, { bigint: true }).mtimeNs} ${files}`;
  };
  const before = snapshot();
  process.on("exit", () => {
    if (snapshot() === before) rmSync(home, { recursive: true, force: true });
    else renameSync(home, join(dirname(home), `${basename(testFile)}-used-the-default-pi-profile`));
  });
}
