import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  GIT_IN_PROGRESS_FORBIDDEN_CONTROL_FLAGS,
  GIT_IN_PROGRESS_OPERATIONS,
} from "./trace-policy-shell-analysis.mjs";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const architectPromptPath = join(repoRoot, "agents", "primary", "architect.md");
const developerPromptPath = join(repoRoot, "agents", "subagents", "developer.md");
const IN_PROGRESS_CONTROL_FLAG_PATTERN = /--(?:continue|abort|quit|skip)\b/g;

function readPrompt(filePath) {
  return readFileSync(filePath, "utf8");
}

function requireMatchingLine(source, pattern, label) {
  const line = source.split(/\r?\n/).find((entry) => pattern.test(entry));
  assert.ok(line, `${label} must exist`);
  return line;
}

function mentionedOperations(text) {
  return GIT_IN_PROGRESS_OPERATIONS.filter((operation) =>
    new RegExp(`\\b${operation}\\b`).test(text),
  );
}

function mentionedControlFlags(text) {
  return [...text.matchAll(IN_PROGRESS_CONTROL_FLAG_PATTERN)].map((match) => match[0]);
}

function assertListsAllInProgressOperations(text, label) {
  assert.deepEqual(
    mentionedOperations(text),
    [...GIT_IN_PROGRESS_OPERATIONS],
    `${label} must name every trace-policy in-progress git operation`,
  );
}

function assertForbiddenControlFlagsMatchTracePolicy(text, label) {
  assert.deepEqual(
    [...new Set(mentionedControlFlags(text))].sort(),
    [...GIT_IN_PROGRESS_FORBIDDEN_CONTROL_FLAGS].sort(),
    `${label} must forbid exactly the trace-policy in-progress control flags`,
  );
}

function listAgentPromptFiles() {
  const files = [];
  for (const directory of ["agents/primary", "agents/subagents"]) {
    const absoluteDirectory = join(repoRoot, directory);
    for (const entry of readdirSync(absoluteDirectory)) {
      if (entry.endsWith(".md")) {
        files.push(join(absoluteDirectory, entry));
      }
    }
  }
  return files.sort();
}

test("architect and developer git-state prompts match trace-policy in-progress operations and forbidden flags", () => {
  const architectPrompt = readPrompt(architectPromptPath);
  const developerPrompt = readPrompt(developerPromptPath);

  const architectTicketStep = requireMatchingLine(
    architectPrompt,
    /^4\. When a ticket will run while /,
    "architect.md ticket in-progress git step",
  );
  const architectBranchStep = requireMatchingLine(
    architectPrompt,
    /^9\. Just before launching a worker/,
    "architect.md branch-creation in-progress git step",
  );
  const developerBan = requireMatchingLine(
    developerPrompt,
    /^- During a ticket, do not run `git stash`/,
    "developer.md git-state ban",
  );
  const developerOwnWork = requireMatchingLine(
    developerPrompt,
    /^- Your own work is not an exception:/,
    "developer.md own-work git-state note",
  );

  assertListsAllInProgressOperations(architectTicketStep, "architect.md ticket step");
  assertListsAllInProgressOperations(architectBranchStep, "architect.md branch step");
  assertListsAllInProgressOperations(developerBan, "developer.md git-state ban");
  assertListsAllInProgressOperations(developerOwnWork, "developer.md own-work note");

  assertForbiddenControlFlagsMatchTracePolicy(architectTicketStep, "architect.md ticket step");
  assertForbiddenControlFlagsMatchTracePolicy(developerBan, "developer.md git-state ban");
});

test("packaged agent prompts that restate in-progress git control flags stay aligned with trace policy", () => {
  for (const filePath of listAgentPromptFiles()) {
    const lines = readPrompt(filePath).split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const flags = mentionedControlFlags(line);
      if (flags.length === 0) {
        continue;
      }

      const label = `${relative(repoRoot, filePath)}:${index + 1}`;
      assertForbiddenControlFlagsMatchTracePolicy(line, label);
      if (mentionedOperations(line).length > 0) {
        assertListsAllInProgressOperations(line, label);
      }
    }
  }
});
