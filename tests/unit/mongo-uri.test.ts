import test from "node:test";
import assert from "node:assert/strict";
import { getMongoDatabaseNameFromUri } from "../../src/config/mongo-uri.js";

test("reads a valid database name from standard and SRV MongoDB URIs", () => {
  assert.equal(
    getMongoDatabaseNameFromUri(
      "mongodb://user:password@host-a:27017,host-b:27017/krishihat_dev?authSource=admin",
    ),
    "krishihat_dev",
  );
  assert.equal(
    getMongoDatabaseNameFromUri("mongodb+srv://cluster.example.net/krishihat_test"),
    "krishihat_test",
  );
});

test("rejects MongoDB URIs without a safe database name in the path", () => {
  for (const uri of [
    "",
    "mongodb://localhost:27017",
    "mongodb://localhost:27017/",
    "mongodb://local host:27017/krishihat_dev",
    "mongodb://localhost:27017/bad%20name",
    `mongodb://localhost:27017/${"a".repeat(64)}`,
    "https://localhost/krishihat_dev",
  ]) {
    assert.equal(getMongoDatabaseNameFromUri(uri), undefined, uri);
  }
});
