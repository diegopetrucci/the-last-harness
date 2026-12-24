/**
 * Tests for the native MCP / codemode tool identity module (mcp-tools.ts), Pi 1.11 names.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { getMcpToolKind, isNativeMcpCall } = await jiti.import(
  "../extensions/the-last-harness/mcp-tools.ts",
);

test("getMcpToolKind classifies native MCP server tools by mcp__<server>__<tool>", () => {
  assert.equal(getMcpToolKind("mcp__exa__search"), "tool");
  assert.equal(getMcpToolKind("mcp__dev_radius__list_items"), "tool");
});

test("getMcpToolKind accepts an mcp__ namespace as evidence for MCP tools", () => {
  assert.equal(getMcpToolKind("custom_name", { namespace: { name: "mcp__docs" } }), "tool");
  assert.equal(getMcpToolKind("custom_name", { namespace: { name: "docs" } }), undefined);
});

test("getMcpToolKind classifies the MCP resource tools", () => {
  for (const name of ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]) {
    assert.equal(getMcpToolKind(name), "resource", name);
  }
});

test("getMcpToolKind classifies codemode", () => {
  assert.equal(getMcpToolKind("codemode"), "codemode");
});

test("getMcpToolKind drops the pi-mcp-adapter proxy and package-source classifications", () => {
  assert.equal(getMcpToolKind("mcp"), undefined);
  assert.equal(getMcpToolKind("mcp:server_tool"), undefined);
  assert.equal(getMcpToolKind("mcp__"), undefined);
  assert.equal(getMcpToolKind("mcp__server"), undefined);
  assert.equal(
    getMcpToolKind("some_tool", { sourceInfo: { source: "npm:acme-mcp-adapter" } }),
    undefined,
  );
  assert.equal(getMcpToolKind("bash"), undefined);
  assert.equal(getMcpToolKind("read"), undefined);
});

test("isNativeMcpCall is true for server and resource tools, not codemode", () => {
  assert.equal(isNativeMcpCall("tool"), true);
  assert.equal(isNativeMcpCall("resource"), true);
  assert.equal(isNativeMcpCall("codemode"), false);
  assert.equal(isNativeMcpCall(undefined), false);
});
