import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Types } from "mongoose";
import { AppError } from "../../src/utils/AppError";
import { parseOrderCreateInput, parseOrderListQuery } from "../../src/modules/orders/order-input";

const batchId = new Types.ObjectId().toHexString();
const validBody = {
  batchId,
  quantityKg: 8,
  buyerPhone: "01712345678",
  deliveryAddress: "  12 Example Road  ",
  deliveryDistrict: "dhaka",
};

test("order input stores digests of the raw key and normalized request body", () => {
  const key = randomUUID();
  const parsed = parseOrderCreateInput(validBody, key);
  const normalizedReplay = parseOrderCreateInput(
    { ...validBody, deliveryAddress: "12 Example Road", deliveryDistrict: "Dhaka" },
    key,
  );

  assert.notEqual(parsed.idempotencyKey, key);
  assert.match(parsed.idempotencyKey, /^[a-f\d]{64}$/);
  assert.match(parsed.idempotencyRequestHash, /^[a-f\d]{64}$/);
  assert.equal(parsed.idempotencyRequestHash, normalizedReplay.idempotencyRequestHash);
  assert.equal(parsed.deliveryDistrict, "Dhaka");
  assert.equal(parsed.deliveryAddress, "12 Example Road");
  assert.match(
    parseOrderCreateInput(validBody, "client.key_123456~").idempotencyKey,
    /^[a-f\d]{64}$/,
  );
});

test("order input rejects client-supplied identity, price and payment fields", () => {
  for (const extra of [
    { buyerEmail: "buyer@example.test" },
    { pricePerKg: 1 },
    { totalAmount: 1 },
    { status: "confirmed" },
  ]) {
    assert.throws(
      () => parseOrderCreateInput({ ...validBody, ...extra }, randomUUID()),
      (error: unknown) => error instanceof AppError && error.code === "VALIDATION_ERROR",
    );
  }
});

test("order input validates required key, quantity, phone, address and district", () => {
  const invalidCases: Array<{ readonly body: unknown; readonly key: string | undefined }> = [
    { body: validBody, key: undefined },
    { body: { ...validBody, quantityKg: 1.5 }, key: randomUUID() },
    { body: { ...validBody, buyerPhone: "123" }, key: randomUUID() },
    { body: { ...validBody, deliveryAddress: " " }, key: randomUUID() },
    { body: { ...validBody, deliveryDistrict: "Neverland" }, key: randomUUID() },
    { body: validBody, key: "short" },
  ];

  for (const invalid of invalidCases) {
    assert.throws(
      () => parseOrderCreateInput(invalid.body, invalid.key),
      (error: unknown) => error instanceof AppError && error.code === "VALIDATION_ERROR",
    );
  }
});

test("order list query validates supported filters, pagination and inclusive UTC dates", () => {
  const query = parseOrderListQuery({
    search: "Mango",
    status: "pending",
    paymentStatus: "unpaid",
    from: "2026-12-01",
    to: "2026-12-31",
    sort: "created-desc",
    page: "2",
    limit: "5",
  });

  assert.equal(query.page, 2);
  assert.equal(query.limit, 5);
  assert.equal(query.skip, 5);
  assert.equal(query.from?.toISOString(), "2026-12-01T00:00:00.000Z");
  assert.equal(query.toExclusive?.toISOString(), "2027-01-01T00:00:00.000Z");
  assert.equal(query.sort, "created-desc");

  for (const invalid of [
    { status: "unknown" },
    { sort: "price-desc" },
    { from: "2026-02-30" },
    { from: "2026-12-02", to: "2026-12-01" },
    { limit: "101" },
    { unexpected: "value" },
  ]) {
    assert.throws(
      () => parseOrderListQuery(invalid),
      (error: unknown) => error instanceof AppError && error.code === "INVALID_QUERY",
    );
  }
});
