import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { BatchModel, isBatchSoldOut, type Batch } from "../../src/modules/batches/batch.model";
import { CropModel } from "../../src/modules/crops/crop.model";
import { OrderModel } from "../../src/modules/orders/order.model";
import { PaymentModel } from "../../src/modules/payments/payment.model";
import { UserModel } from "../../src/modules/users/user.model";
import { COLLECTION_NAMES, MODEL_NAMES } from "../../src/types/database";
import { BATCH_STATUSES } from "../../src/types/enums";
import { newObjectId } from "../helpers/validation";

test("exactly five application models are registered", () => {
  assert.deepEqual([...mongoose.modelNames()].sort(), ["Batch", "Crop", "Order", "Payment", "User"]);
  assert.deepEqual(
    [UserModel.modelName, CropModel.modelName, BatchModel.modelName, OrderModel.modelName, PaymentModel.modelName],
    ["User", "Crop", "Batch", "Order", "Payment"],
  );
  assert.deepEqual(
    [COLLECTION_NAMES.users, COLLECTION_NAMES.crops, COLLECTION_NAMES.batches, COLLECTION_NAMES.orders, COLLECTION_NAMES.payments],
    ["users", "crops", "batches", "orders", "payments"],
  );
  assert.equal(MODEL_NAMES.user, "User");
  assert.equal(MODEL_NAMES.crop, "Crop");
  assert.equal(MODEL_NAMES.batch, "Batch");
  assert.equal(MODEL_NAMES.order, "Order");
  assert.equal(MODEL_NAMES.payment, "Payment");
});

test("every model explicitly targets its exact collection", () => {
  assert.equal(UserModel.collection.collectionName, "users");
  assert.equal(CropModel.collection.collectionName, "crops");
  assert.equal(BatchModel.collection.collectionName, "batches");
  assert.equal(OrderModel.collection.collectionName, "orders");
  assert.equal(PaymentModel.collection.collectionName, "payments");

  assert.equal(UserModel.schema.get("collection"), "users");
  assert.equal(CropModel.schema.get("collection"), "crops");
  assert.equal(BatchModel.schema.get("collection"), "batches");
  assert.equal(OrderModel.schema.get("collection"), "orders");
  assert.equal(PaymentModel.schema.get("collection"), "payments");
});

test("model relationships use the intended refs", () => {
  assert.equal(BatchModel.schema.paths.cropId?.options.ref, "Crop");
  assert.equal(OrderModel.schema.paths.batchId?.options.ref, "Batch");
  assert.equal(PaymentModel.schema.paths.orderId?.options.ref, "Order");
  assert.equal(PaymentModel.schema.paths.batchId?.options.ref, "Batch");
});

test("all models enable timestamps and none uses the legacy SSLCommerz tranId field", () => {
  for (const Model of [UserModel, CropModel, BatchModel, OrderModel, PaymentModel]) {
    assert.equal(Model.schema.options.timestamps, true, `${Model.modelName} should enable timestamps`);
    assert.notEqual(Model.schema.paths.createdAt, undefined, `${Model.modelName} creation time path`);
    assert.notEqual(Model.schema.paths.updatedAt, undefined, `${Model.modelName} update time path`);
    assert.equal(Model.schema.paths.tranId, undefined, `${Model.modelName} must not define tranId`);
  }
});

test('"Sold Out" is computed, never a stored batch status', () => {
  assert.deepEqual([...BATCH_STATUSES], ["open", "dispatched", "delivered", "cancelled"]);
  assert.equal(isBatchSoldOut({ availableKg: 0 }), true);
  assert.equal(isBatchSoldOut({ availableKg: 1 }), false);

  // The computed virtual is available on documents even though it is not stored.
  const doc = BatchModel.hydrate({
    _id: newObjectId(),
    cropId: newObjectId(),
    cropName: "Himsagar Mango",
    category: "Fruit",
    title: "Rajshahi Himsagar Mango",
    description: "Fresh harvest",
    image: "https://example.com/mango.jpg",
    district: "Rajshahi",
    harvestDate: new Date("2027-06-01"),
    totalKg: 100,
    availableKg: 0,
    pricePerKg: 120,
    minOrderKg: 5,
    deliveryCharge: 60,
    status: "open",
    operatorName: "Karim Uddin",
    operatorEmail: "karim@example.com",
    farmName: "Karim Agro Farm",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as Batch);
  assert.equal(doc.get("isSoldOut"), true);
  const withVirtuals = doc.toObject({ virtuals: true }) as unknown as Record<string, unknown>;
  assert.equal(withVirtuals.isSoldOut, true);
  assert.equal(doc.status, "open");
  assert.equal((doc.toObject() as unknown as Record<string, unknown>).isSoldOut, undefined);
});
