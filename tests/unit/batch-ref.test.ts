import test from "node:test";
import assert from "node:assert/strict";
import { BatchModel } from "../../src/modules/batches/batch.model";
import { BATCH_REF_PATTERN, generateBatchRef } from "../../src/modules/batches/batch-ref";
import { newObjectId } from "../helpers/validation";

test("batch references use the required UTC year and Base32 format", () => {
  const ref = generateBatchRef(new Date("2026-12-20T23:59:59.000Z"));
  assert.match(ref, /^KH-B-2026-[A-Z2-7]{10}$/);
  assert.equal(BATCH_REF_PATTERN.test(ref), true);

  const nextUtcYear = generateBatchRef(new Date("2027-01-01T00:00:00.000Z"));
  assert.match(nextUtcYear, /^KH-B-2027-[A-Z2-7]{10}$/);
});

test("batch reference random values are distinct across generated records", () => {
  const refs = new Set(Array.from({ length: 100 }, () => generateBatchRef()));
  assert.equal(refs.size, 100);
});

test("new batch documents receive server-generated immutable references", async () => {
  const batch = new BatchModel({
    cropId: newObjectId(),
    cropName: "Mango",
    category: "Fruit",
    title: "Test harvest",
    description: "Test batch",
    image: "https://example.com/image.jpg",
    district: "Dhaka",
    harvestDate: new Date("2027-06-01T00:00:00.000Z"),
    totalKg: 20,
    pricePerKg: 100,
    minOrderKg: 1,
    deliveryCharge: 0,
    operatorName: "Operator",
    operatorEmail: "operator@example.com",
    farmName: "Test farm",
    batchRef: "KH-B-2026-AAAAAAAAAA",
  });
  await batch.validate();
  assert.match(batch.batchRef ?? "", BATCH_REF_PATTERN);
  assert.notEqual(batch.batchRef, "KH-B-2026-AAAAAAAAAA");
  assert.equal(BatchModel.schema.path("batchRef")?.options.immutable, true);
});

test("legacy hydrated batches keep their current reference or remain missing", () => {
  const withoutRef = BatchModel.hydrate({ _id: newObjectId(), status: "open" });
  assert.equal(withoutRef.batchRef, undefined);

  const existingRef = BatchModel.hydrate({
    _id: newObjectId(),
    batchRef: "KH-B-2026-AAAAAAAAAA",
    status: "open",
  });
  assert.equal(existingRef.batchRef, "KH-B-2026-AAAAAAAAAA");
});
