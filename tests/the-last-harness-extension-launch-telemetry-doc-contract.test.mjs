import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createJiti } from "jiti";

import { createIsolatedProfileFixture, withEnv } from "./test-fixture-helpers.mjs";
import { writeTelemetryState } from "./support/the-last-harness-extension-launch-telemetry-fixtures.mjs";

const jiti = createJiti(import.meta.url);
const { sendTlhLaunchTelemetry } = await jiti.import(
  "../extensions/the-last-harness/launch-telemetry.ts",
);
const { PACKAGED_MINOR_AGENT_ROLES } = await jiti.import(
  "../extensions/shared/project-agent-provenance.ts",
);

const docText = readFileSync(new URL("../docs/telemetry.md", import.meta.url), "utf8");
const sourceText = readFileSync(
  new URL("../extensions/the-last-harness/launch-telemetry.ts", import.meta.url),
  "utf8",
);

function sectionBetween(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return text.slice(start + startMarker.length, end);
}

function bulletCodeItems(section) {
  return [...section.matchAll(/^- `([^`]+)`/gm)].map((match) => match[1]);
}

function documentedExclusions() {
  const section = sectionBetween(docText, "## What is not sent", "TelemetryDeck also receives");
  return [...section.matchAll(/^- (.+?)[,.]?$/gm)].map((match) => match[1]);
}

// Distinctive fake identity values: real usernames/hostnames (e.g. "runner", "dev") can
// legitimately appear as substrings of public payload keys, so never compare against them.
const IDENTITY_SENTINELS = {
  USER: "tlh-sentinel-user-7f3a",
  LOGNAME: "tlh-sentinel-logname-7f3a",
  USERNAME: "tlh-sentinel-username-7f3a",
  HOSTNAME: "tlh-sentinel-host-7f3a",
  COMPUTERNAME: "tlh-sentinel-computer-7f3a",
};

async function captureLaunchPayload(t) {
  const fixture = createIsolatedProfileFixture("tlh-telemetry-doc-contract-", {
    test: t,
  });
  writeTelemetryState(fixture);
  const requests = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200, statusText: "OK" };
  };
  try {
    await withEnv(
      {
        ...IDENTITY_SENTINELS,
        HOME: fixture.home,
        PI_CODING_AGENT_DIR: fixture.agent,
        TLH_TELEMETRY_NAMESPACE: "test-namespace",
        TLH_TELEMETRY_APP_ID: "test-app-id",
        TLH_TELEMETRY_INGEST_BASE_URL: "https://telemetry.example.test/namespace",
        PI_OFFLINE: undefined,
        TLH_SKIP_TELEMETRY: undefined,
        TLH_TELEMETRY_DISABLED: undefined,
        PI_TELEMETRY: undefined,
      },
      () =>
        sendTlhLaunchTelemetry({
          version: "1.2.3",
          providerId: "openai-codex",
          modelId: "openai-codex/gpt-4o",
          thinkingLevel: "high",
          primaryAgentName: "architect",
          cwd: fixture.home,
        }),
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
  const request = requests.at(-1);
  assert.ok(request, "expected telemetry fetch call");
  const [event] = JSON.parse(request.options.body);
  return { payload: event.payload, fixture, body: request.options.body };
}

test("launch telemetry payload keys equal the Tlh.* list in docs/telemetry.md", async (t) => {
  const { payload } = await captureLaunchPayload(t);
  const documented = bulletCodeItems(
    sectionBetween(docText, "### `Tlh.launched`", "Telemetry-enabled experimental"),
  ).flatMap((key) =>
    key.includes("<name>")
      ? PACKAGED_MINOR_AGENT_ROLES.map((r) => key.replace("<name>", r))
      : [key],
  );
  assert.ok(documented.length > 0, "expected documented payload keys");

  // Experimental feature dimensions are documented as a registered-feature family.
  const experimentalKeys = Object.keys(payload).filter((k) => k.startsWith("Tlh.Experimental."));
  for (const key of experimentalKeys) assert.match(payload[key], /^(on|off)$/, key);
  const emitted = Object.keys(payload).filter((k) => !k.startsWith("Tlh.Experimental."));

  assert.deepEqual([...emitted].sort(), [...documented].sort());
});

test("documented opt-out env vars equal those honoured by launch-telemetry.ts", () => {
  const documented = bulletCodeItems(
    sectionBetween(docText, "For a single run, set one of:", "To reset only"),
  ).map((item) => item.split("=")[0]);
  const fn = sectionBetween(sourceText, "function shouldSkipTlhLaunchTelemetry", "function isUuid");
  const inCode = [...fn.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((m) => m[1]);
  assert.ok(inCode.length > 0);
  assert.deepEqual([...documented].sort(), [...inCode].sort());
});

test("launch telemetry payload contains none of the documented excluded categories", async (t) => {
  const { payload, fixture, body } = await captureLaunchPayload(t);
  // Guard that the documented exclusion list is still being parsed.
  assert.ok(documentedExclusions().length >= 15, "expected documented exclusions");

  // Compare whole camelCase/dotted words so e.g. "Runtime" does not trip "run".
  const forbiddenWords = new Set(
    (
      "cwd directory dir args arguments repo hostname host username user file files settings env " +
      "environment extensions packages session run tool token tokens cost usage key apikey url " +
      "endpoint auth credential headers account prompt output summary task path paths"
    ).split(" "),
  );
  for (const key of Object.keys(payload)) {
    const words = key
      .replace(/^Tlh\.Subagent\.[^.]+\./, "Tlh.Subagent.")
      .split(/[.\-_]|(?<=[a-z])(?=[A-Z])/)
      .map((w) => w.toLowerCase());
    for (const word of words) assert.equal(forbiddenWords.has(word), false, `${key}: ${word}`);
  }

  const sensitiveValues = [
    fixture.home,
    fixture.agent,
    ...Object.values(IDENTITY_SENTINELS),
  ].filter((v) => v && v.length > 2);
  for (const value of sensitiveValues) {
    assert.equal(body.includes(value), false, "payload leaked an environment-derived value");
  }
  for (const value of Object.values(payload)) assert.equal(typeof value, "string");
});
