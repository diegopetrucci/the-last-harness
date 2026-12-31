import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveCurrentPath } from "../../src/runs/shared/long-running-guard.ts";

describe("resolveCurrentPath", () => {
  it("prefers explicit path-like tool arguments", () => {
    assert.equal(
      resolveCurrentPath("edit", { path: " src/app.ts ", cwd: "/tmp/project" }),
      "src/app.ts",
    );
    assert.equal(resolveCurrentPath("bash", { cwd: "/tmp/project" }), "/tmp/project");
  });

  it("finds bash redirect and tee targets without classifying the command", () => {
    assert.equal(resolveCurrentPath("bash", { command: "printf hi >./out.txt" }), "./out.txt");
    assert.equal(resolveCurrentPath("bash", { command: "tee ./out.txt" }), "./out.txt");
    assert.equal(resolveCurrentPath("bash", { command: "tee -a logs/é.txt" }), "logs/é.txt");
    assert.equal(resolveCurrentPath("bash", { command: "echo 'a > b'" }), undefined);
  });

  it("shows a plain output path for both Bash write operators with or without spaces", () => {
    for (const operator of [">", ">>", "> ", ">> ", ">>\t"]) {
      const command = "printf hi " + operator + "./out.txt";
      assert.equal(resolveCurrentPath("bash", { command }), "./out.txt", command);
      assert.equal(resolveCurrentPath("bash", { command, path: "explicit" }), "explicit");
    }
    assert.equal(resolveCurrentPath("bash", { command: "printf 'hi' | tee out" }), "out");
  });

  it("keeps the destination before a trailing stderr merge, newline or quoted hash", () => {
    for (const operator of [">", ">>", "> ", ">> "]) {
      for (const command of [
        "npm test " + operator + "out.log 2>&1",
        "printf hi " + operator + "out.log\n",
        "printf '# header' " + operator + "out.log",
        'printf "# header" ' + operator + "out.log",
      ]) {
        assert.equal(resolveCurrentPath("bash", { command }), "out.log", command);
      }
    }
  });

  it("declines ambiguous Bash destinations", () => {
    for (const command of [
      "echo 'a>b'",
      'echo "a >> b"',
      "printf hi 2>&1",
      "printf hi >>",
      "printf hi > 'two words'",
      "printf hi >$file",
      "echo \\> out",
      "echo tee out",
      "echo a # > ignored",
      "echo 'a' # > ignored",
      "printf hi >out.log\nrm out.log",
      "printf hi >out.log 2>&1 | cat",
      "tee -a",
    ]) {
      assert.equal(resolveCurrentPath("bash", { command }), undefined, command);
    }
  });

  it("returns no path for missing or non-string arguments", () => {
    assert.equal(resolveCurrentPath(undefined, { path: "src/app.ts" }), undefined);
    assert.equal(resolveCurrentPath("edit", undefined), undefined);
    assert.equal(resolveCurrentPath("edit", { path: 42 }), undefined);
  });
});
