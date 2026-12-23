import test from "node:test";
import assert from "node:assert/strict";
import { BatchModel, type Batch } from "../../src/modules/batches/batch.model";
import { BATCH_STATUSES, CROP_CATEGORIES } from "../../src/types/enums";
import { expectValidationError, newObjectId } from "../helpers/validation";

function validBatch(): Record<string, unknown> {
  return {
    cropId: newObjectId(),
    cropName: "Himsagar Mango",
    category: "Fruit",
    title: "Rajshahi Himsagar Mango, early harvest",
    description: "Naturally ripened, hand-picked and packed at the farm.",
    image: "https://example.com/batch.jpg",
    district: "Rajshahi",
    harvestDate: new Date("2027-06-01"),
    totalKg: 100,
    pricePerKg: 120,
    minOrderKg: 5,
    deliveryCharge: 60,
    status: "open",
    operatorName: "Karim Uddin",
    operatorEmail: "Karim@Example.com",
    farmName: "Karim Agro Farm",
  };
}

function hydratedBatch(raw: Record<string, unknown>): ReturnType<typeof BatchModel.hydrate> {
  return BatchModel.hydrate({
    _id: newObjectId(),
    ...raw,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as Batch);
}

test("batch: valid document applies defaults; availableKg starts equal to totalKg", async () => {
  const batch = new BatchModel(validBatch());
  await batch.validate();
  assert.equal(batch.availableKg, 100);
  assert.equal(batch.status, "open");
  assert.equal(batch.operatorEmail, "karim@example.com");
  assert.equal(batch.get("isSoldOut"), false);
});

test("batch: explicit availableKg equal to totalKg is accepted at creation", async () => {
  const batch = new BatchModel({ ...validBatch(), availableKg: 100 });
  await batch.validate();
  assert.equal(batch.availableKg, 100);
});

test("batch: availableKg must equal totalKg when created and may never exceed totalKg", async () => {
  await expectValidationError(new BatchModel({ ...validBatch(), availableKg: 40 }), "availableKg");
  await expectValidationError(new BatchModel({ ...validBatch(), availableKg: 0 }), "availableKg");
  await expectValidationError(new BatchModel({ ...validBatch(), availableKg: 120 }), "availableKg");

  // Existing (hydrated) documents may legitimately hold less than totalKg,
  // for example after confirmed sales reduced availability.
  const partiallySold = hydratedBatch({ ...validBatch(), totalKg: 100, availableKg: 40, status: "open" });
  await partiallySold.validate();
  assert.equal(partiallySold.availableKg, 40);

  const overAllocated = hydratedBatch({ ...validBatch(), totalKg: 100, availableKg: 101, status: "open" });
  await expectValidationError(overAllocated, "availableKg");
});

test("batch: status enum allows only the four stored statuses", async () => {
  assert.deepEqual([...BATCH_STATUSES], ["open", "dispatched", "delivered", "cancelled"]);
  for (const status of BATCH_STATUSES) {
    const batch = new BatchModel({ ...validBatch(), status });
    await batch.validate();
    assert.equal(batch.status, status);
  }
  for (const status of ["Sold Out", "sold out", "sold_out", "closed", "pending"]) {
    await expectValidationError(new BatchModel({ ...validBatch(), status }), "status");
  }
});

test("batch: sold-out documents keep a stored status and compute isSoldOut", async () => {
  const soldOut = hydratedBatch({ ...validBatch(), totalKg: 100, availableKg: 0, status: "open" });
  await soldOut.validate();
  assert.equal(soldOut.get("isSoldOut"), true);
  const soldOutObject = soldOut.toObject({ virtuals: true }) as unknown as Record<string, unknown>;
  assert.equal(soldOutObject.isSoldOut, true);
  assert.equal(soldOut.status, "open");

  const available = hydratedBatch({ ...validBatch(), totalKg: 100, availableKg: 1, status: "dispatched" });
  assert.equal(available.get("isSoldOut"), false);
});

test("batch: quantities must be valid positive whole numbers, with non-negative whole availability", async () => {
  for (const totalKg of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    await expectValidationError(new BatchModel({ ...validBatch(), totalKg }), "totalKg");
  }
  for (const minOrderKg of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    await expectValidationError(new BatchModel({ ...validBatch(), minOrderKg }), "minOrderKg");
  }
  // availableKg validators are checked on hydrated docs so the creation equality rule is not the trigger.
  for (const availableKg of [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    await expectValidationError(
      hydratedBatch({ ...validBatch(), totalKg: 100, availableKg }),
      "availableKg",
    );
  }
});

test("batch: price must be positive and delivery charge cannot be negative", async () => {
  for (const pricePerKg of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await expectValidationError(new BatchModel({ ...validBatch(), pricePerKg }), "pricePerKg");
  }
  for (const deliveryCharge of [-1, -0.01, Number.NaN, Number.POSITIVE_INFINITY]) {
    await expectValidationError(new BatchModel({ ...validBatch(), deliveryCharge }), "deliveryCharge");
  }

  const freeDelivery = new BatchModel({ ...validBatch(), deliveryCharge: 0 });
  await freeDelivery.validate();
  assert.equal(freeDelivery.deliveryCharge, 0);

  const fractionalPrice = new BatchModel({ ...validBatch(), pricePerKg: 119.5 });
  await fractionalPrice.validate();
  assert.equal(fractionalPrice.pricePerKg, 119.5);
});

test("batch: category and required fields are enforced", async () => {
  for (const category of CROP_CATEGORIES) {
    const batch = new BatchModel({ ...validBatch(), category });
    await batch.validate();
    assert.equal(batch.category, category);
  }
  await expectValidationError(new BatchModel({ ...validBatch(), category: "Meat" }), "category");

  for (const field of [
    "cropId",
    "cropName",
    "category",
    "title",
    "description",
    "image",
    "district",
    "harvestDate",
    "totalKg",
    "pricePerKg",
    "minOrderKg",
    "deliveryCharge",
    "operatorName",
    "operatorEmail",
    "farmName",
  ] as const) {
    const data = validBatch();
    delete data[field];
    await expectValidationError(new BatchModel(data), field);
  }
});

test("batch: invalid operator email is rejected", async () => {
  for (const operatorEmail of ["not-an-email", "operator@", "@example.com"]) {
    await expectValidationError(new BatchModel({ ...validBatch(), operatorEmail }), "operatorEmail");
  }
});
