import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createMockPi, createTempDir, removeTempDir, type MockPi } from "../support/helpers.ts";

const OWNER_LOG_ENV = "TLH_TEMP_DIR_OWNER_LOG";
const testFile = fileURLToPath(import.meta.url);

interface OwnerLogEntry {
  dir: string;
  owner: string;
}

function readOwnerLog(logPath: string): OwnerLogEntry[] {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf-8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [dir = "", owner = ""] = line.split("\t");
      return { dir, owner };
    });
}

// Mirrors the helper's attribution rule: repo-relative when possible, else the
// entry script path as given.
function expectedOwner(): string {
  const rel = path.relative(process.cwd(), testFile);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : testFile;
}

describe("createTempDir owner attribution", () => {
  let mockPi: MockPi | undefined;
  let trackedDirs: string[];
  let previousOwnerLog: string | undefined;
  let logRoot: string;
  let logPath: string;

  beforeEach(() => {
    trackedDirs = [];
    previousOwnerLog = process.env[OWNER_LOG_ENV];
    logRoot = createTempDir("tlh-owner-attribution-log-");
    trackedDirs.push(logRoot);
    logPath = path.join(logRoot, "owners.log");
    process.env[OWNER_LOG_ENV] = logPath;
  });

  afterEach(() => {
    mockPi?.uninstall();
    mockPi = undefined;
    if (previousOwnerLog === undefined) delete process.env[OWNER_LOG_ENV];
    else process.env[OWNER_LOG_ENV] = previousOwnerLog;
    for (const dir of trackedDirs.splice(0)) removeTempDir(dir);
  });

  it("records the test file after MockPi rewrites process.argv[1]", () => {
    mockPi = createMockPi();
    mockPi.install();
    // The regression precondition: the mock points argv[1] at its own CLI.
    assert.notEqual(path.resolve(process.argv[1] ?? ""), testFile);

    const dir = createTempDir("tlh-owner-attribution-mock-");
    trackedDirs.push(dir);

    const entries = readOwnerLog(logPath);
    assert.deepEqual(entries, [{ dir: path.basename(dir), owner: expectedOwner() }]);
    assert.ok(!entries[0]?.owner.endsWith(path.join("dist", "cli.mjs")));
  });

  it("records nothing when TLH_TEMP_DIR_OWNER_LOG is unset", () => {
    delete process.env[OWNER_LOG_ENV];

    const dir = createTempDir("tlh-owner-attribution-unset-");
    trackedDirs.push(dir);

    assert.equal(fs.existsSync(logPath), false);
    assert.ok(fs.existsSync(dir));
  });

  it("ignores attribution write failures", () => {
    process.env[OWNER_LOG_ENV] = path.join(logRoot, "missing-dir", "owners.log");

    let dir = "";
    assert.doesNotThrow(() => {
      dir = createTempDir("tlh-owner-attribution-failure-");
    });
    trackedDirs.push(dir);

    assert.ok(fs.existsSync(dir));
    assert.equal(fs.existsSync(path.join(logRoot, "missing-dir")), false);
  });
});
