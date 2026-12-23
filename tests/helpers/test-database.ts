import assert from "node:assert/strict";
import { getMongoDatabaseNameFromUri } from "../../src/config/mongo-uri.js";

export function isDedicatedTestDatabaseUri(testUri: string): boolean {
  const testDbName = getMongoDatabaseNameFromUri(testUri);
  return (
    testDbName !== undefined &&
    /^[A-Za-z0-9_-]+_test[A-Za-z0-9_-]*$/.test(testDbName)
  );
}

export function requireDedicatedTestDatabase(
  testUri: string,
  productionUri: string | undefined,
): void {
  assert.notEqual(testUri, "", "MONGODB_TEST_URI must be configured.");
  assert.ok(
    isDedicatedTestDatabaseUri(testUri),
    "MONGODB_TEST_URI must include a valid database name in its path.",
  );
  if (productionUri !== undefined && productionUri !== "") {
    assert.ok(
      testUri !== productionUri,
      "MONGODB_TEST_URI must be separate from MONGODB_URI.",
    );
  }
}
