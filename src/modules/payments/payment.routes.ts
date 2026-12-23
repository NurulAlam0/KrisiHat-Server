import { Router, type RequestHandler } from "express";
import { Error as MongooseError, Types } from "mongoose";
import { BatchModel, type Batch } from "../batches/batch.model";
import { verifyToken } from "../../middlewares/verifyToken";
import { verifyUser } from "../../middlewares/role";
import { OrderModel, type Order } from "../orders/order.model";
import { AppError } from "../../utils/AppError";
import { escapeSearchTerm } from "../../utils/catalog-query";
import { PaymentModel, type Payment } from "./payment.model";
import {
  parseCheckoutSessionId,
  parsePaymentListQuery,
  type PaymentListQuery,
} from "./payment-input";
import {
  stripeGateway as defaultStripeGateway,
  isStripeCheckoutUrl,
  type StripeGateway,
} from "./stripe-gateway";
import { reconcileStripeCheckoutSession } from "./payment-webhook.service";

const STRIPE_IDEMPOTENCY_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

type PaymentRecord = Pick<
  Payment,
  | "paymentRef"
  | "orderId"
  | "batchId"
  | "orderIdempotencyKeyHash"
  | "stripeCheckoutIdempotencyKey"
  | "checkoutCreationState"
  | "checkoutCreationStartedAt"
  | "checkoutIdempotencyExpiresAt"
  | "stripeCheckoutSessionId"
  | "stripeCheckoutUrl"
  | "stripeCheckoutExpiresAt"
  | "stripePaymentIntentId"
  | "stripeCustomerId"
  | "orderAmountBdt"
  | "amount"
  | "currency"
  | "status"
  | "stripePaymentStatus"
  | "paymentMethodType"
  | "buyerEmail"
  | "cropName"
  | "createdAt"
  | "updatedAt"
> & { readonly _id: Types.ObjectId };
interface PaymentFilter {
  buyerEmail?: string;
  status?: Payment["status"];
  currency?: string;
  createdAt?: { $gte?: Date; $lt?: Date };
  paymentRef?: RegExp;
  _id?: Types.ObjectId;
  orderId?: Types.ObjectId | { $in: Types.ObjectId[] };
  batchId?: Types.ObjectId;
  $or?: PaymentFilter[];
}

type CheckoutOrderRecord = Pick<
  Order,
  | "orderRef"
  | "idempotencyKey"
  | "batchId"
  | "batchTitle"
  | "cropName"
  | "harvestDate"
  | "buyerEmail"
  | "operatorEmail"
  | "quantityKg"
  | "totalAmount"
  | "status"
  | "paymentStatus"
> & { readonly _id: Types.ObjectId };

type CheckoutBatchRecord = Pick<
  Batch,
  "status" | "harvestDate" | "availableKg"
> & { readonly _id: Types.ObjectId };

type PaymentOrderRecord = Pick<
  Order,
  | "orderRef"
  | "batchTitle"
  | "status"
  | "paymentStatus"
  | "totalAmount"
  | "createdAt"
  | "updatedAt"
> & { readonly _id: Types.ObjectId };

interface PaymentRouterDependencies {
  readonly paymentModel?: typeof PaymentModel;
  readonly orderModel?: typeof OrderModel;
  readonly batchModel?: typeof BatchModel;
  readonly verifyToken?: RequestHandler;
  readonly verifyUser?: RequestHandler;
  readonly stripeGateway?: StripeGateway;
  readonly now?: () => Date;
  readonly hasCheckoutIndexes?: () => Promise<boolean>;
}

interface CurrencyAmount {
  readonly _id: string;
  readonly amount: number;
}

interface SummaryAmounts {
  readonly grossSuccessfulPaymentsBdt: number;
  readonly refundedBdt: number;
  readonly refundPendingBdt: number;
  readonly duplicateCaptureRefundPendingBdt: number;
  readonly duplicateCaptureExposureBdt: number;
}

function notFound(): AppError {
  return new AppError(404, "Payment or order not found.", true, { code: "NOT_FOUND" });
}

function conflict(message: string, code = "CONFLICT"): AppError {
  return new AppError(409, message, true, { code });
}

function bdtMinorUnits(orderAmount: number): number {
  const amount = Math.round(orderAmount * 100);
  if (
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    Math.abs(orderAmount - amount / 100) > 1e-8
  ) {
    throw new AppError(409, "The order amount cannot be represented in BDT minor units.", true, {
      code: "INVALID_ORDER_AMOUNT",
    });
  }
  return amount;
}

function stripeObjectId(
  value: string | { readonly id: string } | null,
): string | undefined {
  if (typeof value === "string") return value;
  return value?.id;
}

function parseOrderId(value: unknown): Types.ObjectId {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) {
    throw new AppError(400, "Order identifier is invalid.", true, {
      code: "INVALID_ID",
      details: [{ field: "id", issue: "Must be a MongoDB ObjectId." }],
    });
  }
  return new Types.ObjectId(value);
}

function requireBuyer(req: Parameters<RequestHandler>[0]): string {
  const user = req.user;
  if (user === undefined) throw new AppError(401, "Authentication required.");
  return user.email.toLowerCase();
}

function isDuplicateKeyError(error: unknown): error is Error & {
  readonly code: number;
  readonly keyPattern?: Record<string, unknown>;
} {
  return error instanceof Error && "code" in error && error.code === 11000;
}

function isMongoError(error: unknown): boolean {
  return (
    error instanceof MongooseError ||
    (error instanceof Error && (/^Mongo/.test(error.name) || /^Mongoose/.test(error.name)))
  );
}

function forwardPaymentError(error: unknown, next: Parameters<RequestHandler>[2]): void {
  if (error instanceof AppError) {
    next(error);
    return;
  }
  if (error instanceof MongooseError.ValidationError || error instanceof MongooseError.CastError) {
    next(
      new AppError(400, "One or more payment fields are invalid.", true, {
        code: "VALIDATION_ERROR",
      }),
    );
    return;
  }
  if (isMongoError(error)) {
    next(
      new AppError(503, "Payment data is temporarily unavailable.", true, {
        code: "DEPENDENCY_UNAVAILABLE",
      }),
    );
    return;
  }
  next(error);
}

function hasRequiredCheckoutIndexes(
  indexes: Awaited<ReturnType<typeof PaymentModel.collection.indexes>>,
): boolean {
  const hasUniqueIndex = (
    keys: readonly string[],
    partialField?: string,
    requireNonEmpty?: boolean,
  ): boolean =>
    indexes.some((index) => {
      const actualKeys = Object.keys(index.key);
      if (!index.unique || actualKeys.length !== keys.length) return false;
      if (!keys.every((key, position) => actualKeys[position] === key && index.key[key] === 1)) {
        return false;
      }
      if (partialField === undefined) return true;
      const filter = index.partialFilterExpression as
        | Record<string, { readonly $type?: unknown; readonly $gt?: unknown }>
        | undefined;
      return (
        filter?.[partialField]?.$type === "string" &&
        (requireNonEmpty === true
          ? filter[partialField]?.$gt === ""
          : filter[partialField]?.$gt === undefined)
      );
    });
  return (
    hasUniqueIndex(["orderId"]) &&
    hasUniqueIndex(["paymentRef"], "paymentRef", true) &&
    hasUniqueIndex(["buyerEmail", "orderIdempotencyKeyHash"], "orderIdempotencyKeyHash", true) &&
    hasUniqueIndex(["stripeCheckoutIdempotencyKey"], "stripeCheckoutIdempotencyKey", true) &&
    hasUniqueIndex(["stripeCheckoutSessionId"], "stripeCheckoutSessionId")
  );
}

function paymentFilter(
  query: PaymentListQuery,
  buyerEmail: string,
  orderIdsForSearch: readonly Types.ObjectId[],
): PaymentFilter {
  const filter: PaymentFilter = { buyerEmail };
  if (query.status !== undefined) filter.status = query.status;
  if (query.currency !== undefined) filter.currency = query.currency;
  if (query.from !== undefined || query.toExclusive !== undefined) {
    filter.createdAt = {
      ...(query.from === undefined ? {} : { $gte: query.from }),
      ...(query.toExclusive === undefined ? {} : { $lt: query.toExclusive }),
    };
  }
  if (query.search !== undefined) {
    const expression = new RegExp(escapeSearchTerm(query.search), "i");
    const searchOr: PaymentFilter[] = [{ paymentRef: expression }];
    if (/^[a-f\d]{24}$/i.test(query.search)) {
      const id = new Types.ObjectId(query.search);
      searchOr.push({ _id: id }, { orderId: id }, { batchId: id });
    }
    if (orderIdsForSearch.length > 0) {
      searchOr.push({ orderId: { $in: [...orderIdsForSearch] } });
    }
    filter.$or = searchOr;
  }
  return filter;
}

function orderSort(query: PaymentListQuery): Record<string, 1 | -1> {
  return query.sort === "created-asc" ? { createdAt: 1, _id: 1 } : { createdAt: -1, _id: -1 };
}

async function getCurrencyAmounts(
  paymentModel: typeof PaymentModel,
  filter: PaymentFilter,
): Promise<{ captured: Record<string, number>; refunded: Record<string, number> }> {
  const [result] = await paymentModel
    .aggregate<{
      readonly captured: readonly CurrencyAmount[];
      readonly refunded: readonly CurrencyAmount[];
    }>([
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
    .exec();
  const amountsToRecord = (items: readonly CurrencyAmount[]): Record<string, number> =>
    Object.fromEntries(items.map((item) => [item._id, item.amount]));
  return {
    captured: amountsToRecord(result?.captured ?? []),
    refunded: amountsToRecord(result?.refunded ?? []),
  };
}

async function getBdtSummary(
  paymentModel: typeof PaymentModel,
  orderModel: typeof OrderModel,
  filter: PaymentFilter,
): Promise<SummaryAmounts> {
  const [summary] = await paymentModel
    .aggregate<SummaryAmounts>([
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
          isCaptured: {
            $in: ["$status", ["succeeded", "refund_pending", "refunded"]],
          },
          isCanonical: { $eq: ["$order.settledPaymentId", "$_id"] },
        },
      },
      {
        $group: {
          _id: "$orderId",
          grossSuccessfulPaymentsBdt: {
            $max: {
              $cond: [
                { $and: ["$isCanonical", "$isCaptured"] },
                "$orderAmountBdt",
                0,
              ],
            },
          },
          refundedBdt: {
            $max: {
              $cond: [
                { $and: ["$isCanonical", { $eq: ["$status", "refunded"] }] },
                "$orderAmountBdt",
                0,
              ],
            },
          },
          refundPendingBdt: {
            $max: {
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
        },
      },
      {
        $group: {
          _id: null,
          grossSuccessfulPaymentsBdt: { $sum: "$grossSuccessfulPaymentsBdt" },
          refundedBdt: { $sum: "$refundedBdt" },
          refundPendingBdt: { $sum: "$refundPendingBdt" },
          duplicateCaptureRefundPendingBdt: {
            $sum: "$duplicateCaptureRefundPendingBdt",
          },
          duplicateCaptureExposureBdt: { $sum: "$duplicateCaptureExposureBdt" },
        },
      },
      { $project: { _id: 0 } },
    ])
    .exec();
  return {
    grossSuccessfulPaymentsBdt: summary?.grossSuccessfulPaymentsBdt ?? 0,
    refundedBdt: summary?.refundedBdt ?? 0,
    refundPendingBdt: summary?.refundPendingBdt ?? 0,
    duplicateCaptureRefundPendingBdt: summary?.duplicateCaptureRefundPendingBdt ?? 0,
    duplicateCaptureExposureBdt: summary?.duplicateCaptureExposureBdt ?? 0,
  };
}

function checkoutResponse(payment: PaymentRecord, order: CheckoutOrderRecord, reused: boolean) {
  if (
    payment.paymentRef === undefined ||
    payment.stripeCheckoutUrl === undefined ||
    !isStripeCheckoutUrl(payment.stripeCheckoutUrl) ||
    payment.stripeCheckoutExpiresAt === undefined
  ) {
    throw new AppError(
      503,
      "The Checkout session is being reconciled and is not yet available.",
      true,
      { code: "CHECKOUT_RECONCILIATION_REQUIRED" },
    );
  }
  return {
    success: true,
    data: {
      payment: {
        _id: payment._id.toString(),
        paymentRef: payment.paymentRef,
        orderId: payment.orderId.toString(),
        orderRef: order.orderRef ?? null,
        status: payment.status,
        orderAmountBdt: payment.orderAmountBdt,
        amount: payment.amount,
        currency: payment.currency,
        checkoutUrl: payment.stripeCheckoutUrl,
        expiresAt: payment.stripeCheckoutExpiresAt.toISOString(),
      },
      reused,
    },
  };
}

export function createCheckoutRouter(
  dependencies: PaymentRouterDependencies = {},
): Router {
  const router = Router();
  const paymentModel = dependencies.paymentModel ?? PaymentModel;
  const orderModel = dependencies.orderModel ?? OrderModel;
  const batchModel = dependencies.batchModel ?? BatchModel;
  const tokenMiddleware = dependencies.verifyToken ?? verifyToken;
  const userMiddleware = dependencies.verifyUser ?? verifyUser;
  const gateway = dependencies.stripeGateway ?? defaultStripeGateway;
  const now = dependencies.now ?? (() => new Date());
  let indexCheck: Promise<boolean> | undefined;
  const hasCheckoutIndexes =
    dependencies.hasCheckoutIndexes ??
    (() => {
      if (indexCheck === undefined) {
        indexCheck = paymentModel.collection
          .indexes()
          .then(hasRequiredCheckoutIndexes)
          .catch((error: unknown) => {
            indexCheck = undefined;
            throw error;
          });
      }
      return indexCheck;
    });

  async function requireCheckoutIndexes(): Promise<void> {
    if (!(await hasCheckoutIndexes())) {
      indexCheck = undefined;
      throw new AppError(
        503,
        "Checkout is unavailable until payment indexes are initialized.",
        true,
        { code: "PAYMENT_INDEX_NOT_READY" },
      );
    }
  }

  router.post("/:id/checkout-session", tokenMiddleware, userMiddleware, async (req, res, next) => {
    try {
      const buyerEmail = requireBuyer(req);
      const orderId = parseOrderId(req.params.id);
      await requireCheckoutIndexes();

      const order = await orderModel
        .findOne({ _id: orderId, buyerEmail })
        .select(
          "_id orderRef idempotencyKey batchId batchTitle cropName harvestDate buyerEmail operatorEmail quantityKg totalAmount status paymentStatus",
        )
        .lean<CheckoutOrderRecord | null>()
        .exec();
      if (order === null) throw notFound();

      const amount = bdtMinorUnits(order.totalAmount);
      if (
        order.idempotencyKey === undefined ||
        !/^[a-f\d]{64}$/.test(order.idempotencyKey)
      ) {
        throw new AppError(
          503,
          "The order is missing required payment idempotency data.",
          true,
          { code: "ORDER_PAYMENT_DATA_NOT_READY" },
        );
      }

      const existing = await paymentModel
        .findOne({ orderId, buyerEmail })
        .select(
          "_id paymentRef orderId batchId orderIdempotencyKeyHash stripeCheckoutIdempotencyKey checkoutCreationState checkoutCreationStartedAt checkoutIdempotencyExpiresAt stripeCheckoutSessionId stripeCheckoutUrl stripeCheckoutExpiresAt stripePaymentIntentId stripeCustomerId orderAmountBdt amount currency status stripePaymentStatus paymentMethodType buyerEmail cropName createdAt updatedAt",
        )
        .lean<PaymentRecord | null>()
        .exec();

      if (
        existing !== null &&
        (order.status !== "pending" || order.paymentStatus !== "unpaid")
      ) {
        throw conflict("This order is not eligible for payment.", "ORDER_NOT_PAYABLE");
      }
      if (
        existing !== null &&
        (existing.orderIdempotencyKeyHash !== order.idempotencyKey ||
          !existing.batchId.equals(order.batchId) ||
          existing.orderAmountBdt !== order.totalAmount ||
          existing.amount !== amount ||
          existing.currency !== "bdt")
      ) {
        throw new AppError(
          503,
          "The persisted payment attempt does not match the trusted order snapshot.",
          true,
          { code: "PAYMENT_ORDER_MISMATCH" },
        );
      }

      let operatorEmail: string | undefined;
      let eligibilityChecked = false;
      if (existing !== null) {
        if (existing.status === "succeeded" || existing.status === "refund_pending" || existing.status === "refunded") {
          throw conflict("This order already has a captured payment.", "ORDER_ALREADY_SETTLED");
        }
        if (
          existing.status === "cancelled" ||
          existing.checkoutCreationState === "expired" ||
          existing.checkoutCreationState === "failed"
        ) {
          throw conflict(
            "The existing Checkout attempt cannot be restarted; create no new attempt.",
            "CHECKOUT_ATTEMPT_CLOSED",
          );
        }
        if (
          existing.stripeCheckoutSessionId !== undefined &&
          existing.stripeCheckoutUrl !== undefined &&
          existing.stripeCheckoutExpiresAt !== undefined
        ) {
          if (existing.stripeCheckoutExpiresAt.getTime() <= now().getTime()) {
            await Promise.all([
              paymentModel.updateOne(
                {
                  _id: existing._id,
                  status: { $nin: ["succeeded", "refund_pending", "refunded"] },
                },
                { $set: { status: "cancelled", checkoutCreationState: "expired" } },
              ),
              orderModel.updateOne(
                { _id: order._id, status: "pending", paymentStatus: "unpaid" },
                { $set: { status: "cancelled" } },
              ),
            ]);
            throw conflict(
              "The Checkout session expired. A new payment attempt is not available yet.",
              "CHECKOUT_SESSION_EXPIRED",
            );
          }
          res.status(200).json(checkoutResponse(existing, order, true));
          return;
        }
        if (
          existing.stripeCheckoutIdempotencyKey === undefined ||
          existing.checkoutCreationState === undefined
        ) {
          throw new AppError(
            503,
            "The existing payment attempt requires reconciliation before Checkout can continue.",
            true,
            { code: "CHECKOUT_RECONCILIATION_REQUIRED" },
          );
        }
        if (
          existing.checkoutIdempotencyExpiresAt !== undefined &&
          existing.checkoutIdempotencyExpiresAt.getTime() <= now().getTime()
        ) {
          throw new AppError(
            503,
            "The Stripe idempotency window elapsed; manual reconciliation is required.",
            true,
            { code: "CHECKOUT_RECONCILIATION_REQUIRED" },
          );
        }
      } else {
        if (order.status !== "pending" || order.paymentStatus !== "unpaid") {
          throw conflict("This order is not eligible for payment.", "ORDER_NOT_PAYABLE");
        }
        if (order.orderRef === undefined) {
          throw new AppError(
            503,
            "The order is missing its payment reference.",
            true,
            { code: "PAYMENT_REFERENCES_NOT_READY" },
          );
        }
        if (!Number.isFinite(order.totalAmount) || order.totalAmount <= 0) {
          throw new AppError(409, "The order amount cannot be charged.", true, {
            code: "INVALID_ORDER_AMOUNT",
          });
        }

        const batch = await batchModel
          .findById(order.batchId)
          .select("_id status harvestDate availableKg")
          .lean<CheckoutBatchRecord | null>()
          .exec();
        if (
          batch === null ||
          batch.status !== "open" ||
          batch.harvestDate.getTime() <= now().getTime()
        ) {
          throw conflict("This batch is no longer available for payment.", "BATCH_UNAVAILABLE");
        }
        if (batch.availableKg < order.quantityKg) {
          throw conflict(
            "Requested quantity exceeds current available stock.",
            "INSUFFICIENT_STOCK",
          );
        }
        operatorEmail = order.operatorEmail;
        await gateway.assertTestBdtEligibility();
        eligibilityChecked = true;
      }

      let payment = existing;
      if (payment === null) {
        if (operatorEmail === undefined) {
          throw new AppError(503, "Batch payment data is temporarily unavailable.", true, {
            code: "DEPENDENCY_UNAVAILABLE",
          });
        }

        for (let attempt = 0; attempt < 3; attempt += 1) {
          const paymentId = new Types.ObjectId();
          const paymentDoc = new paymentModel({
            _id: paymentId,
            orderId: order._id,
            batchId: order.batchId,
            orderIdempotencyKeyHash: order.idempotencyKey,
            stripeCheckoutIdempotencyKey: `kh_checkout_${paymentId.toHexString()}`,
            checkoutCreationState: "prepared",
            orderAmountBdt: order.totalAmount,
            amount,
            currency: "bdt",
            status: "pending",
            buyerEmail,
            operatorEmail,
            cropName: order.cropName,
          });
          try {
            payment = await paymentDoc.save();
            break;
          } catch (error) {
            if (!isDuplicateKeyError(error)) throw error;
            const concurrent = await paymentModel
              .findOne({ orderId, buyerEmail })
              .select(
                "_id paymentRef orderId batchId orderIdempotencyKeyHash stripeCheckoutIdempotencyKey checkoutCreationState checkoutCreationStartedAt checkoutIdempotencyExpiresAt stripeCheckoutSessionId stripeCheckoutUrl stripeCheckoutExpiresAt stripePaymentIntentId stripeCustomerId orderAmountBdt amount currency status stripePaymentStatus paymentMethodType buyerEmail cropName createdAt updatedAt",
              )
              .lean<PaymentRecord | null>()
              .exec();
            if (concurrent !== null) {
              payment = concurrent;
              break;
            }
            if (error.keyPattern !== undefined && "paymentRef" in error.keyPattern && attempt < 2) {
              continue;
            }
            throw conflict("A payment attempt already exists for this order.");
          }
        }
        if (payment === null) {
          throw new AppError(503, "A payment attempt could not be initialized.", true, {
            code: "PAYMENT_ATTEMPT_UNAVAILABLE",
          });
        }
      }

      const paymentRecord = payment as PaymentRecord;
      if (
        paymentRecord.stripeCheckoutUrl !== undefined &&
        paymentRecord.stripeCheckoutExpiresAt !== undefined &&
        paymentRecord.stripeCheckoutExpiresAt.getTime() > now().getTime()
      ) {
        res.status(200).json(checkoutResponse(paymentRecord, order, true));
        return;
      }
      if (paymentRecord.stripeCheckoutIdempotencyKey === undefined) {
        throw new AppError(
          503,
          "The payment attempt cannot be retried without its persisted Stripe idempotency key.",
          true,
          { code: "CHECKOUT_RECONCILIATION_REQUIRED" },
        );
      }

      if (paymentRecord.paymentRef === undefined || order.orderRef === undefined) {
        throw new AppError(
          503,
          "Payment references are not initialized.",
          true,
          { code: "PAYMENT_REFERENCES_NOT_READY" },
        );
      }
      if (!eligibilityChecked) await gateway.assertTestBdtEligibility();
      const startedAt = now();
      const idempotencyExpiresAt =
        paymentRecord.checkoutIdempotencyExpiresAt ??
        new Date(startedAt.getTime() + STRIPE_IDEMPOTENCY_RETRY_WINDOW_MS);
      if (paymentRecord.checkoutIdempotencyExpiresAt === undefined) {
        await paymentModel.updateOne(
          { _id: paymentRecord._id, checkoutIdempotencyExpiresAt: { $exists: false } },
          { $set: { checkoutIdempotencyExpiresAt: idempotencyExpiresAt } },
        );
      }
      await paymentModel.updateOne(
        { _id: paymentRecord._id, stripeCheckoutSessionId: { $exists: false } },
        { $set: { checkoutCreationState: "creating", checkoutCreationStartedAt: startedAt } },
      );

      let session;
      try {
        session = await gateway.createCheckoutSession(
          {
            paymentId: paymentRecord._id.toHexString(),
            paymentRef: paymentRecord.paymentRef ?? "",
            orderId: order._id.toHexString(),
            orderRef: order.orderRef,
            buyerEmail,
            batchTitle: order.batchTitle,
            quantityKg: order.quantityKg,
            amount: paymentRecord.amount,
          },
          paymentRecord.stripeCheckoutIdempotencyKey,
        );
      } catch (error) {
        const statusCode =
          typeof error === "object" && error !== null && "statusCode" in error
            ? error.statusCode
            : undefined;
        const definitive =
          typeof statusCode === "number" &&
          statusCode >= 400 &&
          statusCode < 500 &&
          statusCode !== 409 &&
          statusCode !== 429;
        await paymentModel.updateOne(
          { _id: paymentRecord._id, stripeCheckoutSessionId: { $exists: false } },
          { $set: { checkoutCreationState: definitive ? "failed" : "unknown" } },
        );
        console.error("[payments] Checkout creation failed.", {
          errorType: error instanceof Error ? error.name : "UnknownError",
          outcome: definitive ? "definitive" : "unknown",
        });
        throw new AppError(
          503,
          definitive
            ? "Stripe could not create the Checkout session."
            : "Checkout creation is uncertain; retry this order to reconcile the same attempt.",
          true,
          {
            code: definitive ? "CHECKOUT_CREATION_FAILED" : "CHECKOUT_CREATION_UNKNOWN",
          },
        );
      }

      const expiry =
        typeof session.expires_at === "number" ? new Date(session.expires_at * 1000) : undefined;
      const checkoutUrlIsValid = session.url !== null && isStripeCheckoutUrl(session.url);
      if (
        session.id.length === 0 ||
        !checkoutUrlIsValid ||
        expiry === undefined ||
        !Number.isFinite(expiry.getTime())
      ) {
        await paymentModel.updateOne(
          { _id: paymentRecord._id },
          {
            $set: {
              ...(session.id.length === 0 ? {} : { stripeCheckoutSessionId: session.id }),
              checkoutCreationState: "unknown",
            },
          },
        );
        throw new AppError(
          503,
          "Stripe returned an incomplete Checkout session; reconciliation is required.",
          true,
          { code: "CHECKOUT_CREATION_UNKNOWN" },
        );
      }
      if (expiry.getTime() <= now().getTime()) {
        await paymentModel.updateOne(
          { _id: paymentRecord._id },
          {
            $set: {
              stripeCheckoutSessionId: session.id,
              stripeCheckoutUrl: session.url,
              stripeCheckoutExpiresAt: expiry,
              checkoutCreationState: "expired",
              status: "cancelled",
            },
          },
        );
        await orderModel.updateOne(
          { _id: order._id, status: "pending", paymentStatus: "unpaid" },
          { $set: { status: "cancelled" } },
        );
        throw conflict(
          "The Checkout session expired. A new payment attempt is not available yet.",
          "CHECKOUT_SESSION_EXPIRED",
        );
      }

      const paymentIntentId = stripeObjectId(session.payment_intent);
      const customerId = stripeObjectId(session.customer);
      const update = await paymentModel.updateOne(
        { _id: paymentRecord._id },
        {
          $set: {
            stripeCheckoutSessionId: session.id,
            stripeCheckoutUrl: session.url,
            stripeCheckoutExpiresAt: expiry,
            checkoutCreationState: "created",
            ...(paymentIntentId === undefined ? {} : { stripePaymentIntentId: paymentIntentId }),
            ...(customerId === undefined ? {} : { stripeCustomerId: customerId }),
          },
        },
      );
      if (update.matchedCount !== 1) {
        throw new AppError(
          503,
          "Checkout was created but could not be persisted; retry this order to reconcile the same session.",
          true,
          { code: "CHECKOUT_CREATION_UNKNOWN" },
        );
      }

      const created = await paymentModel
        .findById(paymentRecord._id)
        .select(
          "_id paymentRef orderId batchId orderAmountBdt amount currency status stripeCheckoutUrl stripeCheckoutExpiresAt",
        )
        .lean<PaymentRecord | null>()
        .exec();
      if (created === null) {
        throw new AppError(
          503,
          "Checkout was created but could not be read back; retry this order to reconcile the same session.",
          true,
          { code: "CHECKOUT_CREATION_UNKNOWN" },
        );
      }
      res.status(201).json(checkoutResponse(created, order, false));
    } catch (error) {
      forwardPaymentError(error, next);
    }
  });

  return router;
}

function displayState(
  order: PaymentOrderRecord,
  payment: PaymentRecord,
): "processing" | "confirmed" | "failed" | "cancelled" | "refund_pending" | "refunded" {
  if (payment.status === "refunded") return "refunded";
  if (order.paymentStatus === "refund_pending" || payment.status === "refund_pending") {
    return "refund_pending";
  }
  if (order.paymentStatus === "paid") return "confirmed";
  if (payment.status === "failed" || order.status === "failed") return "failed";
  if (payment.status === "cancelled" || order.status === "cancelled") return "cancelled";
  return "processing";
}

export function createPaymentRouter(
  dependencies: PaymentRouterDependencies = {},
): Router {
  const router = Router();
  const paymentModel = dependencies.paymentModel ?? PaymentModel;
  const orderModel = dependencies.orderModel ?? OrderModel;
  const batchModel = dependencies.batchModel ?? BatchModel;
  const tokenMiddleware = dependencies.verifyToken ?? verifyToken;
  const userMiddleware = dependencies.verifyUser ?? verifyUser;
  const gateway = dependencies.stripeGateway ?? defaultStripeGateway;
  const now = dependencies.now ?? (() => new Date());

  async function reconcilePendingSession(sessionId: string): Promise<void> {
    if (typeof gateway.retrieveCheckoutSession !== "function") return;
    try {
      const checkoutSession = await gateway.retrieveCheckoutSession(sessionId);
      if (checkoutSession === null) return;
      await reconcileStripeCheckoutSession(checkoutSession, {
        paymentModel,
        orderModel,
        batchModel,
        now,
      });
    } catch (error) {
      console.warn("[payments] Stripe Checkout session reconciliation skipped.", {
        sessionId,
        errorType: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }

  router.get("/my", tokenMiddleware, userMiddleware, async (req, res, next) => {
    try {
      const buyerEmail = requireBuyer(req);
      const query = parsePaymentListQuery(req.query as Readonly<Record<string, unknown>>);
      let orderIdsForSearch: Types.ObjectId[] = [];
      if (query.search !== undefined) {
        const expression = new RegExp(escapeSearchTerm(query.search), "i");
        orderIdsForSearch = (
          await orderModel
            .find({ buyerEmail, orderRef: expression })
            .select("_id")
            .lean<Array<{ readonly _id: Types.ObjectId }>>()
            .exec()
        ).map((order) => order._id);
      }
      const filter = paymentFilter(query, buyerEmail, orderIdsForSearch);
      const loadMyPayments = () =>
        Promise.all([
          paymentModel
            .find(filter)
            .select(
              "_id paymentRef orderId batchId cropName orderAmountBdt amount currency status stripeCheckoutSessionId stripePaymentStatus paymentMethodType createdAt updatedAt",
            )
            .sort(orderSort(query))
            .skip(query.skip)
            .limit(query.limit)
            .lean<PaymentRecord[]>()
            .exec(),
          paymentModel.countDocuments(filter).exec(),
          getBdtSummary(paymentModel, orderModel, filter),
          getCurrencyAmounts(paymentModel, filter),
        ]);
      let [payments, total, bdtSummary, currencyAmounts] = await loadMyPayments();
      if (typeof gateway.retrieveCheckoutSession === "function") {
        const pendingSessionIds = [
          ...new Set(
            payments
              .filter(
                (payment) =>
                  payment.status === "pending" &&
                  typeof payment.stripeCheckoutSessionId === "string" &&
                  payment.stripeCheckoutSessionId.length > 0,
              )
              .map((payment) => payment.stripeCheckoutSessionId!),
          ),
        ];
        if (pendingSessionIds.length > 0) {
          await Promise.all(pendingSessionIds.map((sessionId) => reconcilePendingSession(sessionId)));
          [payments, total, bdtSummary, currencyAmounts] = await loadMyPayments();
        }
      }
      const orderIds = [...new Set(payments.map((payment) => payment.orderId.toHexString()))].map(
        (id) => new Types.ObjectId(id),
      );
      const orders = await orderModel
        .find({ _id: { $in: orderIds }, buyerEmail })
        .select("_id orderRef batchTitle status paymentStatus totalAmount createdAt updatedAt")
        .lean<PaymentOrderRecord[]>()
        .exec();
      const ordersById = new Map(orders.map((order) => [order._id.toHexString(), order]));
      const netCapturedAmountsByCurrency = Object.fromEntries(
        [...new Set([...Object.keys(currencyAmounts.captured), ...Object.keys(currencyAmounts.refunded)])].map(
          (currency) => [
            currency,
            (currencyAmounts.captured[currency] ?? 0) - (currencyAmounts.refunded[currency] ?? 0),
          ],
        ),
      );
      res.status(200).json({
        success: true,
        data: {
          items: payments.map((payment) => {
            const order = ordersById.get(payment.orderId.toHexString());
            return {
              _id: payment._id.toHexString(),
              paymentRef: payment.paymentRef ?? null,
              orderId: payment.orderId.toHexString(),
              orderRef: order?.orderRef ?? null,
              batchId: payment.batchId.toHexString(),
              cropName: payment.cropName,
              orderAmountBdt: payment.orderAmountBdt,
              amount: payment.amount,
              currency: payment.currency,
              status: payment.status,
              stripePaymentStatus: payment.stripePaymentStatus ?? null,
              paymentMethodType: payment.paymentMethodType ?? null,
              createdAt: payment.createdAt,
              updatedAt: payment.updatedAt,
            };
          }),
          summary: {
            ...bdtSummary,
            netCollectedBdt: bdtSummary.grossSuccessfulPaymentsBdt - bdtSummary.refundedBdt,
            totalRefundPendingBdt:
              bdtSummary.refundPendingBdt + bdtSummary.duplicateCaptureRefundPendingBdt,
            capturedAmountsByCurrency: currencyAmounts.captured,
            refundedAmountsByCurrency: currencyAmounts.refunded,
            netCapturedAmountsByCurrency,
          },
          pagination: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
          },
        },
      });
    } catch (error) {
      forwardPaymentError(error, next);
    }
  });

  router.get("/status", tokenMiddleware, userMiddleware, async (req, res, next) => {
    try {
      const buyerEmail = requireBuyer(req);
      const sessionId = parseCheckoutSessionId(req.query.session_id);
      let payment = await paymentModel
        .findOne({ stripeCheckoutSessionId: sessionId, buyerEmail })
        .select(
          "_id paymentRef orderId orderAmountBdt amount currency status stripePaymentStatus paymentMethodType buyerEmail",
        )
        .lean<PaymentRecord | null>()
        .exec();
      if (payment === null) throw notFound();
      let order = await orderModel
        .findOne({ _id: payment.orderId, buyerEmail })
        .select("_id orderRef status paymentStatus totalAmount createdAt updatedAt")
        .lean<PaymentOrderRecord | null>()
        .exec();
      if (order === null) throw notFound();
      if (
        payment.status === "pending" &&
        order.paymentStatus === "unpaid" &&
        typeof gateway.retrieveCheckoutSession === "function"
      ) {
        await reconcilePendingSession(sessionId);
        const [refreshedPayment, refreshedOrder] = await Promise.all([
          paymentModel
            .findOne({ _id: payment._id, buyerEmail })
            .select(
              "_id paymentRef orderId orderAmountBdt amount currency status stripePaymentStatus paymentMethodType buyerEmail",
            )
            .lean<PaymentRecord | null>()
            .exec(),
          orderModel
            .findOne({ _id: order._id, buyerEmail })
            .select("_id orderRef status paymentStatus totalAmount createdAt updatedAt")
            .lean<PaymentOrderRecord | null>()
            .exec(),
        ]);
        if (refreshedPayment !== null && refreshedOrder !== null) {
          payment = refreshedPayment;
          order = refreshedOrder;
        }
      }
      res.status(200).json({
        success: true,
        data: {
          order: {
            _id: order._id.toHexString(),
            orderRef: order.orderRef ?? null,
            status: order.status,
            paymentStatus: order.paymentStatus,
            totalAmountBdt: order.totalAmount,
          },
          payment: {
            paymentRef: payment.paymentRef ?? null,
            status: payment.status,
            currency: payment.currency,
            amount: payment.amount,
            orderAmountBdt: payment.orderAmountBdt,
            paymentMethodType: payment.paymentMethodType ?? null,
          },
          displayState: displayState(order, payment),
          checkedAt: now().toISOString(),
        },
      });
    } catch (error) {
      forwardPaymentError(error, next);
    }
  });

  return router;
}
