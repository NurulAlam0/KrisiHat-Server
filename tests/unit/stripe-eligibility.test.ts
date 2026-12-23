import test from "node:test";
import assert from "node:assert/strict";
import {
  assertStripeTestEligibility,
  isStripeCheckoutUrl,
} from "../../src/modules/payments/stripe-gateway";

const baseAccount = {
  id: "acct_1Uc4ENRWWYZeutTX",
  country: "US",
  default_currency: "usd",
  charges_enabled: false,
  details_submitted: false,
};

test("test-mode eligibility passes for an unactivated US test account with BDT", () => {
  const result = assertStripeTestEligibility({
    secretKey: "sk_test_dummy",
    currency: "bdt",
    accountId: undefined,
    account: baseAccount,
  });
  assert.equal(result.accountId, "acct_1Uc4ENRWWYZeutTX");
  assert.equal(result.currency, "bdt");
});

test("test-mode eligibility accepts trimmed uppercase currency", () => {
  const result = assertStripeTestEligibility({
    secretKey: "sk_test_dummy",
    currency: " BDT ",
    accountId: undefined,
    account: baseAccount,
  });
  assert.equal(result.currency, "bdt");
});

test("live secret keys are rejected unconditionally", () => {
  assert.throws(
    () =>
      assertStripeTestEligibility({
        secretKey: "sk_live_12345678",
        currency: "bdt",
        accountId: undefined,
        account: baseAccount,
      }),
    { code: "PAYMENT_LIVE_KEY_REJECTED" },
  );
});

test("non-test keys are rejected", () => {
  assert.throws(
    () =>
      assertStripeTestEligibility({
        secretKey: "rk_test_12345678",
        currency: "bdt",
        accountId: undefined,
        account: baseAccount,
      }),
    { code: "PAYMENT_CONFIGURATION_MISSING" },
  );
});

test("missing secret key is rejected", () => {
  assert.throws(
    () =>
      assertStripeTestEligibility({
        secretKey: undefined,
        currency: "bdt",
        accountId: undefined,
        account: baseAccount,
      }),
    { code: "PAYMENT_CONFIGURATION_MISSING" },
  );
});

test("non-BDT currency is rejected", () => {
  assert.throws(
    () =>
      assertStripeTestEligibility({
        secretKey: "sk_test_dummy",
        currency: "usd",
        accountId: undefined,
        account: baseAccount,
      }),
    { code: "PAYMENT_CURRENCY_UNAVAILABLE" },
  );
});

test("configured account id mismatch is rejected", () => {
  assert.throws(
    () =>
      assertStripeTestEligibility({
        secretKey: "sk_test_dummy",
        currency: "bdt",
        accountId: "acct_other",
        account: baseAccount,
      }),
    { code: "PAYMENT_ACCOUNT_NOT_ELIGIBLE" },
  );
});

test("configured account id match passes", () => {
  const result = assertStripeTestEligibility({
    secretKey: "sk_test_dummy",
    currency: "bdt",
    accountId: "acct_1Uc4ENRWWYZeutTX",
    account: baseAccount,
  });
  assert.equal(result.accountId, "acct_1Uc4ENRWWYZeutTX");
});

test("isStripeCheckoutUrl accepts only the official Stripe Checkout host over https", () => {
  assert.equal(isStripeCheckoutUrl("https://checkout.stripe.com/c/pay/cs_test_xyz"), true);
  assert.equal(isStripeCheckoutUrl("http://checkout.stripe.com/c/pay/xyz"), false);
  assert.equal(isStripeCheckoutUrl("https://checkout.stripe.com.evil.example/c/pay/xyz"), false);
  assert.equal(isStripeCheckoutUrl("https://evil.example/c/pay/xyz"), false);
  assert.equal(isStripeCheckoutUrl("not a url"), false);
  assert.equal(isStripeCheckoutUrl("https://checkout.stripe.com"), true);
});
