import { formatTerminalFactsBody } from "../../src/shared/terminal-facts-formatting.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_SUBAGENT_TERMINAL_ATTEMPTS,
  MAX_SUBAGENT_TERMINAL_SNAPSHOT_BYTES,
  MAX_SUBAGENT_WORKSPACE_EVIDENCE_BYTES,
  parseSubagentTerminalResult,
  terminalResultForStatusStep,
} from "../../src/shared/terminal-result.ts";
function availableSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    status: "available",
    statusPorcelainZ: " M src/main.ts\0?? notes.txt\0",
    worktreeDiffStat: " src/main.ts | 2 +−\n 1 file changed",
    indexDiffStat: "",
    ...overrides,
  };
}

function validWorkspace(overrides: Record<string, unknown> = {}) {
  return {
    baseline: availableSnapshot(),
    post: availableSnapshot({ statusPorcelainZ: " M src/main.ts\0" }),
    attribution: "exclusive",
    ...overrides,
  };
}

function validTerminalResult(overrides: Record<string, unknown> = {}) {
  return {
    state: "completed",
    facts: {
      attempts: [
        {
          attempt: 1,
          exit: { code: 0, signal: null },
          durationMs: 125.5,
          providerTokens: {
            status: "available",
            usage: { input: 12, output: 8, total: 20 },
          },
          requestedToolCalls: { edit: 1, write: 2, bash: 3 },
          workspace: validWorkspace(),
        },
      ],
    },
    ...overrides,
  };
}

function withAttempt(fields: Record<string, unknown>) {
  const result = validTerminalResult();
  Object.assign(result.facts.attempts[0]!, fields);
  return result;
}

function assertInvalid(value: unknown): void {
  assert.equal(parseSubagentTerminalResult(value), undefined);
}

it("formats terminal attempts up to the shared limit with caller-specific signal labels", () => {
  const result = parseSubagentTerminalResult(
    withAttempt({ exit: { code: null, signal: "SIGTERM" } }),
  );
  assert.ok(result);
  const attempt = result.facts.attempts[0]!;
  const attempts = Array.from({ length: MAX_SUBAGENT_TERMINAL_ATTEMPTS + 1 }, (_, index) => ({
    ...attempt,
    attempt: index + 1,
  }));
  const body = formatTerminalFactsBody({ ...result, facts: { attempts } }, () => "bounded");
  assert.equal(body?.split("; ").length, MAX_SUBAGENT_TERMINAL_ATTEMPTS);
  assert.equal(
    body?.split("; ")[0],
    "#1 signal=bounded, duration=126ms, tokens=20, tools=1/2/3, workspace=exclusive",
  );
  assert.match(formatTerminalFactsBody(result)!, /signal=SIGTERM/);
});

describe("parseSubagentTerminalResult", () => {
  it("projects a canonical complete lifecycle step to terminal-result state", () => {
    const terminalResult = parseSubagentTerminalResult(validTerminalResult());
    assert.ok(terminalResult);
    const result = { terminalResult };
    const projected = terminalResultForStatusStep(result, "complete");

    assert.equal(projected?.state, "completed");
    assert.deepEqual(projected?.facts, terminalResult.facts);
    assert.notStrictEqual(projected, terminalResult);
  });

  it("parses every evidence field, including raw NUL-delimited porcelain", () => {
    const input = validTerminalResult();
    const parsed = parseSubagentTerminalResult(input);

    assert.deepEqual(parsed, input);
    assert.equal(
      parsed?.facts.attempts[0]?.workspace.baseline.statusPorcelainZ,
      " M src/main.ts\0?? notes.txt\0",
    );
    assert.notStrictEqual(parsed, input);
    assert.notStrictEqual(parsed?.facts, input.facts);
    assert.notStrictEqual(parsed?.facts.attempts[0], input.facts.attempts[0]);

    input.facts.attempts[0]!.workspace.baseline.statusPorcelainZ = "mutated\0";
    input.facts.attempts[0]!.providerTokens.usage.input = 99;
    assert.equal(
      parsed?.facts.attempts[0]?.workspace.baseline.statusPorcelainZ,
      " M src/main.ts\0?? notes.txt\0",
    );
    assert.equal(parsed?.facts.attempts[0]?.providerTokens.status, "available");
    if (parsed?.facts.attempts[0]?.providerTokens.status === "available") {
      assert.equal(parsed.facts.attempts[0].providerTokens.usage.input, 12);
    }
  });

  it("keeps unavailable usage and workspace reasons distinct from zero and empty evidence", () => {
    const value = validTerminalResult({
      state: "paused",
      facts: {
        attempts: [
          {
            attempt: 1,
            exit: { code: null, signal: "SIGTERM" },
            durationMs: 0,
            providerTokens: { status: "unavailable" },
            requestedToolCalls: { edit: 0, write: 0, bash: 0 },
            workspace: {
              baseline: { status: "unavailable", reason: "not_git_repository" },
              post: { status: "unavailable", reason: "command_failed" },
              attribution: "unknown",
            },
          },
        ],
      },
    });

    assert.deepEqual(parseSubagentTerminalResult(value), value);
  });

  it("requires contiguous one-based attempt sequencing", () => {
    const value = validTerminalResult();
    value.facts.attempts.push({
      ...value.facts.attempts[0]!,
      attempt: 3,
    });
    assertInvalid(value);

    const firstAttempt = validTerminalResult();
    firstAttempt.facts.attempts[0]!.attempt = 0;
    assertInvalid(firstAttempt);
  });

  it("accepts at most the bounded number of contiguous attempts", () => {
    const attempt = validTerminalResult().facts.attempts[0]!;
    const atLimit = validTerminalResult({
      facts: {
        attempts: Array.from({ length: MAX_SUBAGENT_TERMINAL_ATTEMPTS }, (_, index) => ({
          ...attempt,
          attempt: index + 1,
        })),
      },
    });
    assert.ok(parseSubagentTerminalResult(atLimit));

    const overLimit = validTerminalResult({
      facts: {
        attempts: Array.from({ length: MAX_SUBAGENT_TERMINAL_ATTEMPTS + 1 }, (_, index) => ({
          ...attempt,
          attempt: index + 1,
        })),
      },
    });
    assertInvalid(overLimit);
  });

  it("bounds aggregate workspace evidence across all snapshot fields", () => {
    const bytesPerField = Math.floor(MAX_SUBAGENT_TERMINAL_SNAPSHOT_BYTES / 6);
    const remainder = MAX_SUBAGENT_TERMINAL_SNAPSHOT_BYTES % 6;
    const exactSizes = Array.from(
      { length: 6 },
      (_, index) => bytesPerField + (index < remainder ? 1 : 0),
    );
    const workspace = (sizes: number[]) => ({
      baseline: availableSnapshot({
        statusPorcelainZ: "x".repeat(sizes[0]!),
        worktreeDiffStat: "x".repeat(sizes[1]!),
        indexDiffStat: "x".repeat(sizes[2]!),
      }),
      post: availableSnapshot({
        statusPorcelainZ: "x".repeat(sizes[3]!),
        worktreeDiffStat: "x".repeat(sizes[4]!),
        indexDiffStat: "x".repeat(sizes[5]!),
      }),
      attribution: "exclusive",
    });
    const atLimit = withAttempt({ workspace: workspace(exactSizes) });
    assert.ok(parseSubagentTerminalResult(atLimit));

    const overLimitSizes = [...exactSizes];
    overLimitSizes[0]! += 1;
    assertInvalid(withAttempt({ workspace: workspace(overLimitSizes) }));
  });

  it("rejects unknown keys at every new-contract level", () => {
    const cases: unknown[] = [
      validTerminalResult({ extra: true }),
      validTerminalResult({
        facts: { ...validTerminalResult().facts, extra: true },
      }),
      withAttempt({ extra: true }),
      withAttempt({ exit: { code: 0, signal: null, extra: true } }),
      withAttempt({ providerTokens: { status: "unavailable", extra: true } }),
      withAttempt({ requestedToolCalls: { edit: 1, write: 2, bash: 3, extra: 4 } }),
      withAttempt({ workspace: validWorkspace({ extra: true }) }),
      withAttempt({ workspace: validWorkspace({ baseline: availableSnapshot({ extra: true }) }) }),
      withAttempt({
        workspace: validWorkspace({
          post: { status: "unavailable", reason: "not_captured", extra: true },
        }),
      }),
      withAttempt({
        providerTokens: {
          status: "available",
          usage: { input: 12, output: 8, total: 20, extra: true },
        },
      }),
    ];
    for (const value of cases) assertInvalid(value);
  });

  it("rejects inherited property names and non-string values in result allowlists", () => {
    for (const key of ["toString", "__proto__"]) {
      assertInvalid(validTerminalResult({ state: key }));
      assertInvalid(withAttempt({ workspace: validWorkspace({ attribution: key }) }));
      assertInvalid(
        withAttempt({
          workspace: validWorkspace({ post: { status: "unavailable", reason: key } }),
        }),
      );
    }
    assertInvalid(validTerminalResult({ state: ["completed"] }));
  });

  it("rejects malformed numeric and tagged fields", () => {
    const cases: unknown[] = [
      validTerminalResult({ state: "complete" }),
      validTerminalResult({ state: "unknown" }),
      validTerminalResult({ facts: { attempts: [] } }),
      validTerminalResult({ facts: { attempts: "not-an-array" } }),
      validTerminalResult({ facts: { attempts: [null] } }),
      withAttempt({ attempt: 1.5 }),
      withAttempt({ durationMs: -1 }),
      withAttempt({ durationMs: Number.NaN }),
      withAttempt({ exit: { code: -1, signal: null } }),
      withAttempt({ exit: { code: 0, signal: "" } }),
      withAttempt({ providerTokens: { status: "available", usage: "unknown" } }),
      withAttempt({ requestedToolCalls: { edit: -1, write: 0, bash: 0 } }),
      withAttempt({ workspace: validWorkspace({ attribution: "exclusive-ish" }) }),
      withAttempt({
        workspace: validWorkspace({
          baseline: { status: "unavailable", reason: "invalid_output" },
        }),
      }),
    ];
    for (const value of cases) assertInvalid(value);
  });

  it("bounds raw workspace evidence by UTF-8 byte length", () => {
    const exact = "x".repeat(MAX_SUBAGENT_WORKSPACE_EVIDENCE_BYTES);
    const over = `${exact}x`;
    const withPorcelain = (statusPorcelainZ: string) =>
      withAttempt({
        workspace: validWorkspace({ baseline: availableSnapshot({ statusPorcelainZ }) }),
      });
    assert.ok(parseSubagentTerminalResult(withPorcelain(exact)));
    assertInvalid(withPorcelain(over));
  });
});
