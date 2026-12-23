import test from "node:test";
import assert from "node:assert/strict";
import type { Model } from "mongoose";
import { BatchModel } from "../../src/modules/batches/batch.model";
import { CropModel } from "../../src/modules/crops/crop.model";
import { OrderModel } from "../../src/modules/orders/order.model";
import { PaymentModel } from "../../src/modules/payments/payment.model";
import { UserModel } from "../../src/modules/users/user.model";

type IndexEntry = [Record<string, unknown>, Record<string, unknown>];

function indexMap(Model: Model<never> | Model<unknown>): Map<string, Record<string, unknown>> {
  const entries = Model.schema.indexes() as IndexEntry[];
  const map = new Map<string, Record<string, unknown>>();
  for (const [fields, options] of entries) {
    const key = JSON.stringify(fields);
    assert.equal(map.has(key), false, `Duplicate index definition on ${Model.modelName}: ${key}`);
    map.set(key, options);
  }
  return map;
}

test("users indexes: unique email and role/verification lookup", () => {
  const indexes = indexMap(UserModel);
  assert.deepEqual([...indexes.keys()].sort(), [
    JSON.stringify({ email: 1 }),
    JSON.stringify({ role: 1, isVerified: 1 }),
  ]);
  assert.equal(indexes.get(JSON.stringify({ email: 1 }))?.unique, true);
  assert.equal(indexes.get(JSON.stringify({ role: 1, isVerified: 1 }))?.unique, undefined);
});

test("crops indexes: unique name and category/active lookup", () => {
  const indexes = indexMap(CropModel);
  assert.deepEqual([...indexes.keys()].sort(), [
    JSON.stringify({ category: 1, isActive: 1 }),
    JSON.stringify({ name: 1 }),
  ]);
  assert.equal(indexes.get(JSON.stringify({ name: 1 }))?.unique, true);
  assert.equal(indexes.get(JSON.stringify({ category: 1, isActive: 1 }))?.unique, undefined);
});

test("batches indexes cover catalog filters, history, availability and unique public references", () => {
  const indexes = indexMap(BatchModel);
  assert.deepEqual([...indexes.keys()].sort(), [
    JSON.stringify({ availableKg: 1 }),
    JSON.stringify({ batchRef: 1 }),
    JSON.stringify({ category: 1, district: 1 }),
    JSON.stringify({ cropId: 1 }),
    JSON.stringify({ operatorEmail: 1, createdAt: -1 }),
    JSON.stringify({ pricePerKg: 1 }),
    JSON.stringify({ status: 1, harvestDate: 1 }),
  ]);
  for (const options of indexes.values()) {
    if (options.unique === true) {
      assert.deepEqual(options.partialFilterExpression, {
        batchRef: { $type: "string", $gt: "" },
      });
    }
  }
  assert.equal(indexes.get(JSON.stringify({ batchRef: 1 }))?.unique, true);
});

test("orders indexes cover buyer history, batch status, operator and payment status", () => {
  const indexes = indexMap(OrderModel);
  assert.deepEqual([...indexes.keys()].sort(), [
    JSON.stringify({ batchId: 1, createdAt: -1 }),
    JSON.stringify({ batchId: 1, status: 1 }),
    JSON.stringify({ buyerEmail: 1, createdAt: -1 }),
    JSON.stringify({ buyerEmail: 1, idempotencyKey: 1 }),
    JSON.stringify({ operatorEmail: 1 }),
    JSON.stringify({ orderRef: 1 }),
    JSON.stringify({ paymentStatus: 1 }),
    JSON.stringify({ settledPaymentId: 1 }),
  ]);
  assert.equal(indexes.get(JSON.stringify({ orderRef: 1 }))?.unique, true);
  assert.deepEqual(indexes.get(JSON.stringify({ orderRef: 1 }))?.partialFilterExpression, {
    orderRef: { $type: "string", $gt: "" },
  });
  assert.equal(indexes.get(JSON.stringify({ settledPaymentId: 1 }))?.unique, true);
  assert.deepEqual(
    indexes.get(JSON.stringify({ settledPaymentId: 1 }))?.partialFilterExpression,
    { settledPaymentId: { $type: "objectId" } },
  );
  assert.equal(indexes.get(JSON.stringify({ buyerEmail: 1, idempotencyKey: 1 }))?.unique, true);
  assert.deepEqual(
    indexes.get(JSON.stringify({ buyerEmail: 1, idempotencyKey: 1 }))?.partialFilterExpression,
    { idempotencyKey: { $type: "string", $gt: "" } },
  );
  for (const fields of [
    { batchId: 1, status: 1 },
    { batchId: 1, createdAt: -1 },
    { buyerEmail: 1, createdAt: -1 },
    { operatorEmail: 1 },
    { paymentStatus: 1 },
  ]) {
    assert.notEqual(indexes.get(JSON.stringify(fields))?.unique, true);
  }
});

test("payments indexes: one attempt per order, unique references and webhook/idempotency guards", () => {
  const indexes = indexMap(PaymentModel);
  assert.deepEqual([...indexes.keys()].sort(), [
    JSON.stringify({ buyerEmail: 1, createdAt: -1 }),
    JSON.stringify({ buyerEmail: 1, orderIdempotencyKeyHash: 1 }),
    JSON.stringify({ operatorEmail: 1, createdAt: -1 }),
    JSON.stringify({ orderId: 1, createdAt: -1 }),
    JSON.stringify({ orderId: 1 }),
    JSON.stringify({ paymentRef: 1 }),
    JSON.stringify({ processedStripeEventIds: 1 }),
    JSON.stringify({ status: 1, createdAt: -1 }),
    JSON.stringify({ stripeCheckoutIdempotencyKey: 1 }),
    JSON.stringify({ stripeCheckoutSessionId: 1 }),
    JSON.stringify({ stripePaymentIntentId: 1 }),
  ]);

  assert.equal(indexes.get(JSON.stringify({ orderId: 1 }))?.unique, true);
  assert.equal(indexes.get(JSON.stringify({ paymentRef: 1 }))?.unique, true);
  assert.deepEqual(indexes.get(JSON.stringify({ paymentRef: 1 }))?.partialFilterExpression, {
    paymentRef: { $type: "string", $gt: "" },
  });
  assert.equal(
    indexes.get(JSON.stringify({ buyerEmail: 1, orderIdempotencyKeyHash: 1 }))?.unique,
    true,
  );
  assert.equal(indexes.get(JSON.stringify({ stripeCheckoutIdempotencyKey: 1 }))?.unique, true);
  assert.deepEqual(
    indexes.get(JSON.stringify({ stripeCheckoutIdempotencyKey: 1 }))?.partialFilterExpression,
    { stripeCheckoutIdempotencyKey: { $type: "string", $gt: "" } },
  );

  const checkout = indexes.get(JSON.stringify({ stripeCheckoutSessionId: 1 }));
  assert.equal(checkout?.unique, true);
  assert.deepEqual(checkout?.partialFilterExpression, {
    stripeCheckoutSessionId: { $type: "string" },
  });

  const intent = indexes.get(JSON.stringify({ stripePaymentIntentId: 1 }));
  assert.equal(intent?.unique, true);
  assert.deepEqual(intent?.partialFilterExpression, {
    stripePaymentIntentId: { $type: "string" },
  });

  const eventIds = indexes.get(JSON.stringify({ processedStripeEventIds: 1 }));
  assert.equal(eventIds?.unique, true);
  assert.deepEqual(eventIds?.partialFilterExpression, {
    processedStripeEventIds: { $type: "string" },
  });

  for (const fields of [
    { buyerEmail: 1, createdAt: -1 },
    { operatorEmail: 1, createdAt: -1 },
    { orderId: 1, createdAt: -1 },
    { status: 1, createdAt: -1 },
  ]) {
    const options = indexes.get(JSON.stringify(fields));
    assert.equal(options?.unique, undefined);
    assert.equal(options?.sparse, undefined);
  }

  // Stripe Customer and Refund identifiers are intentionally not unique:
  // one customer can be linked to many payments.
  assert.equal(indexes.has(JSON.stringify({ stripeCustomerId: 1 })), false);
  assert.equal(indexes.has(JSON.stringify({ stripeRefundId: 1 })), false);
});
