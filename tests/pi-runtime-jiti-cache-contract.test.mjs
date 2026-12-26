/**
 * Contract between the pinned Pi package and jitiCacheDir(): the jiti that Pi's
 * bundle loads extensions with must keep compiled files in that folder once it
 * exists.  If a Pi bump breaks this, launches silently get slower (#1026).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { jitiCacheDir } from "../scripts/lib/tlh-install-runtime.mjs";

const PI_PACKAGE = "node_modules/@earendil-works/pi-coding-agent";
const FIXTURE_NAME = "tlh-jiti-contract-fixture";
const FIXTURE_FLAG = "tlh-jiti-contract-flag";
// Only guards against a hang; loaded machines can be very slow.
const PI_TIMEOUT_MS = 10 * 60 * 1000;

/** Copy what Pi needs to load a TypeScript extension into <libDir>. */
function copyPiIntoLib(libDir) {
  const source = realpathSync(fileURLToPath(new URL(`../${PI_PACKAGE}`, import.meta.url)));
  const target = join(libDir, PI_PACKAGE);
  cpSync(join(source, "package.json"), join(target, "package.json"));
  cpSync(join(source, "dist"), join(target, "dist"), { recursive: true });
  // Resolved as Pi would, since npm may hoist it.  Without it Pi cannot load the
  // extension, yet still exits 0.
  const require = createRequire(join(source, "package.json"));
  cpSync(dirname(require.resolve("jiti/package.json")), join(target, "node_modules", "jiti"), {
    recursive: true,
  });
  return join(target, "dist", "bundle", "cli.js");
}

test("the pinned Pi keeps compiled extensions in the jiti cache folder", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tlh-pi-jiti-contract-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [libDir, home, cwd, agentDir] = ["lib", "home", "cwd", "agent"].map((name) => {
    const dir = join(root, name);
    mkdirSync(dir);
    return dir;
  });
  const cli = copyPiIntoLib(libDir);
  const cacheDir = jitiCacheDir(libDir);
  mkdirSync(cacheDir, { recursive: true });
  const fixture = join(cwd, `${FIXTURE_NAME}.ts`);
  writeFileSync(
    fixture,
    `const description: string = "jiti cache contract";
export default function (pi: any) {
  pi.registerFlag("${FIXTURE_FLAG}", { type: "boolean", description });
}
`,
  );

  const launchPi = (run) => {
    const runTmp = join(root, `tmp-${run}`);
    mkdirSync(runTmp);
    // Not inherited from process.env, so no outer JITI_* setting can apply.
    const result = spawnSync(process.execPath, [cli, "-e", fixture, "--help"], {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: runTmp,
        PI_CODING_AGENT_DIR: agentDir,
        PI_OFFLINE: "1",
        JITI_DEBUG: "1",
      },
      encoding: "utf8",
      timeout: PI_TIMEOUT_MS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.ifError(result.error);
    // The exit status says nothing: it is 0 even when the extension fails to load.
    assert.ok(result.stdout.includes(`--${FIXTURE_FLAG}`), `fixture did not load:\n${output}`);
    assert.equal(existsSync(join(runTmp, "jiti")), false, `run ${run} used TMPDIR:\n${output}`);
    // jiti debug lines look like "[jiti] [cache] [hit] ./file.ts ~> <compiled file>".
    const cacheLines = (kind) =>
      result.stdout
        .split("\n")
        .filter((line) => line.includes(`[cache] [${kind}]`) && line.includes(FIXTURE_NAME));
    return { output, cacheLines };
  };

  const first = launchPi(1);
  const compiled = readdirSync(cacheDir).filter((name) => name.includes(FIXTURE_NAME));
  assert.equal(compiled.length, 1, `no compiled fixture in ${cacheDir}:\n${first.output}`);

  const second = launchPi(2);
  const hits = second.cacheLines("hit");
  assert.ok(
    hits.some((line) => line.includes(join(cacheDir, compiled[0]))),
    `no cache hit for the fixture:\n${second.output}`,
  );
  assert.deepEqual(second.cacheLines("miss"), [], second.output);
});
