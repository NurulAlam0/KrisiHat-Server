import assert from "node:assert/strict";
import { Error as MongooseError, Types } from "mongoose";

export function newObjectId(): Types.ObjectId {
  return new Types.ObjectId();
}

/**
 * Asserts that `doc.validate()` rejects with a Mongoose ValidationError.
 * When `path` is supplied, also asserts that the error is attached to that path.
 */
export async function expectValidationError(
  doc: { validate(): Promise<void> },
  path?: string,
): Promise<MongooseError.ValidationError> {
  try {
    await doc.validate();
  } catch (error) {
    assert.ok(
      error instanceof MongooseError.ValidationError,
      `Expected a Mongoose ValidationError, received ${error instanceof Error ? error.name : typeof error}`,
    );
    if (path !== undefined) {
      assert.ok(
        error.errors[path] !== undefined,
        `Expected a validation error at "${path}", received: ${Object.keys(error.errors).join(", ") || "(none)"}`,
      );
    }
    return error;
  }
  assert.fail(
    path === undefined
      ? "Expected validation to fail"
      : `Expected validation to fail at "${path}"`,
  );
}
