import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import Stripe from "stripe";
import { env } from "../../src/config/env";

const stripe = new Stripe(env.STRIPE_SECRET_KEY ?? "");

function signPayload(secret: string, payload: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const signedPayload = `${timestamp}.${payload}`;
  const signature = createHmac("sha256", secret).update(signedPayload).digest("hex");
  return `t=${timestamp},v1=${signature}`;
}

const event: Stripe.Event = {
  id: "evt_test_00000000000000",
  object: "event",
  api_version: "2026-12-16.endive",
  created: Math.floor(Date.now() / 1000),
  data: { object: { id: "cs_test_xyz", object: "checkout.session" } as unknown as Stripe.Checkout.Session },
  livemode: false,
  pending_webhooks: 1,
  request: null,
  type: "checkout.session.completed",
};

const secret = env.STRIPE_WEBHOOK_SECRET ?? "";
const payload = JSON.stringify(event);

test("constructWebhookEvent accepts a validly signed event", () => {
  const header = signPayload(secret, payload);
  const parsed = stripe.webhooks.constructEvent(payload, header, secret);
  assert.equal(parsed.id, event.id);
  assert.equal(parsed.type, event.type);
  assert.equal(parsed.livemode, false);
});

test("constructWebhookEvent rejects a tampered payload", () => {
  const header = signPayload(secret, payload);
  const tampered = payload.replace('"evt_test_00000000000000"', '"evt_test_00000000000001"');
  assert.throws(() => stripe.webhooks.constructEvent(tampered, header, secret));
});

test("constructWebhookEvent rejects an invalid signature", () => {
  assert.throws(() => stripe.webhooks.constructEvent(payload, "t=0,v1=bad", secret));
});

test("constructWebhookEvent rejects the wrong signing secret", () => {
  const header = signPayload(secret, payload);
  assert.throws(() => stripe.webhooks.constructEvent(payload, header, "whsec_wrong"));
});
