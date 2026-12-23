import test from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import {
  parseBatchCreateInput,
  parseBatchPatchInput,
  parseBatchStatus,
} from "../../src/modules/batches/batch-management-input";
import { AppError } from "../../src/utils/AppError";

const IMAGE_ORIGIN = "https://images.example.test";

function validInput(): Record<string, unknown> {
  return {
    cropId: new Types.ObjectId().toString(),
    title: "Summer mango harvest",
    description: "Harvest description",
    image: `${IMAGE_ORIGIN}/batch.webp`,
    district: "Rajshahi",
    harvestDate: "2099-06-15T00:00:00.000Z",
    totalKg: 500,
    pricePerKg: 120,
    minOrderKg: 5,
    deliveryCharge: 80,
  };
}

function expectCode(callback: () => unknown, statusCode: number, code: string): void {
  assert.throws(callback, (error: unknown) =>
    error instanceof AppError && error.statusCode === statusCode && error.code === code,
  );
}

test("batch creation parses only documented fields and preserves typed values", () => {
  const input = parseBatchCreateInput(validInput(), [IMAGE_ORIGIN]);
  assert.equal(input.cropId instanceof Types.ObjectId, true);
  assert.equal(input.title, "Summer mango harvest");
  assert.equal(input.totalKg, 500);
  assert.equal(input.harvestDate?.toISOString(), "2099-06-15T00:00:00.000Z");
  assert.equal("availableKg" in input, false);
});

test("batch creation rejects unsupported, malformed, or inconsistent values", () => {
  const invalidCases: Array<Record<string, unknown>> = [
    { ...validInput(), operatorEmail: "attacker@example.test" },
    { ...validInput(), cropId: "not-an-id" },
    { ...validInput(), district: "Unknown" },
    { ...validInput(), totalKg: 1.5 },
    { ...validInput(), pricePerKg: 0 },
    { ...validInput(), minOrderKg: 501 },
    { ...validInput(), harvestDate: "2099-06-15" },
    { ...validInput(), harvestDate: "2000-06-15T00:00:00.000Z" },
    { ...validInput(), image: "https://unapproved.example.test/image.webp" },
  ];
  for (const input of invalidCases) {
    expectCode(() => parseBatchCreateInput(input, [IMAGE_ORIGIN]), 400, "VALIDATION_ERROR");
  }
});

test("batch image writes fail closed until an origin is configured", () => {
  expectCode(() => parseBatchCreateInput(validInput(), []), 503, "IMAGE_POLICY_NOT_CONFIGURED");
});

test("batch patch accepts only allowlisted non-empty partial updates", () => {
  assert.deepEqual(parseBatchPatchInput({ title: "Updated title" }, [IMAGE_ORIGIN]), {
    title: "Updated title",
  });
  expectCode(() => parseBatchPatchInput({}, [IMAGE_ORIGIN]), 400, "VALIDATION_ERROR");
  expectCode(
    () => parseBatchPatchInput({ availableKg: 100 }, [IMAGE_ORIGIN]),
    400,
    "VALIDATION_ERROR",
  );
});

test("batch status parser permits only documented next-state labels", () => {
  assert.equal(parseBatchStatus({ status: "dispatched" }), "dispatched");
  for (const value of [
    { status: "open" },
    { status: "delivered", buyerEmail: "buyer@example.test" },
    null,
  ]) {
    expectCode(() => parseBatchStatus(value), 400, "VALIDATION_ERROR");
  }
});
