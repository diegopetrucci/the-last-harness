import assert from "node:assert/strict";
import test from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { composeTlhFooterFirstLine } = await jiti.import(
  "../extensions/the-last-harness/footer-first-line.ts",
);

const { createTlhFooter } = await jiti.import("../extensions/the-last-harness/footer.ts");

const CWD = "~/repo";
const composeLine = (input) => composeTlhFooterFirstLine(input).join(" • ");

test("segments stay separate even when one contains the divider", () => {
  assert.deepEqual(composeTlhFooterFirstLine({ cwd: CWD, sessionName: "a • b" }), [CWD, "a • b"]);
});

test("no cache and no fallback branch yields just the cwd", () => {
  const line = composeLine({ cwd: CWD });
  assert.equal(line, CWD);
});

test("no cache, no fallback branch, but a session name appends the session", () => {
  const line = composeLine({ cwd: CWD, sessionName: "my-session" });
  assert.equal(line, "~/repo • my-session");
});

test("no cache but footerData branch falls back with bullet (no parens)", () => {
  const line = composeLine({ cwd: CWD, fallbackBranch: "main" });
  assert.equal(line, "~/repo • main");
  assert.ok(!line.includes("("), "fallback must not use legacy parenthesized format");
});

test("cache snapshot with branch only renders cwd • branch", () => {
  const line = composeLine({
    cwd: CWD,
    status: {
      branch: "main",
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflict: 0,
      ahead: 0,
      behind: 0,
    },
  });
  assert.equal(line, "~/repo • main");
});

test("cache snapshot with status indicators renders branch + indicators", () => {
  const line = composeLine({
    cwd: CWD,
    status: {
      branch: "main",
      staged: 1,
      unstaged: 2,
      untracked: 1,
      conflict: 0,
      ahead: 1,
      behind: 0,
    },
  });
  assert.equal(line, "~/repo • main • +1 ~2 ?1 ↑1");
});

test("cache snapshot with status + PR renders branch • indicators • PR #N", () => {
  const line = composeLine({
    cwd: CWD,
    status: {
      branch: "main",
      staged: 1,
      unstaged: 2,
      untracked: 1,
      conflict: 0,
      ahead: 1,
      behind: 0,
    },
    pullRequest: { number: 42, state: "OPEN", isDraft: false },
  });
  assert.equal(line, "~/repo • main • +1 ~2 ?1 ↑1 • PR #42");
});

test("cache snapshot with branch + PR renders cwd • branch • PR #N", () => {
  const line = composeLine({
    cwd: CWD,
    status: {
      branch: "main",
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflict: 0,
      ahead: 0,
      behind: 0,
    },
    pullRequest: { number: 42 },
  });
  assert.equal(line, "~/repo • main • PR #42");
});

test("session name appends after PR with bullet divider", () => {
  const line = composeLine({
    cwd: CWD,
    sessionName: "my-session",
    status: {
      branch: "main",
      staged: 1,
      unstaged: 2,
      untracked: 1,
      conflict: 0,
      ahead: 1,
      behind: 0,
    },
    pullRequest: { number: 42 },
  });
  assert.equal(line, "~/repo • main • +1 ~2 ?1 ↑1 • PR #42 • my-session");
});

test("cache snapshot wins over fallback branch", () => {
  const line = composeLine({
    cwd: CWD,
    fallbackBranch: "stale-branch",
    status: {
      branch: "main",
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflict: 0,
      ahead: 0,
      behind: 0,
    },
  });
  assert.equal(line, "~/repo • main");
});

test("cache snapshot with no branch and no indicators yields just cwd", () => {
  // e.g. running outside a git worktree: status object exists but is empty.
  const line = composeLine({
    cwd: CWD,
    status: {
      branch: undefined,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflict: 0,
      ahead: 0,
      behind: 0,
    },
  });
  assert.equal(line, CWD);
});

test("acceptance: current working tree (one untracked file) renders branch + ?1", () => {
  const line = composeLine({
    cwd: "~/Developer/the-last-harness-mine",
    status: {
      branch: "main",
      staged: 0,
      unstaged: 0,
      untracked: 1,
      conflict: 0,
      ahead: 0,
      behind: 0,
    },
  });
  assert.equal(line, "~/Developer/the-last-harness-mine • main • ?1");
});

// ---------------------------------------------------------------------------
// narrow-terminal wrapping
// ---------------------------------------------------------------------------

// Real ANSI codes so visibleWidth() measures only the text.
const ANSI_CODES = { accent: 36, warning: 33, error: 31, dim: 90, muted: 37 };
const ansiTheme = {
  fg: (color, text) => `\x1b[${ANSI_CODES[color]}m${text}\x1b[39m`,
};
const ansi = (color, text) => ansiTheme.fg(color, text);
// oxlint-disable-next-line no-control-regex -- strips the ANSI codes emitted by ansiTheme
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

const LONG_SESSION = "fix footer • wrapping on phones";
const LONG_SUBJECT = "Wrap footer rows • keep every segment visible";

const pi = {
  getThinkingLevel: () => "medium",
  getActiveTools: () => [],
  getAllTools: () => [],
};

// Anthropic subscription usage; "eligible: false" leaves the cost row visible instead.
function usageOptions(eligible) {
  const snapshot = {
    provider: "anthropic",
    windows: {
      session: { key: "five_hour", label: "session", percent: 42 },
      weekly: { key: "seven_day", label: "weekly", percent: 88.9 },
    },
  };
  return {
    subscriptionUsage: { getSnapshot: () => snapshot, isEligible: () => eligible },
    shouldShowWeekly: () => true,
  };
}

function createWrappingFooter({
  primaryName = "bug-hunter",
  percent = 95.5,
  subscription = false,
} = {}) {
  const ctx = {
    model: {
      provider: "anthropic",
      id: "claude-opus-4-reasoning",
      contextWindow: 400000,
      reasoning: true,
    },
    sessionManager: {
      getEntries: () => [
        { type: "message", message: { role: "assistant", usage: { cost: { total: 1.25 } } } },
      ],
      getCwd: () => "/tmp/a-rather-long-workspace-directory",
      getSessionName: () => LONG_SESSION,
    },
    getContextUsage: () => ({ tokens: 1000, contextWindow: 400000, percent }),
    ui: { getEditorText: () => "" },
    isIdle: () => true,
  };
  const footerData = {
    getGitBranch: () => "feature/footer-wrapping",
    getAvailableProviderCount: () => 1,
    getExtensionStatuses: () =>
      new Map([
        ["a", "first-status: connected and ready"],
        ["b", "second-status: idle"],
        ["fast", "Fast on"],
      ]),
  };
  const notice = {
    kind: "ref",
    detail: "main",
    summary: "TLH install notice",
    commitSubject: LONG_SUBJECT,
    commitSha: "a".repeat(40),
  };
  return createTlhFooter(
    pi,
    ctx,
    ansiTheme,
    () => primaryName,
    footerData,
    usageOptions(subscription),
    null,
    notice,
    undefined,
    { behindCount: 3 },
  );
}

test("wrapping: rows keep the same text when everything fits", () => {
  assert.deepEqual(createWrappingFooter().render(200).map(stripAnsi), [
    `/tmp/a-rather-long-workspace-directory • feature/footer-wrapping • ${LONG_SESSION}`,
    "agent: bug-hunter • claude-opus-4-reasoning • medium • 95.5%/400k • fast",
    "$1.250",
    "first-status: connected and ready second-status: idle",
    `TLH main • ${LONG_SUBJECT} • 3 commits behind origin/main`,
  ]);
});

test("wrapping: segments move whole to new rows at width 54", () => {
  assert.deepEqual(createWrappingFooter().render(54).map(stripAnsi), [
    "/tmp/a-rather-long-workspace-directory",
    "feature/footer-wrapping",
    LONG_SESSION,
    "agent: bug-hunter • claude-opus-4-reasoning • medium",
    "95.5%/400k • fast",
    "$1.250",
    "first-status: connected and ready second-status: idle",
    "TLH main",
    LONG_SUBJECT,
    "3 commits behind origin/main",
  ]);
});

test("wrapping: each status stays whole when statuses wrap", () => {
  const rows = createWrappingFooter().render(40).map(stripAnsi);
  assert.ok(rows.includes("first-status: connected and ready"));
  assert.ok(rows.includes("second-status: idle"));
});

test("wrapping: usage windows wrap at ' · '", () => {
  const footer = createWrappingFooter({ subscription: true });
  assert.ok(
    footer
      .render(100)
      .includes(
        ansi("dim", "5h session 42% used") + ansi("dim", " · ") + ansi("dim", "weekly 88.9% used"),
      ),
  );
  const rows = footer.render(30).map(stripAnsi);
  const index = rows.indexOf("5h session 42% used");
  assert.equal(rows[index + 1], "weekly 88.9% used");
});

test("wrapping: only an over-wide segment is truncated", () => {
  const rows = createWrappingFooter().render(20).map(stripAnsi);
  assert.equal(rows[0], "/tmp/a-rather-lon...");
  assert.ok(rows.includes("medium • 95.5%/400k"));
});

test("wrapping: rows fit every width without empty rows or dangling separators", () => {
  const footer = createWrappingFooter();
  for (let width = 1; width <= 100; width += 1) {
    for (const row of footer.render(width)) {
      const text = stripAnsi(row);
      assert.ok(visibleWidth(row) <= width, `width ${width}: ${JSON.stringify(text)}`);
      assert.notEqual(text.trim(), "", `width ${width}: empty row`);
      assert.doesNotMatch(text, /^\s|\s$|^[•·]|[•·]$/, `width ${width}: ${JSON.stringify(text)}`);
    }
  }
});

test("wrapping: theme colours stay on their own segments across rows", () => {
  const rows = createWrappingFooter().render(54);
  const agentRow = rows.find((row) => stripAnsi(row).startsWith("agent: "));
  assert.ok(agentRow.includes(ansi("accent", "bug-hunter")));
  assert.ok(
    rows.includes(`${ansi("error", "95.5%/400k")}${ansi("dim", " • ")}${ansi("dim", "fast")}`),
  );
  assert.ok(rows.some((row) => row.startsWith(`${ansi("dim", "TLH ")}${ansi("warning", "main")}`)));
  assert.ok(
    createWrappingFooter({ percent: 75 })
      .render(54)
      .some((row) => row.startsWith(ansi("warning", "75.0%/400k"))),
  );
  for (const row of rows) {
    // oxlint-disable-next-line no-control-regex -- finds the ANSI codes emitted by ansiTheme
    const codes = row.match(/\x1b\[[0-9;]*m/g) ?? [];
    assert.equal(codes.at(-1), "\x1b[39m", `row must reset its colour: ${JSON.stringify(row)}`);
  }
});
