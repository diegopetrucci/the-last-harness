import assert from "node:assert/strict";
import test from "node:test";

import { findDrift, fixReleaseReferences } from "../scripts/check-doc-drift.mjs";

test("release drift only covers TLH download URLs and labels", () => {
  const external = [
    "https://github.com/vendor/tool/releases/download/v2.3.4/tool",
    "https://github.com/other/the-last-harness/releases/download/v1.0.0/install.sh",
    "https://example.org/diegopetrucci/the-last-harness/releases/download/v1.0.0/install.sh",
  ];
  const url =
    "https://github.com/diegopetrucci/the-last-harness/releases/download/v1.0.0/install.sh";
  const text = [...external, `[Install](${url})`, "TLH v1.0.0"].join("\n");
  const version = "1.2.3";
  const check = (content) =>
    findDrift({ files: [["docs/install.md", content]], version, exists: () => true });
  assert.deepEqual(check(text), [
    "docs/install.md:4: release URL/label v1.0.0 != package version v1.2.3",
    "docs/install.md:5: release URL/label v1.0.0 != package version v1.2.3",
  ]);
  const fixed = fixReleaseReferences(text, version);
  assert.equal(
    fixed,
    [
      ...external,
      "[Install](https://github.com/diegopetrucci/the-last-harness/releases/download/v1.2.3/install.sh)",
      "TLH v1.2.3",
    ].join("\n"),
  );
  assert.deepEqual(check(fixed), []);
  assert.equal(fixReleaseReferences(fixed, version), fixed);
});
