import type { OrderModel } from "../orders/order.model";
import type { PaymentModel } from "../payments/payment.model";

interface CurrencyAmount {
  readonly _id: string;
  readonly amount: number;
}

export interface DashboardRevenueSummary {
  readonly available: boolean;
  readonly grossSuccessfulPaymentsBdt: number;
  readonly refundedBdt: number;
  readonly netCollectedBdt: number;
  readonly refundPendingBdt: number;
  readonly duplicateCaptureRefundPendingBdt: number;
  readonly totalRefundPendingBdt: number;
  readonly duplicateCaptureExposureBdt: number;
  readonly capturedAmountsByCurrency: Record<string, number>;
  readonly refundedAmountsByCurrency: Record<string, number>;
  readonly netCapturedAmountsByCurrency: Record<string, number>;
  readonly currency: "BDT";
}

export async function getDashboardRevenueSummary(
  paymentModel: typeof PaymentModel,
  orderModel: typeof OrderModel,
  filter: Record<string, unknown>,
): Promise<DashboardRevenueSummary> {
  const [bdtResult, currencyResult] = await Promise.all([
    paymentModel
      .aggregate<{
        readonly _id: null;
        readonly grossSuccessfulPaymentsBdt: number;
        readonly refundedBdt: number;
        readonly refundPendingBdt: number;
        readonly duplicateCaptureRefundPendingBdt: number;
        readonly duplicateCaptureExposureBdt: number;
        readonly unreconciledCount: number;
      }>([
        { $match: filter },
        {
          $lookup: {
            from: orderModel.collection.collectionName,
            localField: "orderId",
            foreignField: "_id",
            as: "order",
          },
        },
        { $unwind: { path: "$order", preserveNullAndEmptyArrays: true } },
        {
          $addFields: {
            isCaptured: { $in: ["$status", ["succeeded", "refund_pending", "refunded"]] },
            isCanonical: { $eq: ["$order.settledPaymentId", "$_id"] },
          },
        },
        {
          $group: {
            _id: null,
            grossSuccessfulPaymentsBdt: {
              $sum: {
                $cond: [
                  { $and: ["$isCanonical", "$isCaptured"] },
                  "$orderAmountBdt",
                  0,
                ],
              },
            },
            refundedBdt: {
              $sum: {
                $cond: [
                  { $and: ["$isCanonical", { $eq: ["$status", "refunded"] }] },
                  "$orderAmountBdt",
                  0,
                ],
              },
            },
            refundPendingBdt: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      "$isCanonical",
                      {
                        $or: [
                          { $eq: ["$order.paymentStatus", "refund_pending"] },
                          { $eq: ["$status", "refund_pending"] },
                        ],
                      },
                    ],
                  },
                  "$orderAmountBdt",
                  0,
                ],
              },
            },
            duplicateCaptureRefundPendingBdt: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      "$isCaptured",
                      { $not: ["$isCanonical"] },
                      { $eq: ["$status", "refund_pending"] },
                    ],
                  },
                  "$orderAmountBdt",
                  0,
                ],
              },
            },
            duplicateCaptureExposureBdt: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      "$isCaptured",
                      { $not: ["$isCanonical"] },
                      { $ne: ["$status", "refunded"] },
                    ],
                  },
                  "$orderAmountBdt",
                  0,
                ],
              },
            },
            unreconciledCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      "$isCaptured",
                      { $not: ["$isCanonical"] },
                      { $ne: ["$captureDisposition", "duplicate_capture"] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ])
      .exec(),
    paymentModel
      .aggregate<{ readonly captured: CurrencyAmount[]; readonly refunded: CurrencyAmount[] }>([
        { $match: filter },
        {
          $facet: {
            captured: [
              { $match: { status: { $in: ["succeeded", "refund_pending", "refunded"] } } },
              { $group: { _id: "$currency", amount: { $sum: "$amount" } } },
            ],
            refunded: [
              { $match: { status: "refunded" } },
              { $group: { _id: "$currency", amount: { $sum: "$amount" } } },
            ],
          },
        },
      ])
      .exec(),
  ]);

  const bdt = bdtResult[0];
  const currencyRows = currencyResult[0];
  const captured = Object.fromEntries(
    (currencyRows?.captured ?? []).map((row) => [row._id, row.amount]),
  );
  const refunded = Object.fromEntries(
    (currencyRows?.refunded ?? []).map((row) => [row._id, row.amount]),
  );
  const netCaptured = Object.fromEntries(
    [...new Set([...Object.keys(captured), ...Object.keys(refunded)])].map((currency) => [
      currency,
      (captured[currency] ?? 0) - (refunded[currency] ?? 0),
    ]),
  );
  const available = (bdt?.unreconciledCount ?? 0) === 0;
  const gross = available ? bdt?.grossSuccessfulPaymentsBdt ?? 0 : 0;
  const refundedBdt = available ? bdt?.refundedBdt ?? 0 : 0;
  const refundPending = bdt?.refundPendingBdt ?? 0;
  const duplicateRefundPending = bdt?.duplicateCaptureRefundPendingBdt ?? 0;
  const duplicateExposure = bdt?.duplicateCaptureExposureBdt ?? 0;
  return {
    available,
    grossSuccessfulPaymentsBdt: gross,
    refundedBdt,
    netCollectedBdt: gross - refundedBdt,
    refundPendingBdt: refundPending,
    duplicateCaptureRefundPendingBdt: duplicateRefundPending,
    totalRefundPendingBdt: refundPending + duplicateRefundPending,
    duplicateCaptureExposureBdt: duplicateExposure,
    capturedAmountsByCurrency: captured,
    refundedAmountsByCurrency: refunded,
    netCapturedAmountsByCurrency: netCaptured,
    currency: "BDT",
  };
}
