import assert from "node:assert/strict";
import test from "node:test";

import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { installTlhNewVersionNotificationOverride } = await jiti.import(
  "../extensions/the-last-harness/new-version-notice.ts",
);

test("TLH new-version notice override is installed as a no-op and produces no banner output", () => {
  installTlhNewVersionNotificationOverride();

  const children = [];
  let renderRequests = 0;
  const target = {
    chatContainer: {
      addChild(child) {
        children.push(child);
      },
    },
    ui: {
      requestRender() {
        renderRequests += 1;
      },
    },
  };

  // Invoke the patched method; it must silently do nothing regardless of arguments.
  InteractiveMode.prototype.showNewVersionNotification.call(target, "99.0.0");

  assert.equal(
    children.length,
    0,
    "expected no banner UI children after calling the no-op override",
  );
  assert.equal(renderRequests, 0, "expected no render requests after calling the no-op override");
});
