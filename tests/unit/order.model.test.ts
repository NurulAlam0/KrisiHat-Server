import test from "node:test";
import assert from "node:assert/strict";
import { OrderModel } from "../../src/modules/orders/order.model";
import { generateOrderRef, ORDER_REF_PATTERN } from "../../src/modules/orders/order-ref";
import { ORDER_PAYMENT_STATUSES, ORDER_STATUSES } from "../../src/types/enums";
import { expectValidationError, newObjectId } from "../helpers/validation";

function validOrder(): Record<string, unknown> {
  return {
    batchId: newObjectId(),
    batchTitle: "Rajshahi Himsagar Mango, early harvest",
    cropName: "Himsagar Mango",
    image: "https://example.com/batch.jpg",
    harvestDate: new Date("2027-06-01"),
    operatorEmail: "operator@example.com",
    farmName: "Karim Agro Farm",
    buyerName: "Ayesha Rahman",
    buyerEmail: "buyer@example.com",
    buyerPhone: "01712345678",
    deliveryAddress: "House 12, Road 5, Dhanmondi",
    deliveryDistrict: "Dhaka",
    quantityKg: 3,
    pricePerKg: 120.5,
    deliveryCharge: 60,
  };
}

test("order: valid document applies status defaults and calculates the total server-side", async () => {
  const order = new OrderModel(validOrder());
  await order.validate();
  assert.equal(order.status, "pending");
  assert.equal(order.paymentStatus, "unpaid");
  assert.equal(order.totalAmount, 3 * 120.5 + 60);
  assert.equal(order.buyerEmail, "buyer@example.com");
  assert.match(order.orderRef ?? "", ORDER_REF_PATTERN);
});

test("order references use the UTC year and cryptographically random Base32 values", () => {
  const first = generateOrderRef(new Date("2026-12-31T23:59:59.000Z"));
  const nextYear = generateOrderRef(new Date("2027-01-01T00:00:00.000Z"));
  assert.match(first, /^KH-ORD-2026-[A-Z2-7]{10}$/);
  assert.match(nextYear, /^KH-ORD-2027-[A-Z2-7]{10}$/);
  assert.equal(new Set(Array.from({ length: 100 }, () => generateOrderRef())).size, 100);
});

test("new orders replace client-supplied public references; legacy orders may lack one", async () => {
  const order = new OrderModel({ ...validOrder(), orderRef: "KH-ORD-2026-AAAAAAAAAA" });
  await order.validate();
  assert.match(order.orderRef ?? "", ORDER_REF_PATTERN);
  assert.notEqual(order.orderRef, "KH-ORD-2026-AAAAAAAAAA");
  assert.equal(OrderModel.schema.path("orderRef")?.options.immutable, true);

  const legacy = OrderModel.hydrate({ _id: newObjectId(), status: "pending" });
  assert.equal(legacy.orderRef, undefined);
});

test("order idempotency stores immutable SHA-256 digests and keeps legacy values optional", async () => {
  const valid = new OrderModel({
    ...validOrder(),
    idempotencyKey: "a".repeat(64),
    idempotencyRequestHash: "b".repeat(64),
  });
  await valid.validate();
  assert.equal(OrderModel.schema.path("idempotencyKey")?.options.immutable, true);
  assert.equal(OrderModel.schema.path("idempotencyRequestHash")?.options.immutable, true);

  for (const [field, value] of [
    ["idempotencyKey", "raw-key"],
    ["idempotencyRequestHash", "not-a-digest"],
  ] as const) {
    await expectValidationError(
      new OrderModel({ ...validOrder(), [field]: value }),
      field,
    );
  }

  const legacy = new OrderModel(validOrder());
  await legacy.validate();
  assert.equal(legacy.idempotencyKey, undefined);
  assert.equal(legacy.idempotencyRequestHash, undefined);
});

test("order: a supplied totalAmount is overwritten from quantity, price and delivery charge", async () => {
  const tampered = new OrderModel({ ...validOrder(), totalAmount: 1 });
  await tampered.validate();
  assert.equal(tampered.totalAmount, 421.5);

  const missing = new OrderModel(validOrder());
  delete (missing as unknown as Record<string, unknown>).totalAmount;
  await missing.validate();
  assert.equal(missing.totalAmount, 421.5);
});

test("order: recomputes total when trusted components change before save", async () => {
  const order = new OrderModel(validOrder());
  await order.validate();
  assert.equal(order.totalAmount, 421.5);

  order.quantityKg = 5;
  order.deliveryCharge = 0;
  await order.validate();
  assert.equal(order.totalAmount, 5 * 120.5);
});

test("order: status and paymentStatus enums reject unknown values", async () => {
  assert.deepEqual([...ORDER_STATUSES], [
    "pending",
    "confirmed",
    "dispatched",
    "delivered",
    "failed",
    "cancelled",
  ]);
  assert.deepEqual([...ORDER_PAYMENT_STATUSES], ["unpaid", "paid", "refund_pending"]);

  for (const status of ORDER_STATUSES) {
    const order = new OrderModel({ ...validOrder(), status });
    await order.validate();
    assert.equal(order.status, status);
  }
  for (const status of ["paid", "completed", "refunded", ""]) {
    await expectValidationError(new OrderModel({ ...validOrder(), status }), "status");
  }

  for (const paymentStatus of ORDER_PAYMENT_STATUSES) {
    const order = new OrderModel({ ...validOrder(), paymentStatus });
    await order.validate();
    assert.equal(order.paymentStatus, paymentStatus);
  }
  for (const paymentStatus of ["refunded", "pending", "failed", "unpaid "]) {
    await expectValidationError(new OrderModel({ ...validOrder(), paymentStatus }), "paymentStatus");
  }
});

test("order: quantity must be a positive whole number", async () => {
  for (const quantityKg of [0, -2, 1.5, 0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await expectValidationError(new OrderModel({ ...validOrder(), quantityKg }), "quantityKg");
  }
  const single = new OrderModel({ ...validOrder(), quantityKg: 1 });
  await single.validate();
  assert.equal(single.quantityKg, 1);
});

test("order: price must be positive and delivery charge cannot be negative", async () => {
  for (const pricePerKg of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
    await expectValidationError(new OrderModel({ ...validOrder(), pricePerKg }), "pricePerKg");
  }
  for (const deliveryCharge of [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    await expectValidationError(new OrderModel({ ...validOrder(), deliveryCharge }), "deliveryCharge");
  }

  const freeDelivery = new OrderModel({ ...validOrder(), deliveryCharge: 0 });
  await freeDelivery.validate();
  assert.equal(freeDelivery.totalAmount, 3 * 120.5);
});

test("order: buyer and operator emails must be valid", async () => {
  for (const buyerEmail of ["not-an-email", "buyer@", "@example.com"]) {
    await expectValidationError(new OrderModel({ ...validOrder(), buyerEmail }), "buyerEmail");
  }
  for (const operatorEmail of ["not-an-email", "operator@example"]) {
    await expectValidationError(new OrderModel({ ...validOrder(), operatorEmail }), "operatorEmail");
  }
});

test("order: required fields and snapshot fields are enforced", async () => {
  for (const field of [
    "batchId",
    "batchTitle",
    "cropName",
    "image",
    "harvestDate",
    "operatorEmail",
    "farmName",
    "buyerName",
    "buyerEmail",
    "buyerPhone",
    "deliveryAddress",
    "deliveryDistrict",
    "quantityKg",
    "pricePerKg",
    "deliveryCharge",
  ] as const) {
    const data = validOrder();
    delete data[field];
    await expectValidationError(new OrderModel(data), field);
  }
});

test("order: snapshots are independent strings/values, not references to the batch", async () => {
  const order = new OrderModel({ ...validOrder(), batchTitle: "Original Title", pricePerKg: 99 });
  await order.validate();
  assert.equal(order.batchTitle, "Original Title");
  assert.equal(order.pricePerKg, 99);
  assert.equal(order.totalAmount, 3 * 99 + 60);
});
