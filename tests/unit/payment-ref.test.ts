import test from "node:test";
import assert from "node:assert/strict";
import { generatePaymentRef, PAYMENT_REF_PATTERN } from "../../src/modules/payments/payment-ref";

test("payment references are immutable-format, non-sequential identifiers", () => {
  const first = generatePaymentRef(new Date("2027-01-02T00:00:00.000Z"));
  const second = generatePaymentRef(new Date("2027-01-02T00:00:00.000Z"));
  assert.match(first, PAYMENT_REF_PATTERN);
  assert.match(second, PAYMENT_REF_PATTERN);
  assert.notEqual(first, second);
  assert.ok(first.startsWith("KH-PAY-2027-"));
});
