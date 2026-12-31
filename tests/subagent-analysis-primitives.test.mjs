import assert from "node:assert/strict";
import test from "node:test";

import * as parser from "../scripts/lib/subagent-analysis-parser.mjs";
import * as validation from "../scripts/lib/subagent-analysis-validation.mjs";

test("the parser re-exports the shared validation primitives", () => {
  for (const name of ["isObject", "hasOwn", "finiteNonNegativeNumber", "safeStepIndex"]) {
    assert.strictEqual(parser[name], validation[name], `parser must re-export validation.${name}`);
  }
});

test("isObject accepts plain objects and rejects null, arrays and primitives", () => {
  assert.equal(validation.isObject({}), true);
  assert.equal(validation.isObject(null), false);
  assert.equal(validation.isObject([]), false);
  assert.equal(validation.isObject("object"), false);
});

test("hasOwn distinguishes own properties from inherited and missing properties", () => {
  const value = Object.create({ inherited: true });
  value.own = undefined;
  assert.equal(validation.hasOwn(value, "own"), true);
  assert.equal(validation.hasOwn(value, "inherited"), false);
  assert.equal(validation.hasOwn(value, "missing"), false);
});

test("finiteNonNegativeNumber accepts zero and positive fractions", () => {
  assert.equal(validation.finiteNonNegativeNumber(0), true);
  assert.equal(validation.finiteNonNegativeNumber(0.5), true);
  for (const value of [-1, NaN, Infinity, -Infinity, "0"]) {
    assert.equal(validation.finiteNonNegativeNumber(value), false, String(value));
  }
});

test("safeStepIndex returns only non-negative safe integers", () => {
  for (const value of [0, 1, Number.MAX_SAFE_INTEGER]) {
    assert.equal(validation.safeStepIndex(value), value);
  }
  for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, -Infinity, "1"]) {
    assert.equal(validation.safeStepIndex(value), undefined, String(value));
  }
});

test("async evidence accepts defined IDs and directories but requires a literal true reference", () => {
  for (const details of [{ asyncId: "id" }, { asyncDir: "dir" }, { asyncReference: true }]) {
    assert.equal(parser.detailsIndicateAsync(details), true);
  }
  for (const details of [
    {},
    { asyncId: undefined },
    { asyncReference: "true" },
    { asyncReference: false },
  ]) {
    assert.equal(parser.detailsIndicateAsync(details), false);
  }
});
