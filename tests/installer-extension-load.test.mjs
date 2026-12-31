import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const helpers = fileURLToPath(new URL("../scripts/installer-smoke/helpers.sh", import.meta.url));
const jiti = dirname(createRequire(import.meta.url).resolve("jiti/package.json"));
const valid = "export default function extension() {}";

function smoke(t, { source = valid, generated = valid, dependency } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tlh-extension-load-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "node_modules"));
  symlinkSync(jiti, join(root, "node_modules/jiti"), "dir");
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  const extensions = join(root, "extensions");
  mkdirSync(extensions);
  writeFileSync(join(extensions, "the-last-harness.ts"), source);
  if (generated !== null) writeFileSync(join(extensions, "the-last-harness.js"), generated);
  if (dependency) writeFileSync(join(extensions, "dependency.js"), dependency);

  const result = spawnSync(
    "bash",
    ["-euc", 'source "$1"; check_extension_load_syntax', "smoke", helpers],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, TMP_ROOT: root },
    },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test("installer smoke awaits async extension evaluation", (t) => {
  const result = smoke(t, {
    source: "const ready: boolean = await Promise.resolve(true); " + valid,
  });
  assert.equal(result.status, 0, result.stderr);
});

test("installer smoke reports a rejected extension import", (t) => {
  const result = smoke(t, {
    generated: 'await Promise.reject(new Error("load rejected")); ' + valid,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /load rejected/);
});

test("installer smoke rejects invalid TypeScript even with valid generated JavaScript", (t) => {
  const result = smoke(t, { source: "export default function broken( {" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /the-last-harness\.ts/);
});

test("installer smoke fails on a missing transitive dependency", (t) => {
  const result = smoke(t, {
    generated: 'import "./dependency.js"; ' + valid,
    dependency: 'import "./missing-module.js";',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing-module/);
});

test("installer smoke cannot fall back to TypeScript for a missing generated entry", (t) => {
  const result = smoke(t, { generated: null });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /the-last-harness\.js/);
});

test("installer smoke requires a callable default export", (t) => {
  const result = smoke(t, { generated: "export default {};" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /the-last-harness\.js must export a default function/);
});
