import assert from "node:assert/strict";
import test from "node:test";

import {
  createPrimaryToolState,
  filterAvailableTools,
  withDirectMcpTools,
} from "../extensions/the-last-harness-primary-tools.mjs";

test("primary tool state restores active tools from before primary tools were applied", () => {
  const availableTools = new Set(["bash", "edit", "find", "grep", "read"]);
  const primaryToolState = createPrimaryToolState();
  let activeTools = ["bash", "edit"];

  function applyPrimaryTools(desiredTools) {
    const validTools = filterAvailableTools(desiredTools, availableTools);
    if (validTools.length === 0) {
      return;
    }
    activeTools = primaryToolState.apply(validTools, activeTools);
  }

  function restorePrimaryTools() {
    const restoredTools = primaryToolState.restoreIfAppropriate(activeTools, availableTools);
    if (restoredTools) {
      activeTools = restoredTools;
    }
  }

  applyPrimaryTools(["read", "grep"]);
  assert.deepEqual(activeTools, ["read", "grep"]);

  applyPrimaryTools(["read", "find"]);
  assert.deepEqual(activeTools, ["read", "find"]);

  restorePrimaryTools();
  assert.deepEqual(activeTools, ["bash", "edit"]);
});

test("primary tool state does not overwrite active tools changed after primary application", () => {
  const availableTools = new Set(["bash", "edit", "grep", "read"]);
  const primaryToolState = createPrimaryToolState();
  let activeTools = ["bash", "edit"];

  primaryToolState.apply(["read", "grep"], activeTools);
  activeTools = ["bash"];

  const restoredTools = primaryToolState.restoreIfAppropriate(activeTools, availableTools);
  if (restoredTools) {
    activeTools = restoredTools;
  }

  assert.deepEqual(activeTools, ["bash"]);
});

test("primary tool state restores additive late-registered tools captured after the first primary pass", () => {
  const availableTools = new Set([
    "bash",
    "edit",
    "grep",
    "intercom",
    "read",
    "subagent_supervisor",
  ]);
  const primaryToolState = createPrimaryToolState();
  let activeTools = ["bash", "edit"];

  primaryToolState.apply(["read", "grep"], activeTools);
  activeTools = ["read", "grep", "subagent_supervisor", "intercom"];
  activeTools = primaryToolState.apply(["read", "grep", "subagent_supervisor"], activeTools);

  const restoredTools = primaryToolState.restoreIfAppropriate(activeTools, availableTools);
  if (restoredTools) {
    activeTools = restoredTools;
  }

  assert.deepEqual(activeTools, ["bash", "edit", "subagent_supervisor", "intercom"]);
});

test("withDirectMcpTools keeps namespace-less direct MCP resource tools active", () => {
  const allTools = [
    { name: "read", exposure: "direct" },
    { name: "mcp__docs__search", exposure: "direct", namespace: { name: "mcp__docs" } },
    { name: "list_mcp_resources", exposure: "direct" },
    { name: "list_mcp_resource_templates", exposure: "direct" },
    { name: "read_mcp_resource", exposure: "direct" },
  ];

  assert.deepEqual(withDirectMcpTools(["read", "codemode"], allTools), [
    "read",
    "codemode",
    "mcp__docs__search",
    "list_mcp_resources",
    "list_mcp_resource_templates",
    "read_mcp_resource",
  ]);
  // Non-direct resource tools stay inactive, and without codemode nothing is added.
  const hiddenResources = allTools.map((tool) =>
    tool.name.endsWith("resources") ||
    tool.name.endsWith("templates") ||
    tool.name === "read_mcp_resource"
      ? { ...tool, exposure: "codemode" }
      : tool,
  );
  assert.deepEqual(withDirectMcpTools(["read", "codemode"], hiddenResources), [
    "read",
    "codemode",
    "mcp__docs__search",
  ]);
  assert.deepEqual(withDirectMcpTools(["read"], allTools), ["read"]);
});

test("withDirectMcpTools keeps only direct-exposure MCP tools active when codemode is allowed", () => {
  const allTools = [
    { name: "read", exposure: "direct" },
    { name: "docs_search", exposure: "direct", namespace: { name: "mcp__docs" } },
    { name: "docs_hidden", exposure: "hidden", namespace: { name: "mcp__docs" } },
    { name: "lab_run", exposure: "codemode", namespace: { name: "mcp__lab" } },
    { name: "lab_defer", exposure: "deferred", namespace: { name: "mcp__lab" } },
    { name: "other_direct", exposure: "direct", namespace: { name: "extension" } },
  ];

  assert.deepEqual(withDirectMcpTools(["read", "codemode"], allTools), [
    "read",
    "codemode",
    "docs_search",
  ]);
  assert.deepEqual(withDirectMcpTools(["read", "docs_search", "codemode"], allTools), [
    "read",
    "docs_search",
    "codemode",
  ]);
  assert.deepEqual(withDirectMcpTools(["read"], allTools), ["read"]);
});
