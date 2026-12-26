/**
 * Tests for parsePersistedChildLocationSnapshot (ts-o2mn / PR 623 item 1).
 *
 * Ensures that a malformed childLocation read from status.json is rejected at
 * the I/O boundary and never forwarded to the renderer, which dereferences
 * loc.displayPath and passes it to safeTerminalText (a function that calls
 * string methods).  A bad value would throw inside the render path, breaking
 * restoration or rendering repeatedly.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parsePersistedChildLocationSnapshot } from "../../src/shared/child-location.ts";
import type { ChildLocationSnapshot } from "../../src/shared/child-location.ts";

// ---------------------------------------------------------------------------
// Valid fixture used across round-trip assertions
// ---------------------------------------------------------------------------

const validFull: ChildLocationSnapshot = {
  childCwd: "/repos/myrepo/packages/api",
  displayPath: "packages/api",
  branch: "feature-x",
  repoName: "myrepo",
  linkedWorktree: true,
};

const validMinimal: ChildLocationSnapshot = {
  childCwd: "/tmp/scratch",
  displayPath: "~/tmp/scratch",
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Simulate persisted JSON by round-tripping through JSON serialisation. */
function persisted(value: unknown) {
  return JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("parsePersistedChildLocationSnapshot", () => {
  const repo = { childCwd: "/repo", displayPath: "repo" };
  const invalidCases: [string, unknown][] = [
    ["for undefined", undefined],
    ["for null", null],
    ["for a string", "bad"],
    ["for an array", []],
    ["for a number", 42],
    ["when childCwd is missing", { displayPath: "packages/api" }],
    ["when displayPath is missing", { childCwd: "/repos/myrepo/packages/api" }],
    ["for an empty object ({})", {}],
    ["when childCwd is not a string", { childCwd: 123, displayPath: "packages/api" }],
    ["when displayPath is not a string", { childCwd: "/repo", displayPath: {} }],
    ["when branch is present but not a string", { ...repo, branch: 42 }],
    ["when detachedHead is present but not a string", { ...repo, detachedHead: true }],
    ["when repoName is present but not a string", { ...repo, repoName: [] }],
    ["when linkedWorktree is present but not the literal true", { ...repo, linkedWorktree: "yes" }],
    ["when notAGitRepo is present but not the literal true", { ...repo, notAGitRepo: 1 }],
  ];

  for (const [description, value] of invalidCases) {
    it(`returns undefined ${description}`, () => {
      assert.equal(parsePersistedChildLocationSnapshot(value), undefined);
    });
  }

  // --- round-trip: valid values survive unchanged ---

  it("round-trips a minimal valid snapshot", () => {
    assert.deepEqual(parsePersistedChildLocationSnapshot(persisted(validMinimal)), validMinimal);
  });

  it("round-trips a full valid snapshot", () => {
    assert.deepEqual(parsePersistedChildLocationSnapshot(persisted(validFull)), validFull);
  });

  it("round-trips a snapshot with detachedHead", () => {
    const snap: ChildLocationSnapshot = {
      childCwd: "/repos/myrepo",
      displayPath: "~/repos/myrepo",
      detachedHead: "abc1234",
    };
    assert.deepEqual(parsePersistedChildLocationSnapshot(persisted(snap)), snap);
  });

  it("round-trips a snapshot with notAGitRepo flag", () => {
    const snap: ChildLocationSnapshot = {
      childCwd: "/tmp/scratch",
      displayPath: "~/tmp/scratch",
      notAGitRepo: true,
    };
    assert.deepEqual(parsePersistedChildLocationSnapshot(persisted(snap)), snap);
  });

  // --- unknown extra fields are silently dropped (not copied) ---

  it("ignores unknown extra fields in the persisted object", () => {
    const result = parsePersistedChildLocationSnapshot({
      childCwd: "/repo",
      displayPath: "repo",
      unknownField: "surprise",
      anotherField: 999,
    });
    assert.ok(result !== undefined);
    assert.equal("unknownField" in result, false);
    assert.equal("anotherField" in result, false);
  });
});
