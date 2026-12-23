import Stripe from "stripe";
import { Types, type ClientSession } from "mongoose";
import { BatchModel } from "../batches/batch.model";
import { OrderModel, type Order } from "../orders/order.model";
import { PaymentModel, type Payment } from "./payment.model";
import { AppError } from "../../utils/AppError";

type WebhookAction =
  | "capture"
  | "observe"
  | "payment-intent-failed"
  | "async-payment-failed"
  | "expired";

export interface PaymentEventDescriptor {
  readonly eventId: string;
  readonly action: WebhookAction;
  readonly paymentId: Types.ObjectId;
  readonly orderId: Types.ObjectId;
  readonly paymentRef: string;
  readonly orderRef: string;
  readonly amount: number;
  readonly currency: string;
  readonly checkoutSessionId?: string;
  readonly paymentIntentId?: string;
  readonly customerId?: string;
  readonly stripePaymentStatus?: string;
}

export type WebhookPaymentRecord = Pick<
  Payment,
  | "paymentRef"
  | "orderId"
  | "batchId"
  | "stripeCheckoutSessionId"
  | "stripePaymentIntentId"
  | "stripeCustomerId"
  | "orderAmountBdt"
  | "amount"
  | "currency"
  | "status"
  | "captureDisposition"
  | "processedStripeEventIds"
> & { readonly _id: Types.ObjectId };

export type WebhookOrderRecord = Pick<
  Order,
  | "orderRef"
  | "batchId"
  | "quantityKg"
  | "totalAmount"
  | "status"
  | "paymentStatus"
  | "settledPaymentId"
> & { readonly _id: Types.ObjectId };

interface WebhookDependencies {
  readonly paymentModel?: typeof PaymentModel;
  readonly orderModel?: typeof OrderModel;
  readonly batchModel?: typeof BatchModel;
  readonly now?: () => Date;
  readonly startSession?: () => Promise<ClientSession>;
}

export type WebhookProcessingResult = "processed" | "duplicate" | "ignored";

function invalidWebhook(message: string): AppError {
  return new AppError(400, message, true, { code: "INVALID_WEBHOOK_EVENT" });
}

function metadataValue(metadata: Stripe.Metadata | null, field: string): string {
  const value = metadata?.[field];
  if (typeof value !== "string" || value.length === 0) {
    throw invalidWebhook("Stripe event metadata does not match a payment attempt.");
  }
  return value;
}

function parseMetadataId(value: string): Types.ObjectId {
  if (!/^[a-f\d]{24}$/i.test(value)) {
    throw invalidWebhook("Stripe event metadata does not match a payment attempt.");
  }
  return new Types.ObjectId(value);
}

function stripeObjectId(value: string | { readonly id: string } | null): string | undefined {
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object") return value.id;
  return undefined;
}

export function parseStripePaymentEvent(
  event: Stripe.Event,
): PaymentEventDescriptor | undefined {
  const supported =
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded" ||
    event.type === "checkout.session.async_payment_failed" ||
    event.type === "checkout.session.expired" ||
    event.type === "payment_intent.payment_failed";
  if (!supported) return undefined;
  if (event.livemode !== false) {
    throw invalidWebhook("Live Stripe events are not accepted.");
  }

  if (event.type === "payment_intent.payment_failed") {
    const intent = event.data.object;
    const metadata = intent.metadata;
    return {
      eventId: event.id,
      action: "payment-intent-failed",
      paymentId: parseMetadataId(metadataValue(metadata, "paymentId")),
      orderId: parseMetadataId(metadataValue(metadata, "orderId")),
      paymentRef: metadataValue(metadata, "paymentRef"),
      orderRef: metadataValue(metadata, "orderRef"),
      amount: intent.amount,
      currency: intent.currency.toLowerCase(),
      paymentIntentId: intent.id,
      stripePaymentStatus: intent.status,
    };
  }

  const checkout = event.data.object;
  if (checkout.mode !== "payment" || !/^cs_test_[A-Za-z0-9_]{8,}$/.test(checkout.id)) {
    throw invalidWebhook("Stripe Checkout session is not an eligible test payment.");
  }
  const paymentId = parseMetadataId(metadataValue(checkout.metadata, "paymentId"));
  const orderId = parseMetadataId(metadataValue(checkout.metadata, "orderId"));
  if (checkout.client_reference_id !== orderId.toHexString()) {
    throw invalidWebhook("Stripe Checkout session reference does not match its order.");
  }
  if (
    typeof checkout.amount_total !== "number" ||
    typeof checkout.currency !== "string"
  ) {
    throw invalidWebhook("Stripe Checkout session is missing its amount or currency.");
  }
  let action: WebhookAction;
  if (event.type === "checkout.session.completed") {
    action = checkout.payment_status === "paid" ? "capture" : "observe";
  } else if (event.type === "checkout.session.async_payment_succeeded") {
    if (checkout.payment_status !== "paid") {
      throw invalidWebhook("Stripe did not confirm the Checkout payment.");
    }
    action = "capture";
  } else if (event.type === "checkout.session.async_payment_failed") {
    action = "async-payment-failed";
  } else {
    action = "expired";
  }
  const paymentIntentId = stripeObjectId(checkout.payment_intent);
  const customerId = stripeObjectId(checkout.customer);
  return {
    eventId: event.id,
    action,
    paymentId,
    orderId,
    paymentRef: metadataValue(checkout.metadata, "paymentRef"),
    orderRef: metadataValue(checkout.metadata, "orderRef"),
    amount: checkout.amount_total,
    currency: checkout.currency.toLowerCase(),
    ...(paymentIntentId === undefined ? {} : { paymentIntentId }),
    ...(customerId === undefined ? {} : { customerId }),
    stripePaymentStatus: checkout.payment_status,
    checkoutSessionId: checkout.id,
  };
}

export function validateStripePaymentSnapshot(
  event: PaymentEventDescriptor,
  payment: WebhookPaymentRecord,
  order: WebhookOrderRecord,
): void {
  if (
    !payment.orderId.equals(event.orderId) ||
    !payment._id.equals(event.paymentId) ||
    !order._id.equals(event.orderId) ||
    !order.batchId.equals(payment.batchId) ||
    payment.paymentRef !== event.paymentRef ||
    order.orderRef !== event.orderRef ||
    payment.amount !== event.amount ||
    payment.currency !== "bdt" ||
    event.currency !== "bdt" ||
    payment.orderAmountBdt !== order.totalAmount
  ) {
    throw invalidWebhook("Stripe event details do not match the persisted order and payment.");
  }
  if (
    event.checkoutSessionId !== undefined &&
    payment.stripeCheckoutSessionId !== undefined &&
    payment.stripeCheckoutSessionId !== event.checkoutSessionId
  ) {
    throw invalidWebhook("Stripe Checkout session does not match the persisted payment.");
  }
  if (
    event.paymentIntentId !== undefined &&
    payment.stripePaymentIntentId !== undefined &&
    payment.stripePaymentIntentId !== event.paymentIntentId
  ) {
    throw invalidWebhook("Stripe PaymentIntent does not match the persisted payment.");
  }
}

function isCaptured(status: Payment["status"]): boolean {
  return status === "succeeded" || status === "refund_pending" || status === "refunded";
}

function isUnsettledOrder(order: WebhookOrderRecord): boolean {
  return order.status === "pending" && order.paymentStatus === "unpaid";
}

async function applyWebhookEvent(
  event: PaymentEventDescriptor,
  dependencies: Required<Pick<WebhookDependencies, "paymentModel" | "orderModel" | "batchModel" | "now">> & {
    readonly session: ClientSession;
  },
): Promise<WebhookProcessingResult> {
  const { paymentModel, orderModel, batchModel, now, session } = dependencies;
  const payment = await paymentModel
    .findById(event.paymentId)
    .session(session)
    .lean<WebhookPaymentRecord | null>()
    .exec();
  const order = await orderModel
    .findById(event.orderId)
    .session(session)
    .lean<WebhookOrderRecord | null>()
    .exec();
  if (payment === null || order === null) {
    throw invalidWebhook("Stripe event does not match a persisted order and payment.");
  }
  validateStripePaymentSnapshot(event, payment, order);

  const eventUpdate = await paymentModel.updateOne(
    { _id: payment._id, processedStripeEventIds: { $ne: event.eventId } },
    {
      $addToSet: { processedStripeEventIds: event.eventId },
      $set: {
        ...(event.checkoutSessionId === undefined
          ? {}
          : { stripeCheckoutSessionId: event.checkoutSessionId }),
        ...(event.paymentIntentId === undefined
          ? {}
          : { stripePaymentIntentId: event.paymentIntentId }),
        ...(event.customerId === undefined ? {} : { stripeCustomerId: event.customerId }),
      },
    },
    { session },
  );
  if (eventUpdate.matchedCount !== 1) return "duplicate";

  if (event.action === "observe") {
    await paymentModel.updateOne(
      { _id: payment._id },
      { $set: { stripePaymentStatus: event.stripePaymentStatus ?? "unpaid" } },
      { session },
    );
    return "processed";
  }

  if (event.action === "payment-intent-failed" || event.action === "async-payment-failed") {
    if (
      isCaptured(payment.status) ||
      payment.status === "cancelled" ||
      order.paymentStatus === "paid"
    ) {
      return "processed";
    }
    await paymentModel.updateOne(
      { _id: payment._id, status: { $nin: ["succeeded", "refund_pending", "refunded"] } },
      {
        $set: {
          status: "failed",
          ...(event.stripePaymentStatus === undefined
            ? {}
            : { stripePaymentStatus: event.stripePaymentStatus }),
        },
      },
      { session },
    );
    if (event.action === "async-payment-failed" && isUnsettledOrder(order)) {
      await orderModel.updateOne(
        { _id: order._id, status: "pending", paymentStatus: "unpaid" },
        { $set: { status: "failed" } },
        { session },
      );
    }
    return "processed";
  }

  if (event.action === "expired") {
    if (isCaptured(payment.status) || order.paymentStatus === "paid") return "processed";
    await paymentModel.updateOne(
      { _id: payment._id, status: { $nin: ["succeeded", "refund_pending", "refunded"] } },
      {
        $set: {
          status: "cancelled",
          checkoutCreationState: "expired",
          stripePaymentStatus: event.stripePaymentStatus ?? "unpaid",
        },
      },
      { session },
    );
    if (isUnsettledOrder(order)) {
      await orderModel.updateOne(
        { _id: order._id, status: "pending", paymentStatus: "unpaid" },
        { $set: { status: "cancelled" } },
        { session },
      );
    }
    return "processed";
  }

  if (isCaptured(payment.status)) {
    if (order.settledPaymentId?.equals(payment._id)) return "processed";
    if (order.settledPaymentId !== undefined) {
      await paymentModel.updateOne(
        { _id: payment._id },
        {
          $set: {
            status: "refund_pending",
            captureDisposition: "duplicate_capture",
            duplicateCaptureOfPaymentId: order.settledPaymentId,
            refundReason: "duplicate_capture",
            stripePaymentStatus: "paid",
          },
        },
        { session },
      );
      return "processed";
    }
  }

  const claim = await orderModel.updateOne(
    {
      _id: order._id,
      paymentStatus: { $ne: "paid" },
      $or: [{ settledPaymentId: { $exists: false } }, { settledPaymentId: null }],
    },
    { $set: { settledPaymentId: payment._id } },
    { session },
  );

  if (claim.modifiedCount === 1) {
    if (isUnsettledOrder(order)) {
      const stockClaim = await batchModel.updateOne(
        {
          _id: order.batchId,
          status: "open",
          harvestDate: { $gt: now() },
          availableKg: { $gte: order.quantityKg },
        },
        { $inc: { availableKg: -order.quantityKg } },
        { session },
      );
      if (stockClaim.modifiedCount === 1) {
        await orderModel.updateOne(
          { _id: order._id, settledPaymentId: payment._id },
          { $set: { status: "confirmed", paymentStatus: "paid" } },
          { session },
        );
        await paymentModel.updateOne(
          { _id: payment._id },
          {
            $set: {
              status: "succeeded",
              captureDisposition: "canonical",
              stripePaymentStatus: "paid",
            },
            $unset: { refundReason: "", duplicateCaptureOfPaymentId: "" },
          },
          { session },
        );
      } else {
        await orderModel.updateOne(
          { _id: order._id, settledPaymentId: payment._id },
          { $set: { status: "cancelled", paymentStatus: "refund_pending" } },
          { session },
        );
        await paymentModel.updateOne(
          { _id: payment._id },
          {
            $set: {
              status: "refund_pending",
              captureDisposition: "canonical",
              refundReason: "stock_unavailable",
              stripePaymentStatus: "paid",
            },
          },
          { session },
        );
      }
    } else {
      await orderModel.updateOne(
        { _id: order._id, settledPaymentId: payment._id },
        { $set: { status: "cancelled", paymentStatus: "refund_pending" } },
        { session },
      );
      await paymentModel.updateOne(
        { _id: payment._id },
        {
          $set: {
            status: "refund_pending",
            captureDisposition: "canonical",
            refundReason: "order_cancelled",
            stripePaymentStatus: "paid",
          },
        },
        { session },
      );
    }
    return "processed";
  }

  const currentOrder = await orderModel
    .findById(order._id)
    .session(session)
    .lean<WebhookOrderRecord | null>()
    .exec();
  if (currentOrder?.settledPaymentId?.equals(payment._id)) {
    await paymentModel.updateOne(
      { _id: payment._id },
      {
        $set: {
          status: currentOrder.paymentStatus === "paid" ? "succeeded" : "refund_pending",
          captureDisposition: "canonical",
          stripePaymentStatus: "paid",
          ...(currentOrder.paymentStatus === "paid" ? {} : { refundReason: "order_cancelled" }),
        },
        ...(currentOrder.paymentStatus === "paid"
          ? { $unset: { refundReason: "", duplicateCaptureOfPaymentId: "" } }
          : {}),
      },
      { session },
    );
    return "processed";
  }
  if (currentOrder?.settledPaymentId !== undefined) {
    await paymentModel.updateOne(
      { _id: payment._id },
      {
        $set: {
          status: "refund_pending",
          captureDisposition: "duplicate_capture",
          duplicateCaptureOfPaymentId: currentOrder.settledPaymentId,
          refundReason: "duplicate_capture",
          stripePaymentStatus: "paid",
        },
      },
      { session },
    );
    return "processed";
  }
  throw new AppError(503, "Payment settlement could not be completed.", true, {
    code: "PAYMENT_SETTLEMENT_UNAVAILABLE",
  });
}

export async function processStripeWebhookEvent(
  stripeEvent: Stripe.Event,
  dependencies: WebhookDependencies = {},
): Promise<WebhookProcessingResult> {
  const event = parseStripePaymentEvent(stripeEvent);
  if (event === undefined) return "ignored";

  const paymentModel = dependencies.paymentModel ?? PaymentModel;
  const orderModel = dependencies.orderModel ?? OrderModel;
  const batchModel = dependencies.batchModel ?? BatchModel;
  const now = dependencies.now ?? (() => new Date());
  const startSession = dependencies.startSession ?? (() => paymentModel.db.startSession());
  const session = await startSession();
  let result: WebhookProcessingResult = "processed";
  try {
    await session.withTransaction(async () => {
      result = await applyWebhookEvent(event, {
        paymentModel,
        orderModel,
        batchModel,
        now,
        session,
      });
    });
    return result;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === 11000 &&
      (error as Error & { readonly keyPattern?: Record<string, unknown> }).keyPattern?.processedStripeEventIds
    ) {
      const alreadyProcessed = await paymentModel.exists({
        processedStripeEventIds: event.eventId,
      });
      if (alreadyProcessed !== null) return "duplicate";
    }
    throw error;
  } finally {
    await session.endSession();
  }
}

export async function reconcileStripeCheckoutSession(
  checkoutSession: Stripe.Checkout.Session,
  dependencies: WebhookDependencies = {},
): Promise<WebhookProcessingResult> {
  if (checkoutSession.livemode !== false || checkoutSession.mode !== "payment") {
    return "ignored";
  }
  let eventType: "checkout.session.completed" | "checkout.session.expired";
  let suffix: string;
  if (checkoutSession.payment_status === "paid") {
    eventType = "checkout.session.completed";
    suffix = "paid";
  } else if (checkoutSession.status === "expired") {
    eventType = "checkout.session.expired";
    suffix = "expired";
  } else {
    return "ignored";
  }
  const syntheticEvent = {
    id: `evt_reconcile_${checkoutSession.id}_${suffix}`,
    type: eventType,
    livemode: false,
    data: { object: checkoutSession },
  } as unknown as Stripe.Event;
  return processStripeWebhookEvent(syntheticEvent, dependencies);
}
