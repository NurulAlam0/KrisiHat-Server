import test from "node:test";
import assert from "node:assert/strict";
import { isTestStripeSecretKey } from "../../src/config/env";

test("Stripe configuration accepts only explicit test secret keys", () => {
  assert.equal(isTestStripeSecretKey("sk_test_12345678"), true);
  assert.equal(isTestStripeSecretKey("sk_live_12345678"), false);
  assert.equal(isTestStripeSecretKey("rk_test_12345678"), false);
  assert.equal(isTestStripeSecretKey("sk_test_short"), false);
});
