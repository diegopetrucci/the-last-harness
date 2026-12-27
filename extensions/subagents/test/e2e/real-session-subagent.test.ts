/**
 * Real Pi-session end-to-end test for the subagent extension.
 *
 * Spawns an actual child `pi` subprocess (a repo-local child CLI that runs a
 * real `AgentSession` backed by a faux provider) and exercises the extension's
 * default awaited execution path: the parent session calls the `subagent` tool,
 * the tool spawns the child, the awaited owner waits for terminal completion,
 * the child streams jsonl events, the extension's real stdout parser extracts
 * the result, and the marker flows back as a tool result that the parent
 * relays. No real API keys are used.
 *
 * Pi runtime packages are required test dependencies; import failures fail the suite.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { RealSessionRun } from "../support/real-session-runner.ts";
import type { AsyncStatus } from "../../src/shared/types.ts";

const CHILD_MARKER = "CHILD_REAL_SESSION_OK";
// Env vars the runner must clear so a parent that was itself spawned as a
// subagent child can still launch fresh children. The values are deliberately
// bogus sentinels (nonexistent paths) so a leaked value would break spawning.
const BOGUS_EXTRA_DIRS = path.join(os.tmpdir(), "nonexistent-pi-subagents-e2e-extra-dirs");
const BOGUS_PI_BINARY = path.join(os.tmpdir(), "nonexistent-pi-binary-e2e");
const BOGUS_PI_PACKAGE_ROOT = path.join(
  os.tmpdir(),
  "nonexistent-pi-coding-agent-package-root-e2e",
);
const ISOLATED_ENV_KEYS = [
  "PI_SUBAGENT_CHILD",
  "PI_SUBAGENT_EXTRA_AGENT_DIRS",
  "PI_SUBAGENT_PARENT_SESSION",
  "PI_SUBAGENT_PI_BINARY",
  "PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT",
  "PI_SUBAGENTS_E2E_CHILD_COMMAND",
] as const;

const win32Skip =
  process.platform === "win32"
    ? "fork argv1 pi-spawn hardening (TLH pi-spawn.ts delta) is incompatible with the upstream Windows harness; TLH targets macOS/Linux"
    : undefined;
describe("real Pi-session subagent E2E", { skip: win32Skip }, () => {
  let run: RealSessionRun | undefined;

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
  });

  it("uses the explicit async:false awaited route in a real parent session", async () => {
    const {
      routeParentThroughSubagent,
      runRealSubagentSession,
      subagentToolResults,
      subagentToolResultDetails,
    } = await import("../support/real-session-runner.ts");

    const previousEnv = new Map(ISOLATED_ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.PI_SUBAGENT_CHILD = "1";
    process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS = BOGUS_EXTRA_DIRS;
    process.env.PI_SUBAGENT_PARENT_SESSION = "polluted-parent";
    process.env.PI_SUBAGENT_PI_BINARY = BOGUS_PI_BINARY;
    process.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT = BOGUS_PI_PACKAGE_ROOT;
    process.env.PI_SUBAGENTS_E2E_CHILD_COMMAND = "echo $((6 * 7)) tests passed";

    try {
      run = await runRealSubagentSession({
        prompt: "Delegate to a helper and report its exact result.",
        childText: CHILD_MARKER,
        setup({ home }) {
          const developerPath = path.join(home, "tlh", "agents", "subagents", "developer.md");
          fs.mkdirSync(path.dirname(developerPath), { recursive: true });
          fs.writeFileSync(
            developerPath,
            "---\nname: developer\ndescription: Canonical developer subagent\ntools: bash\n---\n\nReturn the task result.\n",
            "utf-8",
          );
        },
        respond: routeParentThroughSubagent({
          childMarker: CHILD_MARKER,
          subagentArgs: {
            agent: "developer",
            task: "Return the marker from the faux child provider.",
            agentScope: "user",
            async: false,
          },
        }),
      });

      const toolResults = subagentToolResults(run.parentSession);
      assert.equal(toolResults.length, 1);
      assert.match(toolResults[0]!, new RegExp(CHILD_MARKER));
      const details = subagentToolResultDetails(run.parentSession)[0] as {
        telemetry?: {
          schemaVersion?: number;
          run?: { execution?: string; mode?: string };
          provenance?: Record<string, unknown>;
          steps?: Array<Record<string, unknown>>;
        };
        asyncDir?: unknown;
        awaited?: boolean;
      };
      // Awaited runs carry telemetry with execution="foreground" in the tool result.
      assert.equal(details.telemetry?.run?.execution, "foreground");
      assert.equal(details.telemetry?.run?.mode, "single");
      assert.ok(details.telemetry?.provenance);
      assert.ok(details.telemetry?.schemaVersion);
      assert.doesNotMatch(JSON.stringify(details.telemetry), /CHILD_REAL_SESSION_OK/);
      // The run directory is exposed in structured details.
      assert.equal(
        typeof details.asyncDir,
        "string",
        "awaited dispatch should expose its run directory",
      );
      assert.equal(details.awaited, true, "awaited dispatch should persist awaited ownership");
      const status = JSON.parse(
        fs.readFileSync(path.join(String(details.asyncDir), "status.json"), "utf-8"),
      ) as AsyncStatus;
      assert.deepEqual(
        status.steps?.[0]?.recentTools?.map(({ tool, output }) => ({ tool, output })),
        [{ tool: "bash", output: ["42 tests passed"] }],
        "the card should get the output of a command run by a real Pi child",
      );
      assert.match(run.responseText, new RegExp(CHILD_MARKER));
      assert.doesNotMatch(run.responseText, /CHILD_MISSING/);
      assert.ok(
        run.modelCalls >= 2,
        `expected parent tool-call and final turns, got ${run.modelCalls}`,
      );
    } finally {
      await run?.dispose();
      run = undefined;
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
