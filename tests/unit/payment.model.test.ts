import test from "node:test";
import assert from "node:assert/strict";
import { PaymentModel } from "../../src/modules/payments/payment.model";
import { PAYMENT_STATUSES } from "../../src/types/enums";
import { expectValidationError, newObjectId } from "../helpers/validation";

function validPayment(): Record<string, unknown> {
  return {
    orderId: newObjectId(),
    batchId: newObjectId(),
    orderAmountBdt: 1500.5,
    amount: 150050,
    currency: "bdt",
    buyerEmail: "buyer@example.com",
    operatorEmail: "operator@example.com",
    cropName: "Himsagar Mango",
  };
}

test("payment: valid document applies defaults and keeps BDT and minor-unit values separate", async () => {
  const payment = new PaymentModel(validPayment());
  await payment.validate();
  assert.equal(payment.status, "pending");
  assert.equal(payment.checkoutCreationState, "prepared");
  assert.match(payment.paymentRef ?? "", /^KH-PAY-\d{4}-[A-Z2-7]{10}$/);
  assert.deepEqual(payment.processedStripeEventIds, []);
  assert.equal(payment.orderAmountBdt, 1500.5);
  assert.equal(payment.amount, 150050);
  assert.equal(payment.currency, "bdt");
  assert.equal(payment.stripeCheckoutSessionId, undefined);
  assert.equal(payment.stripePaymentIntentId, undefined);
  assert.equal(payment.stripeRefundId, undefined);
});

test("payment: currency is normalized to lowercase and must be a 3-letter code", async () => {
  const upper = new PaymentModel({ ...validPayment(), currency: "BDT" });
  await upper.validate();
  assert.equal(upper.currency, "bdt");

  const padded = new PaymentModel({ ...validPayment(), currency: " bdt " });
  await padded.validate();
  assert.equal(padded.currency, "bdt");

  for (const currency of ["taka", "tk", "usd1", "US DOLLAR", "bdtt", "12a"]) {
    await expectValidationError(new PaymentModel({ ...validPayment(), currency }), "currency");
  }
});

test("payment: amount is an integer in minor units and must be a positive safe integer", async () => {
  for (const amount of [1500.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    await expectValidationError(new PaymentModel({ ...validPayment(), amount }), "amount");
  }
  for (const amount of [1, 150050, Number.MAX_SAFE_INTEGER]) {
    const payment = new PaymentModel({ ...validPayment(), amount });
    await payment.validate();
    assert.equal(payment.amount, amount);
  }
});

test("payment: orderAmountBdt must be a positive finite BDT amount", async () => {
  for (const orderAmountBdt of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await expectValidationError(new PaymentModel({ ...validPayment(), orderAmountBdt }), "orderAmountBdt");
  }
  const fractional = new PaymentModel({ ...validPayment(), orderAmountBdt: 999.99 });
  await fractional.validate();
  assert.equal(fractional.orderAmountBdt, 999.99);
});

test("payment: status enum accepts exactly the six payment states", async () => {
  assert.deepEqual([...PAYMENT_STATUSES], [
    "pending",
    "succeeded",
    "failed",
    "cancelled",
    "refund_pending",
    "refunded",
  ]);
  for (const status of PAYMENT_STATUSES) {
    const payment = new PaymentModel({ ...validPayment(), status });
    await payment.validate();
    assert.equal(payment.status, status);
  }
  for (const status of ["paid", "completed", "expired", "refund", ""]) {
    await expectValidationError(new PaymentModel({ ...validPayment(), status }), "status");
  }
});

test("payment: optional Stripe identifiers accept values when present but reject blank strings", async () => {
  const payment = new PaymentModel({
    ...validPayment(),
    stripeCheckoutSessionId: "  cs_test_abc123  ",
    stripePaymentIntentId: "pi_test_abc123",
    stripeCustomerId: "cus_test_abc123",
    stripePaymentStatus: "paid",
    paymentMethodType: "card",
    stripeRefundId: "re_test_abc123",
  });
  await payment.validate();
  assert.equal(payment.stripeCheckoutSessionId, "cs_test_abc123");
  assert.equal(payment.stripePaymentIntentId, "pi_test_abc123");
  assert.equal(payment.stripeCustomerId, "cus_test_abc123");
  assert.equal(payment.stripePaymentStatus, "paid");
  assert.equal(payment.paymentMethodType, "card");
  assert.equal(payment.stripeRefundId, "re_test_abc123");

  for (const field of [
    "stripeCheckoutSessionId",
    "stripePaymentIntentId",
    "stripeCustomerId",
    "stripePaymentStatus",
    "paymentMethodType",
    "stripeRefundId",
  ] as const) {
    await expectValidationError(new PaymentModel({ ...validPayment(), [field]: "   " }), field);
  }
});

test("payment: one initial attempt has stable BDT data and no Stripe IDs before Checkout", async () => {
  const orderId = newObjectId();
  const batchId = newObjectId();
  const first = new PaymentModel({ ...validPayment(), orderId, batchId });
  await first.validate();

  assert.equal(first.orderId.toString(), orderId.toString());
  assert.equal(first.batchId.toString(), batchId.toString());
  assert.equal(first.stripeCheckoutSessionId, undefined);
  assert.equal(first.stripeCheckoutIdempotencyKey, undefined);
  assert.equal(first.stripeCheckoutUrl, undefined);
  assert.equal(first.checkoutIdempotencyExpiresAt, undefined);
});

test("payment: processedStripeEventIds validates uniqueness and defaults to a fresh array per document", async () => {
  const first = new PaymentModel(validPayment());
  const second = new PaymentModel(validPayment());
  await first.validate();
  await second.validate();
  assert.deepEqual(first.processedStripeEventIds, []);
  assert.notEqual(first.processedStripeEventIds, second.processedStripeEventIds);

  first.processedStripeEventIds = ["evt_1", "evt_2"];
  await first.validate();
  assert.deepEqual(first.processedStripeEventIds, ["evt_1", "evt_2"]);

  const duplicate = new PaymentModel({ ...validPayment(), processedStripeEventIds: ["evt_1", "evt_1"] });
  await expectValidationError(duplicate, "processedStripeEventIds");

  const blankEntry = new PaymentModel({ ...validPayment(), processedStripeEventIds: ["evt_1", "  "] });
  await expectValidationError(blankEntry, "processedStripeEventIds");
});

test("payment: required fields and email formats are enforced", async () => {
  for (const field of [
    "orderId",
    "batchId",
    "orderAmountBdt",
    "amount",
    "currency",
    "buyerEmail",
    "operatorEmail",
    "cropName",
  ] as const) {
    const data = validPayment();
    delete data[field];
    await expectValidationError(new PaymentModel(data), field);
  }

  await expectValidationError(new PaymentModel({ ...validPayment(), buyerEmail: "bad-email" }), "buyerEmail");
  await expectValidationError(
    new PaymentModel({ ...validPayment(), operatorEmail: "bad-email" }),
    "operatorEmail",
  );
});
