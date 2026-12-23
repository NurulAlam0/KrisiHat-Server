import test from "node:test";
import assert from "node:assert/strict";
import {
  isDedicatedTestDatabaseUri,
  requireDedicatedTestDatabase,
} from "../helpers/test-database";

test("dedicated test database guard accepts only isolated test URI paths", () => {
  requireDedicatedTestDatabase(
    "mongodb://127.0.0.1:27017/krishihaat_test",
    "mongodb://127.0.0.1:27018/krishihaat_dev",
  );
  assert.throws(() =>
    requireDedicatedTestDatabase(
      "mongodb://127.0.0.1:27017/krishihaat",
      undefined,
    ),
  );
  assert.throws(() =>
    requireDedicatedTestDatabase(
      "mongodb://127.0.0.1:27017",
      undefined,
    ),
  );
  assert.throws(() =>
    requireDedicatedTestDatabase(
      "mongodb://127.0.0.1:27017/krishihaat_test",
      "mongodb://127.0.0.1:27017/krishihaat_test",
    ),
  );
  assert.equal(
    isDedicatedTestDatabaseUri("mongodb://127.0.0.1:27017/krishihaat_dev"),
    false,
  );
});
