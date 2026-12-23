import { Types } from "mongoose";
import { OrderModel } from "./order.model";
import { ORDER_REF_PATTERN, generateOrderRef } from "./order-ref";
import { PaymentModel } from "../payments/payment.model";

const ORDER_REF_INDEX_OPTIONS = {
  unique: true,
  name: "orderRef_1",
  partialFilterExpression: { orderRef: { $type: "string", $gt: "" } },
} as const;
const SETTLED_PAYMENT_INDEX_OPTIONS = {
  unique: true,
  name: "settledPaymentId_1",
  partialFilterExpression: { settledPaymentId: { $type: "objectId" } },
} as const;
const MISSING_ORDER_REF = {
  $or: [{ orderRef: { $exists: false } }, { orderRef: null }, { orderRef: "" }],
};

interface DuplicateValue {
  readonly _id: string;
  readonly count: number;
}

interface InvalidOrderRef {
  readonly _id: Types.ObjectId;
  readonly orderRef: string;
}

interface InvalidSettledLink {
  readonly _id: Types.ObjectId;
}

export interface OrderRefPreflight {
  readonly duplicateRefs: readonly DuplicateValue[];
  readonly invalidRefs: readonly InvalidOrderRef[];
  readonly duplicateSettledPaymentIds: readonly DuplicateValue[];
  readonly invalidSettledPaymentLinks: readonly InvalidSettledLink[];
  readonly missingCount: number;
}

export interface OrderRefBackfillResult {
  readonly orderRefsUpdated: number;
  readonly settledPaymentsLinked: number;
  readonly unresolvedSettlements: number;
  readonly unresolvedOrderIds: readonly string[];
}

export async function inspectOrderReferences(): Promise<OrderRefPreflight> {
  const [duplicateRefs, invalidRefs, duplicateSettledPaymentIds, invalidSettledPaymentLinks, missingCount] =
    await Promise.all([
      OrderModel.aggregate<DuplicateValue>([
        { $match: { orderRef: { $type: "string", $gt: "" } } },
        { $group: { _id: "$orderRef", count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $sort: { _id: 1 } },
        { $limit: 100 },
      ]).exec(),
      OrderModel.find({
        orderRef: { $type: "string", $gt: "", $not: ORDER_REF_PATTERN },
      })
        .select("_id orderRef")
        .sort({ _id: 1 })
        .limit(100)
        .lean<InvalidOrderRef[]>()
        .exec(),
      OrderModel.aggregate<DuplicateValue>([
        { $match: { settledPaymentId: { $type: "objectId" } } },
        { $group: { _id: "$settledPaymentId", count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $sort: { _id: 1 } },
        { $limit: 100 },
      ]).exec(),
      OrderModel.aggregate<InvalidSettledLink>([
        { $match: { settledPaymentId: { $type: "objectId" } } },
        {
          $lookup: {
            from: PaymentModel.collection.collectionName,
            let: { paymentId: "$settledPaymentId", orderId: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$_id", "$$paymentId"] },
                      { $eq: ["$orderId", "$$orderId"] },
                    ],
                  },
                },
              },
              { $limit: 1 },
            ],
            as: "matchingPayment",
          },
        },
        { $match: { "matchingPayment.0": { $exists: false } } },
        { $project: { _id: 1 } },
        { $limit: 100 },
      ]).exec(),
      OrderModel.countDocuments(MISSING_ORDER_REF).exec(),
    ]);

  return {
    duplicateRefs,
    invalidRefs,
    duplicateSettledPaymentIds,
    invalidSettledPaymentLinks,
    missingCount,
  };
}

export function hasOrderReferenceBlockers(preflight: OrderRefPreflight): boolean {
  return (
    preflight.duplicateRefs.length > 0 ||
    preflight.invalidRefs.length > 0 ||
    preflight.duplicateSettledPaymentIds.length > 0 ||
    preflight.invalidSettledPaymentLinks.length > 0
  );
}

export async function backfillOrderReferences(batchSize = 200): Promise<OrderRefBackfillResult> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1_000) {
    throw new RangeError("Order reference backfill size must be between 1 and 1000.");
  }

  const preflight = await inspectOrderReferences();
  if (hasOrderReferenceBlockers(preflight)) {
    throw new Error("Order reference preflight found duplicate or malformed references or invalid payment links.");
  }

  await OrderModel.collection.createIndex({ orderRef: 1 }, ORDER_REF_INDEX_OPTIONS);
  await OrderModel.collection.createIndex(
    { settledPaymentId: 1 },
    SETTLED_PAYMENT_INDEX_OPTIONS,
  );

  let orderRefsUpdated = 0;
  while (true) {
    const missing = await OrderModel.find(MISSING_ORDER_REF)
      .select("_id")
      .sort({ _id: 1 })
      .limit(batchSize)
      .lean<{ _id: Types.ObjectId }[]>()
      .exec();
    if (missing.length === 0) break;

    for (const order of missing) {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          const result = await OrderModel.updateOne(
            { $and: [{ _id: order._id }, MISSING_ORDER_REF] },
            { $set: { orderRef: generateOrderRef() } },
          ).exec();
          orderRefsUpdated += result.modifiedCount;
          break;
        } catch (error) {
          if (!isDuplicateKeyError(error) || attempt === 9) throw error;
        }
      }
    }
  }

  let settledPaymentsLinked = 0;
  let unresolvedSettlements = 0;
  const unresolvedOrderIds: string[] = [];
  let lastOrderId: Types.ObjectId | undefined;
  while (true) {
    const orders = await OrderModel.find({
      paymentStatus: { $in: ["paid", "refund_pending"] },
      settledPaymentId: { $exists: false },
      ...(lastOrderId === undefined ? {} : { _id: { $gt: lastOrderId } }),
    })
      .select("_id")
      .sort({ _id: 1 })
      .limit(batchSize)
      .lean<{ _id: Types.ObjectId }[]>()
      .exec();
    if (orders.length === 0) break;
    lastOrderId = orders[orders.length - 1]!._id;

    const orderIds = orders.map((order) => order._id);
    const successfulAttempts = await PaymentModel.find({
      orderId: { $in: orderIds },
      status: { $in: ["succeeded", "refund_pending", "refunded"] },
    })
      .select("_id orderId")
      .sort({ createdAt: 1, _id: 1 })
      .lean<{ _id: Types.ObjectId; orderId: Types.ObjectId }[]>()
      .exec();
    const attemptsByOrder = new Map<string, Types.ObjectId[]>();
    for (const payment of successfulAttempts) {
      const key = payment.orderId.toString();
      const attempts = attemptsByOrder.get(key) ?? [];
      attempts.push(payment._id);
      attemptsByOrder.set(key, attempts);
    }

    for (const order of orders) {
      const attempts = attemptsByOrder.get(order._id.toString()) ?? [];
      if (attempts.length !== 1) {
        unresolvedSettlements += 1;
        if (unresolvedOrderIds.length < 100) unresolvedOrderIds.push(order._id.toString());
        continue;
      }
      const result = await OrderModel.updateOne(
        { _id: order._id, settledPaymentId: { $exists: false } },
        { $set: { settledPaymentId: attempts[0] } },
      ).exec();
      settledPaymentsLinked += result.modifiedCount;
    }
  }

  return {
    orderRefsUpdated,
    settledPaymentsLinked,
    unresolvedSettlements,
    unresolvedOrderIds,
  };
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === 11000
  );
}
