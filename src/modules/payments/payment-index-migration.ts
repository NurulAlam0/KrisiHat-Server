import { PaymentModel } from "./payment.model";
import { PAYMENT_REF_PATTERN } from "./payment-ref";

interface DuplicateGroup {
  readonly _id: unknown;
  readonly count: number;
}

export interface PaymentIndexPreflight {
  readonly duplicateOrders: number;
  readonly duplicatePaymentReferences: number;
  readonly duplicateCheckoutKeys: number;
  readonly duplicateOrderIdempotencyKeys: number;
  readonly duplicateCheckoutSessions: number;
  readonly duplicatePaymentIntents: number;
  readonly duplicateWebhookEvents: number;
  readonly invalidRecords: number;
}

async function duplicateGroupCount(
  match: Record<string, unknown>,
  group: Record<string, unknown>,
): Promise<number> {
  const duplicates = await PaymentModel.aggregate<DuplicateGroup>([
    { $match: match },
    { $group: { _id: group, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 100 },
  ]).exec();
  return duplicates.length;
}

export async function inspectPaymentIndexes(): Promise<PaymentIndexPreflight> {
  const duplicateWebhookEvents = await PaymentModel.aggregate<DuplicateGroup>([
    { $unwind: "$processedStripeEventIds" },
    { $group: { _id: "$processedStripeEventIds", count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 100 },
  ])
    .exec()
    .then((duplicates) => duplicates.length);
  const [
    duplicateOrders,
    duplicatePaymentReferences,
    duplicateCheckoutKeys,
    duplicateOrderIdempotencyKeys,
    duplicateCheckoutSessions,
    duplicatePaymentIntents,
    invalidRecords,
  ] = await Promise.all([
    duplicateGroupCount({ orderId: { $type: "objectId" } }, { orderId: "$orderId" }),
    duplicateGroupCount(
      { paymentRef: { $type: "string", $gt: "" } },
      { paymentRef: "$paymentRef" },
    ),
    duplicateGroupCount(
      { stripeCheckoutIdempotencyKey: { $type: "string", $gt: "" } },
      { key: "$stripeCheckoutIdempotencyKey" },
    ),
    duplicateGroupCount(
      {
        orderIdempotencyKeyHash: { $type: "string", $gt: "" },
        buyerEmail: { $type: "string", $gt: "" },
      },
      { buyerEmail: "$buyerEmail", key: "$orderIdempotencyKeyHash" },
    ),
    duplicateGroupCount(
      { stripeCheckoutSessionId: { $type: "string", $gt: "" } },
      { sessionId: "$stripeCheckoutSessionId" },
    ),
    duplicateGroupCount(
      { stripePaymentIntentId: { $type: "string", $gt: "" } },
      { paymentIntentId: "$stripePaymentIntentId" },
    ),
    PaymentModel.countDocuments({
      $or: [
        {
          paymentRef: {
            $type: "string",
            $gt: "",
            $not: PAYMENT_REF_PATTERN,
          },
        },
        {
          orderIdempotencyKeyHash: {
            $type: "string",
            $gt: "",
            $not: /^[a-f\d]{64}$/,
          },
        },
        {
          stripeCheckoutIdempotencyKey: {
            $type: "string",
            $gt: "",
            $not: /^[A-Za-z0-9._:-]{1,255}$/,
          },
        },
      ],
    }).exec(),
  ]);
  return {
    duplicateOrders,
    duplicatePaymentReferences,
    duplicateCheckoutKeys,
    duplicateOrderIdempotencyKeys,
    duplicateCheckoutSessions,
    duplicatePaymentIntents,
    duplicateWebhookEvents,
    invalidRecords,
  };
}

export function hasPaymentIndexBlockers(preflight: PaymentIndexPreflight): boolean {
  return Object.values(preflight).some((count) => count > 0);
}
