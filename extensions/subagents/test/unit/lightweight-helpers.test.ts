import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("temporary directory helpers work without loading the Pi SDK", async (t) => {
  // Observe the first import in this test process, including transitive dependencies.
  const piImports = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@earendil-works/pi-")) piImports.add(specifier);
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const { createTempDir, removeTempDir } = await import("../support/helpers.ts");
  removeTempDir(createTempDir());
  assert.deepEqual([...piImports], []);
});
