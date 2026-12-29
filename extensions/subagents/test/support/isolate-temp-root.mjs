/**
 * Isolate test runs onto a per-process temp root (issue #45).
 *
 * Loaded via register-loader.mjs, which scripts/run-subagents-tests.mjs imports.
 *
 * Tests import ASYNC_DIR/RESULTS_DIR/etc. from src/shared/types.ts, which
 * otherwise resolve under the shared uid-scoped temp root
 * ($TMPDIR/pi-subagents-uid-<uid>/) also used by live pi sessions. Writing
 * fixture runs/results there pollutes live sessions (ghost notifications,
 * doctor noise). Redirect via PI_SUBAGENTS_TEMP_ROOT to a fresh mkdtemp
 * directory for this process, unless the caller already set an override.
 * Spawned child processes (e.g. the async runner) inherit this env var and
 * transparently resolve the same isolated root.
 *
 * TEMP_ROOT_DIR in src/shared/types.ts is computed at module load, so this
 * env var must be set before any test file imports src — that ordering is
 * guaranteed by --import semantics.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A test file run directly from inside a TLH subagent must not inherit its
// PI_SUBAGENT(S)_* variables (#812). Only test-file processes are scrubbed:
// helper children load this too and are given those variables on purpose.
if (process.argv[1]?.endsWith(".test.ts")) {
  for (const key of Object.keys(process.env)) {
    if (/^PI_SUBAGENTS?_/.test(key) && key !== "PI_SUBAGENTS_TEMP_ROOT") delete process.env[key];
  }
}

if (!process.env.PI_SUBAGENTS_TEMP_ROOT?.trim()) {
  const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-test-root-"));
  process.env.PI_SUBAGENTS_TEMP_ROOT = isolatedRoot;

  process.on("exit", () => {
    try {
      fs.rmSync(isolatedRoot, { recursive: true, force: true });
    } catch {
      // best-effort cleanup; ignore failures (e.g. already removed)
    }
  });
}

// Seed a fresh runtime-cleanup marker so registration tests do not spawn
// the real detached cleanup child process.
// scheduleDetachedRuntimeCleanup() skips spawning when the marker mtime is
// 0 <= age < 24h; writing it now (age = 0) keeps the window fresh for the
// duration of any test process.
{
  const tempRoot = process.env.PI_SUBAGENTS_TEMP_ROOT;
  if (tempRoot) {
    const markerPath = path.join(tempRoot, ".runtime-cleanup-marker");
    try {
      fs.writeFileSync(markerPath, "");
    } catch {
      // best-effort; test isolation is not broken if this fails
    }
  }
}
