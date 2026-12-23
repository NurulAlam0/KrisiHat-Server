import test from "node:test";
import assert from "node:assert/strict";
import { AppError } from "../../src/utils/AppError";
import {
  parseCheckoutSessionId,
  parsePaymentListQuery,
} from "../../src/modules/payments/payment-input";

test("payment query: defaults and validates pagination, sorting and filters", () => {
  assert.deepEqual(parsePaymentListQuery({}), {
    sort: "created-desc",
    page: 1,
    limit: 9,
    skip: 0,
  });

  const query = parsePaymentListQuery({
    search: " KH-PAY-2027 ",
    status: "refund_pending",
    currency: "BDT",
    from: "2027-01-02",
    to: "2027-01-03",
    sort: "created-asc",
    page: "3",
    limit: "20",
  });
  assert.equal(query.search, "KH-PAY-2027");
  assert.equal(query.status, "refund_pending");
  assert.equal(query.currency, "bdt");
  assert.equal(query.from?.toISOString(), "2027-01-02T00:00:00.000Z");
  assert.equal(query.toExclusive?.toISOString(), "2027-01-04T00:00:00.000Z");
  assert.equal(query.sort, "created-asc");
  assert.equal(query.skip, 40);
});

test("payment query: rejects repeated, unsupported and invalid values", () => {
  for (const query of [
    { status: ["pending", "failed"] },
    { status: "paid" },
    { currency: "us-dollar" },
    { from: "2027-02-29" },
    { from: "2027-01-03", to: "2027-01-02" },
    { limit: "101" },
    { sort: "amount-desc" },
    { unexpected: "true" },
  ]) {
    assert.throws(() => parsePaymentListQuery(query), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.statusCode, 400);
      return true;
    });
  }
});

test("payment status query: accepts only Stripe test Checkout Session IDs", () => {
  assert.equal(parseCheckoutSessionId("cs_test_12345678"), "cs_test_12345678");
  for (const value of [
    undefined,
    "cs_live_12345678",
    "cs_test_short",
    "not-a-session",
    ["cs_test_12345678"],
  ]) {
    assert.throws(() => parseCheckoutSessionId(value), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, "INVALID_SESSION_ID");
      return true;
    });
  }
});
