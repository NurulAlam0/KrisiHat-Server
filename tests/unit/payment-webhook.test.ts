import test from "node:test";
import assert from "node:assert/strict";
import Stripe from "stripe";
import { Types } from "mongoose";
import {
  parseStripePaymentEvent,
  validateStripePaymentSnapshot,
  type WebhookOrderRecord,
  type WebhookPaymentRecord,
} from "../../src/modules/payments/payment-webhook.service";
import { AppError } from "../../src/utils/AppError";

test("Stripe payment event validation: accepts a matching BDT test Checkout snapshot", () => {
  const paymentId = new Types.ObjectId();
  const orderId = new Types.ObjectId();
  const batchId = new Types.ObjectId();
  const paymentRef = "KH-PAY-2027-ABCDEFGH";
  const orderRef = "KH-ORD-2027-ABCDEFGH";
  const payment: WebhookPaymentRecord = {
    _id: paymentId,
    paymentRef,
    orderId,
    batchId,
    orderAmountBdt: 510,
    amount: 51000,
    currency: "bdt",
    status: "pending",
    processedStripeEventIds: [],
  };
  const order: WebhookOrderRecord = {
    _id: orderId,
    orderRef,
    batchId,
    quantityKg: 5,
    totalAmount: 510,
    status: "pending",
    paymentStatus: "unpaid",
  };
  const event = makeCheckoutEvent({
    paymentId: paymentId.toHexString(),
    orderId: orderId.toHexString(),
    paymentRef,
    orderRef,
    amount: payment.amount,
  });

  const descriptor = parseStripePaymentEvent(event);
  assert.ok(descriptor);
  assert.equal(descriptor.action, "capture");
  validateStripePaymentSnapshot(descriptor, payment, order);
});

test("Stripe payment event validation: rejects live events and mismatched amount or metadata", () => {
  const paymentId = new Types.ObjectId();
  const orderId = new Types.ObjectId();
  const batchId = new Types.ObjectId();
  const paymentRef = "KH-PAY-2027-ABCDEFGH";
  const orderRef = "KH-ORD-2027-ABCDEFGH";
  const payment: WebhookPaymentRecord = {
    _id: paymentId,
    paymentRef,
    orderId,
    batchId,
    orderAmountBdt: 510,
    amount: 51000,
    currency: "bdt",
    status: "pending",
    processedStripeEventIds: [],
  };
  const order: WebhookOrderRecord = {
    _id: orderId,
    orderRef,
    batchId,
    quantityKg: 5,
    totalAmount: 510,
    status: "pending",
    paymentStatus: "unpaid",
  };
  const validEvent = makeCheckoutEvent({
    paymentId: paymentId.toHexString(),
    orderId: orderId.toHexString(),
    paymentRef,
    orderRef,
    amount: payment.amount + 1,
  });
  const descriptor = parseStripePaymentEvent(validEvent);
  assert.ok(descriptor);
  assert.throws(
    () => validateStripePaymentSnapshot(descriptor, payment, order),
    (error: unknown) => error instanceof AppError && error.statusCode === 400,
  );

  assert.throws(
    () =>
      parseStripePaymentEvent({
        ...validEvent,
        livemode: true,
      }),
    (error: unknown) => error instanceof AppError && error.statusCode === 400,
  );

  assert.throws(
    () =>
      parseStripePaymentEvent(
        makeCheckoutEvent({
          paymentId: paymentId.toHexString(),
          orderId: orderId.toHexString(),
          paymentRef,
          orderRef,
          amount: payment.amount,
          clientReferenceId: new Types.ObjectId().toHexString(),
        }),
      ),
    (error: unknown) => error instanceof AppError && error.statusCode === 400,
  );
});

function makeCheckoutEvent(input: {
  readonly paymentId: string;
  readonly orderId: string;
  readonly paymentRef: string;
  readonly orderRef: string;
  readonly amount: number;
  readonly clientReferenceId?: string;
}): Stripe.Event {
  return {
    id: "evt_test_event_12345678",
    object: "event",
    api_version: null,
    created: 1,
    data: {
      object: {
        id: "cs_test_checkout_12345678",
        object: "checkout.session",
        mode: "payment",
        client_reference_id: input.clientReferenceId ?? input.orderId,
        metadata: {
          paymentId: input.paymentId,
          orderId: input.orderId,
          paymentRef: input.paymentRef,
          orderRef: input.orderRef,
        },
        amount_total: input.amount,
        currency: "bdt",
        payment_status: "paid",
        payment_intent: "pi_test_intent_12345678",
        customer: null,
      } as unknown as Stripe.Checkout.Session,
    },
    livemode: false,
    pending_webhooks: 1,
    request: null,
    type: "checkout.session.completed",
  } as Stripe.Event;
}
