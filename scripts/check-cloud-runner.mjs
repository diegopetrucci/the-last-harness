// Some sandboxes return a successful file-level result without the individual
// test events. Check a named pass and a deliberate failure before trusting TAP.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "tlh-runner-check-"));
try {
  const file = join(root, "control.test.mjs");
  writeFileSync(
    file,
    `import test from "node:test";
test("control pass", () => {});
test("control failure", () => { throw new Error("intentional failure"); });
`,
  );
  const { status, error, stdout, stderr } = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", file],
    { encoding: "utf8", timeout: 10000 },
  );
  if (
    error ||
    status !== 1 ||
    !/^ok 1 - control pass$/m.test(stdout) ||
    !/^not ok 2 - control failure$/m.test(stdout) ||
    !/^# tests 2$/m.test(stdout) ||
    !/^# pass 1$/m.test(stdout) ||
    !/^# fail 1$/m.test(stdout)
  ) {
    console.error(
      "cloud-run: Node could not report the expected passing and failing controls.",
      error?.message ?? stderr.trim(),
      "Check child-process permissions and Node test filters before running validation.",
    );
    process.exitCode = 1;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
