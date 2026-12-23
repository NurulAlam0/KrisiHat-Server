import { Router, type Request, type RequestHandler } from "express";
import { Error as MongooseError, Types, type ClientSession } from "mongoose";
import { env } from "../../config/env";
import { requireVerifiedOperator } from "../../middlewares/requireVerifiedOperator";
import { verifyOperator } from "../../middlewares/role";
import { verifyToken } from "../../middlewares/verifyToken";
import { AppError } from "../../utils/AppError";
import { forwardCatalogError } from "../../utils/catalog-errors";
import { escapeSearchTerm } from "../../utils/catalog-query";
import { assertResourceOwner } from "../../utils/authorization";
import {
  BATCH_STATUSES,
  ORDER_PAYMENT_STATUSES,
  ORDER_STATUSES,
  type BatchStatus,
  type CropCategory,
  type OrderPaymentStatus,
  type OrderStatus,
} from "../../types/enums";
import { CropModel, type Crop } from "../crops/crop.model";
import { UserModel, type User } from "../users/user.model";
import { OrderModel, type Order } from "../orders/order.model";
import { PaymentModel, type Payment } from "../payments/payment.model";
import { BatchModel, type Batch } from "./batch.model";
import {
  parseBatchCreateInput,
  parseBatchPatchInput,
  parseBatchStatus,
  type BatchWriteInput,
} from "./batch-management-input";

type BatchRecord = Batch & { readonly _id: Types.ObjectId; readonly __v?: number };
type OrderRecord = Order & { readonly _id: Types.ObjectId; readonly orderRef?: string };

interface CropRecord extends Pick<Crop, "name" | "category" | "isActive"> {
  readonly _id: Types.ObjectId;
}

interface UserRecord extends Pick<User, "name" | "email" | "role" | "isVerified"> {
  readonly _id: Types.ObjectId;
  readonly farmName?: string;
}

type OrderAttemptRecord = Pick<Payment, "orderId" | "status" | "paymentMethodType" | "createdAt"> & {
  readonly _id: Types.ObjectId;
};

interface OrderListSummary {
  readonly totalOrders: number;
  readonly activeOrders: number;
  readonly excludedOrders: number;
  readonly unpaidPendingKg: number;
  readonly grossSuccessfulPaymentsBdt: number;
  readonly refundedBdt: number;
  readonly netCollectedBdt: number;
  readonly refundPendingBdt: number;
  readonly duplicateCaptureRefundPendingBdt: number;
  readonly totalRefundPendingBdt: number;
  readonly duplicateCaptureExposureBdt: number;
}

interface AggregateSummary extends Omit<OrderListSummary, "netCollectedBdt" | "totalRefundPendingBdt"> {
  readonly _id: null;
  readonly unreconciledCount: number;
}

export interface BatchManagementRouterDependencies {
  readonly batchModel?: typeof BatchModel;
  readonly cropModel?: typeof CropModel;
  readonly userModel?: typeof UserModel;
  readonly orderModel?: typeof OrderModel;
  readonly paymentModel?: typeof PaymentModel;
  readonly verifyToken?: RequestHandler;
  readonly verifyOperator?: RequestHandler;
  readonly requireVerifiedOperator?: RequestHandler;
  readonly imageAllowedOrigins?: readonly string[];
  readonly startSession?: () => Promise<ClientSession>;
}

interface Pagination {
  readonly page: number;
  readonly limit: number;
  readonly skip: number;
}

interface OperatorBatchQuery extends Pagination {
  readonly search?: string;
  readonly cropId?: Types.ObjectId;
  readonly status?: BatchStatus;
  readonly sort: "created-desc" | "harvest-asc" | "price-asc" | "price-desc";
}

interface OperatorOrderQuery extends Pagination {
  readonly search?: string;
  readonly status?: OrderStatus;
  readonly paymentStatus?: OrderPaymentStatus;
  readonly from?: Date;
  readonly to?: Date;
  readonly sort: "created-desc" | "created-asc" | "quantity-desc";
}

function validationError(field: string, issue: string): AppError {
  return new AppError(400, "One or more request parameters are invalid.", true, {
    code: "VALIDATION_ERROR",
    details: [{ field, issue }],
  });
}

function invalidId(): AppError {
  return new AppError(400, "Batch identifier is invalid.", true, {
    code: "INVALID_ID",
    details: [{ field: "id", issue: "Must be a MongoDB ObjectId." }],
  });
}

function objectId(value: unknown): Types.ObjectId {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) throw invalidId();
  return new Types.ObjectId(value);
}

function notFound(message = "Batch not found."): AppError {
  return new AppError(404, message, true, { code: "NOT_FOUND" });
}

function conflict(message: string, code = "CONFLICT"): AppError {
  return new AppError(409, message, true, { code });
}

function readQueryString(query: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = query[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw validationError(key, "Must be provided once as a string.");
  return value;
}

function assertQueryKeys(query: Readonly<Record<string, unknown>>, allowed: readonly string[]): void {
  const extra = Object.keys(query).find((key) => !allowed.includes(key));
  if (extra !== undefined) throw validationError(extra, "Unknown query parameter.");
}

function parsePagination(query: Readonly<Record<string, unknown>>): Pagination {
  const parse = (key: "page" | "limit", fallback: number, max: number): number => {
    const raw = readQueryString(query, key);
    if (raw === undefined) return fallback;
    if (!/^[1-9]\d*$/.test(raw)) throw validationError(key, "Must be a positive whole number.");
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value > max) {
      throw validationError(key, `Must be between 1 and ${max}.`);
    }
    return value;
  };
  const page = parse("page", 1, Number.MAX_SAFE_INTEGER);
  const limit = parse("limit", 9, 100);
  const skip = (page - 1) * limit;
  if (!Number.isSafeInteger(skip)) throw validationError("page", "Results offset is too large.");
  return { page, limit, skip };
}

function parseSearch(query: Readonly<Record<string, unknown>>): string | undefined {
  const raw = readQueryString(query, "search");
  if (raw === undefined) return undefined;
  const search = raw.trim();
  if (search.length < 1 || search.length > 100) {
    throw validationError("search", "Must contain 1 to 100 characters.");
  }
  return search;
}

function parseOperatorBatchQuery(query: Readonly<Record<string, unknown>>): OperatorBatchQuery {
  assertQueryKeys(query, ["search", "cropId", "status", "sort", "page", "limit"]);
  const pagination = parsePagination(query);
  const search = parseSearch(query);
  const cropRaw = readQueryString(query, "cropId");
  let cropId: Types.ObjectId | undefined;
  if (cropRaw !== undefined) {
    if (!/^[a-f\d]{24}$/i.test(cropRaw)) throw validationError("cropId", "Must be a MongoDB ObjectId.");
    cropId = new Types.ObjectId(cropRaw);
  }
  const rawStatus = readQueryString(query, "status");
  if (rawStatus !== undefined && !(BATCH_STATUSES as readonly string[]).includes(rawStatus)) {
    throw validationError("status", "Must be a supported batch status.");
  }
  const sort = readQueryString(query, "sort") ?? "created-desc";
  if (!["created-desc", "harvest-asc", "price-asc", "price-desc"].includes(sort)) {
    throw validationError("sort", "Must be created-desc, harvest-asc, price-asc, or price-desc.");
  }
  return {
    ...pagination,
    ...(search === undefined ? {} : { search }),
    ...(cropId === undefined ? {} : { cropId }),
    ...(rawStatus === undefined ? {} : { status: rawStatus as BatchStatus }),
    sort: sort as OperatorBatchQuery["sort"],
  };
}

function parseDateQuery(raw: string | undefined, field: string): Date | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(raw)) {
    throw validationError(field, "Must be an ISO 8601 UTC timestamp.");
  }
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) throw validationError(field, "Must be a valid date.");
  return date;
}

function parseOperatorOrderQuery(query: Readonly<Record<string, unknown>>): OperatorOrderQuery {
  assertQueryKeys(query, ["search", "status", "paymentStatus", "from", "to", "sort", "page", "limit"]);
  const pagination = parsePagination(query);
  const search = parseSearch(query);
  const status = readQueryString(query, "status");
  if (status !== undefined && !(ORDER_STATUSES as readonly string[]).includes(status)) {
    throw validationError("status", "Must be a supported order status.");
  }
  const paymentStatus = readQueryString(query, "paymentStatus");
  if (
    paymentStatus !== undefined &&
    !(ORDER_PAYMENT_STATUSES as readonly string[]).includes(paymentStatus)
  ) {
    throw validationError("paymentStatus", "Must be a supported payment status.");
  }
  const from = parseDateQuery(readQueryString(query, "from"), "from");
  const to = parseDateQuery(readQueryString(query, "to"), "to");
  if (from !== undefined && to !== undefined && from > to) {
    throw validationError("from", "Must not be later than to.");
  }
  const sort = readQueryString(query, "sort") ?? "created-desc";
  if (!["created-desc", "created-asc", "quantity-desc"].includes(sort)) {
    throw validationError("sort", "Must be created-desc, created-asc, or quantity-desc.");
  }
  return {
    ...pagination,
    ...(search === undefined ? {} : { search }),
    ...(status === undefined ? {} : { status: status as OrderStatus }),
    ...(paymentStatus === undefined
      ? {}
      : { paymentStatus: paymentStatus as OrderPaymentStatus }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    sort: sort as OperatorOrderQuery["sort"],
  };
}

function serializeBatch(batch: BatchRecord): Record<string, unknown> {
  if (batch.batchRef === undefined || batch.batchRef === "") {
    throw new AppError(503, "Batch references are not initialized.", true, {
      code: "CATALOG_NOT_READY",
    });
  }
  return {
    _id: batch._id.toString(),
    batchRef: batch.batchRef,
    cropId: batch.cropId.toString(),
    operatorName: batch.operatorName,
    farmName: batch.farmName,
    cropName: batch.cropName,
    category: batch.category,
    title: batch.title,
    description: batch.description,
    image: batch.image,
    district: batch.district,
    harvestDate: batch.harvestDate,
    totalKg: batch.totalKg,
    availableKg: batch.availableKg,
    soldKg: batch.totalKg - batch.availableKg,
    pricePerKg: batch.pricePerKg,
    minOrderKg: batch.minOrderKg,
    deliveryCharge: batch.deliveryCharge,
    status: batch.status,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
  };
}

function batchSort(sort: OperatorBatchQuery["sort"]): Record<string, 1 | -1> {
  switch (sort) {
    case "harvest-asc":
      return { harvestDate: 1, _id: 1 };
    case "price-asc":
      return { pricePerKg: 1, _id: 1 };
    case "price-desc":
      return { pricePerKg: -1, _id: -1 };
    case "created-desc":
      return { createdAt: -1, _id: -1 };
  }
}

function orderSort(sort: OperatorOrderQuery["sort"]): Record<string, 1 | -1> {
  switch (sort) {
    case "created-asc":
      return { createdAt: 1, _id: 1 };
    case "quantity-desc":
      return { quantityKg: -1, _id: -1 };
    case "created-desc":
      return { createdAt: -1, _id: -1 };
  }
}

function nextUpdatedAt(current: Date): Date {
  return new Date(Math.max(Date.now(), current.getTime() + 1));
}

function parseIfMatch(request: Request): Date {
  const raw = request.get("If-Match");
  if (raw === undefined) {
    throw new AppError(428, "If-Match is required for batch edits.", true, {
      code: "PRECONDITION_REQUIRED",
    });
  }
  if (raw.length < 3 || raw[0] !== '"' || raw[raw.length - 1] !== '"') {
    throw validationError("If-Match", 'Must be a quoted updatedAt ISO timestamp, e.g. "2026-01-01T00:00:00.000Z".');
  }
  const value = raw.slice(1, -1);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) {
    throw validationError("If-Match", "Must contain a valid updatedAt ISO timestamp.");
  }
  return date;
}

function forwardManagementError(error: unknown, next: Parameters<RequestHandler>[2]): void {
  if (error instanceof AppError) {
    next(error);
    return;
  }
  if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
    next(conflict("A conflicting batch record already exists."));
    return;
  }
  if (error instanceof MongooseError.ValidationError) {
    next(
      new AppError(400, "One or more batch fields are invalid.", true, {
        code: "VALIDATION_ERROR",
        details: Object.keys(error.errors).map((field) => ({
          field,
          issue: "Value failed schema validation.",
        })),
      }),
    );
    return;
  }
  forwardCatalogError(error, (forwarded) => {
    next(
      forwarded === error
        ? new AppError(500, "Batch operation failed.", false)
        : forwarded,
    );
  });
}

async function endSession(session: ClientSession | undefined): Promise<void> {
  if (session !== undefined) await session.endSession();
}

async function withTransaction<T>(
  startSession: () => Promise<ClientSession>,
  callback: (session: ClientSession) => Promise<T>,
): Promise<T> {
  const session = await startSession();
  let outcome: { value: T } | undefined;
  let failed = false;
  let failure: unknown;
  try {
    await session.withTransaction(async () => {
      outcome = { value: await callback(session) };
    });
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    await endSession(session);
  } catch (error) {
    if (!failed) {
      failed = true;
      failure = error;
    }
  }
  if (failed) throw failure;
  if (outcome === undefined) throw new Error("Transaction completed without a result.");
  return outcome.value;
}

async function findCropForBatch(
  cropModel: typeof CropModel,
  cropId: Types.ObjectId,
  session: ClientSession,
): Promise<CropRecord> {
  const crop = await cropModel
    .findById(cropId)
    .select("_id name category isActive")
    .session(session)
    .lean<CropRecord | null>()
    .exec();
  if (crop === null) throw new AppError(404, "Crop not found.", true, { code: "NOT_FOUND" });
  if (!crop.isActive) throw conflict("Only active crops can be used for batches.", "CROP_NOT_ACTIVE");

  const lock = await cropModel
    .updateOne({ _id: cropId, isActive: true }, { $inc: { __v: 1 } })
    .session(session)
    .exec();
  if (lock.matchedCount === 0) {
    throw conflict("Crop is no longer active.", "CROP_NOT_ACTIVE");
  }
  return crop;
}

function inputSet(input: BatchWriteInput): Record<string, unknown> {
  return {
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.description === undefined ? {} : { description: input.description }),
    ...(input.image === undefined ? {} : { image: input.image }),
    ...(input.district === undefined ? {} : { district: input.district }),
    ...(input.harvestDate === undefined ? {} : { harvestDate: input.harvestDate }),
    ...(input.totalKg === undefined ? {} : { totalKg: input.totalKg }),
    ...(input.pricePerKg === undefined ? {} : { pricePerKg: input.pricePerKg }),
    ...(input.minOrderKg === undefined ? {} : { minOrderKg: input.minOrderKg }),
    ...(input.deliveryCharge === undefined ? {} : { deliveryCharge: input.deliveryCharge }),
  };
}

function toFilter(query: OperatorBatchQuery, email: string): Record<string, unknown> {
  const filter: Record<string, unknown> = { operatorEmail: email.toLowerCase() };
  if (query.cropId !== undefined) filter.cropId = query.cropId;
  if (query.status !== undefined) filter.status = query.status;
  if (query.search !== undefined) {
    const escaped = new RegExp(escapeSearchTerm(query.search), "i");
    filter.$or = [{ title: escaped }, { cropName: escaped }];
  }
  return filter;
}

function orderFilter(query: OperatorOrderQuery, batchId: Types.ObjectId): Record<string, unknown> {
  const filter: Record<string, unknown> = { batchId };
  if (query.status !== undefined) filter.status = query.status;
  if (query.paymentStatus !== undefined) filter.paymentStatus = query.paymentStatus;
  if (query.from !== undefined || query.to !== undefined) {
    filter.createdAt = {
      ...(query.from === undefined ? {} : { $gte: query.from }),
      ...(query.to === undefined ? {} : { $lte: query.to }),
    };
  }
  if (query.search !== undefined) {
    const escaped = new RegExp(escapeSearchTerm(query.search), "i");
    filter.$or = [{ orderRef: escaped }, { buyerName: escaped }, { cropName: escaped }];
  }
  return filter;
}

function revenueUnavailable(): AppError {
  return new AppError(
    503,
    "Canonical payment records require reconciliation before financial summaries are available.",
    true,
    { code: "REVENUE_RECONCILIATION_REQUIRED" },
  );
}

const CAPTURED_PAYMENT_STATUSES = ["succeeded", "refund_pending", "refunded"];

async function aggregateOrderSummary(
  orderModel: typeof OrderModel,
  paymentModel: typeof PaymentModel,
  batchId: Types.ObjectId,
): Promise<OrderListSummary> {
  const paymentCollection = paymentModel.collection.collectionName;
  const [summary] = await orderModel.aggregate<AggregateSummary>([
    { $match: { batchId } },
    {
      $lookup: {
        from: paymentCollection,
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
          { $project: { status: 1, orderAmountBdt: 1 } },
        ],
        as: "canonicalPayment",
      },
    },
    { $unwind: { path: "$canonicalPayment", preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: paymentCollection,
        localField: "_id",
        foreignField: "orderId",
        pipeline: [
          { $match: { status: { $in: CAPTURED_PAYMENT_STATUSES } } },
          { $project: { status: 1, orderAmountBdt: 1 } },
        ],
        as: "capturedAttempts",
      },
    },
    {
      $addFields: {
        duplicateCaptures: {
          $filter: {
            input: "$capturedAttempts",
            as: "attempt",
            cond: { $ne: ["$$attempt._id", "$settledPaymentId"] },
          },
        },
        isUnreconciled: {
          $and: [
            { $in: ["$paymentStatus", ["paid", "refund_pending"]] },
            {
              $or: [
                { $eq: [{ $ifNull: ["$settledPaymentId", null] }, null] },
                { $eq: [{ $ifNull: ["$canonicalPayment._id", null] }, null] },
              ],
            },
          ],
        },
      },
    },
    {
      $group: {
        _id: null,
        totalOrders: { $sum: 1 },
        activeOrders: {
          $sum: { $cond: [{ $in: ["$status", ["pending", "confirmed", "dispatched"]] }, 1, 0] },
        },
        excludedOrders: {
          $sum: { $cond: [{ $in: ["$status", ["cancelled", "failed"]] }, 1, 0] },
        },
        unpaidPendingKg: {
          $sum: {
            $cond: [
              { $and: [{ $eq: ["$status", "pending"] }, { $eq: ["$paymentStatus", "unpaid"] }] },
              "$quantityKg",
              0,
            ],
          },
        },
        grossSuccessfulPaymentsBdt: {
          $sum: {
            $cond: [
              { $in: ["$canonicalPayment.status", CAPTURED_PAYMENT_STATUSES] },
              "$canonicalPayment.orderAmountBdt",
              0,
            ],
          },
        },
        refundedBdt: {
          $sum: {
            $cond: [
              { $eq: ["$canonicalPayment.status", "refunded"] },
              "$canonicalPayment.orderAmountBdt",
              0,
            ],
          },
        },
        refundPendingBdt: {
          $sum: {
            $cond: [
              {
                $or: [
                  { $eq: ["$canonicalPayment.status", "refund_pending"] },
                  {
                    $and: [
                      { $eq: ["$paymentStatus", "refund_pending"] },
                      { $ne: ["$canonicalPayment.status", "refunded"] },
                    ],
                  },
                ],
              },
              "$canonicalPayment.orderAmountBdt",
              0,
            ],
          },
        },
        duplicateCaptureExposureBdt: {
          $sum: {
            $reduce: {
              input: "$duplicateCaptures",
              initialValue: 0,
              in: { $add: ["$$value", "$$this.orderAmountBdt"] },
            },
          },
        },
        duplicateCaptureRefundPendingBdt: {
          $sum: {
            $reduce: {
              input: {
                $filter: {
                  input: "$duplicateCaptures",
                  as: "attempt",
                  cond: { $eq: ["$$attempt.status", "refund_pending"] },
                },
              },
              initialValue: 0,
              in: { $add: ["$$value", "$$this.orderAmountBdt"] },
            },
          },
        },
        unreconciledCount: { $sum: { $cond: ["$isUnreconciled", 1, 0] } },
      },
    },
  ]).exec();

  const result = summary ?? {
    _id: null,
    totalOrders: 0,
    activeOrders: 0,
    excludedOrders: 0,
    unpaidPendingKg: 0,
    grossSuccessfulPaymentsBdt: 0,
    refundedBdt: 0,
    refundPendingBdt: 0,
    duplicateCaptureRefundPendingBdt: 0,
    duplicateCaptureExposureBdt: 0,
    unreconciledCount: 0,
  };
  if (result.unreconciledCount > 0) throw revenueUnavailable();
  return {
    totalOrders: result.totalOrders,
    activeOrders: result.activeOrders,
    excludedOrders: result.excludedOrders,
    unpaidPendingKg: result.unpaidPendingKg,
    grossSuccessfulPaymentsBdt: result.grossSuccessfulPaymentsBdt,
    refundedBdt: result.refundedBdt,
    netCollectedBdt: result.grossSuccessfulPaymentsBdt - result.refundedBdt,
    refundPendingBdt: result.refundPendingBdt,
    duplicateCaptureRefundPendingBdt: result.duplicateCaptureRefundPendingBdt,
    totalRefundPendingBdt:
      result.refundPendingBdt + result.duplicateCaptureRefundPendingBdt,
    duplicateCaptureExposureBdt: result.duplicateCaptureExposureBdt,
  };
}

function paginationResponse(page: number, limit: number, total: number): Record<string, number> {
  return { page, limit, total, totalPages: total === 0 ? 0 : Math.ceil(total / limit) };
}

export function createOperatorBatchRouter(
  dependencies: BatchManagementRouterDependencies = {},
): Router {
  const router = Router();
  const batchModel = dependencies.batchModel ?? BatchModel;
  const tokenMiddleware = dependencies.verifyToken ?? verifyToken;
  const operatorMiddleware = dependencies.verifyOperator ?? verifyOperator;

  router.get("/", tokenMiddleware, operatorMiddleware, async (req, res, next) => {
    try {
      const email = req.user?.email;
      if (email === undefined) throw new AppError(401, "Authentication required.");
      const query = parseOperatorBatchQuery(req.query as Readonly<Record<string, unknown>>);
      const filter = toFilter(query, email);
      const [batches, total] = await Promise.all([
        batchModel
          .find(filter)
          .select("_id batchRef cropId cropName category title description image district harvestDate totalKg availableKg pricePerKg minOrderKg deliveryCharge status createdAt updatedAt __v")
          .sort(batchSort(query.sort))
          .skip(query.skip)
          .limit(query.limit)
          .lean<BatchRecord[]>()
          .exec(),
        batchModel.countDocuments(filter).exec(),
      ]);
      res.status(200).json({
        success: true,
        data: {
          items: batches.map(serializeBatch),
          pagination: paginationResponse(query.page, query.limit, total),
        },
      });
    } catch (error) {
      forwardManagementError(error, next);
    }
  });
  return router;
}

export function createBatchManagementRouter(
  dependencies: BatchManagementRouterDependencies = {},
): Router {
  const router = Router();
  const batchModel = dependencies.batchModel ?? BatchModel;
  const cropModel = dependencies.cropModel ?? CropModel;
  const userModel = dependencies.userModel ?? UserModel;
  const orderModel = dependencies.orderModel ?? OrderModel;
  const paymentModel = dependencies.paymentModel ?? PaymentModel;
  const tokenMiddleware = dependencies.verifyToken ?? verifyToken;
  const verifiedOperatorMiddleware =
    dependencies.requireVerifiedOperator ?? requireVerifiedOperator;
  const operatorMiddleware = dependencies.verifyOperator ?? verifyOperator;
  const allowedOrigins = dependencies.imageAllowedOrigins ?? env.BATCH_IMAGE_ALLOWED_ORIGINS;
  const startSession = dependencies.startSession ?? (() => batchModel.db.startSession());

  router.post("/", tokenMiddleware, verifiedOperatorMiddleware, async (req, res, next) => {
    try {
      const input = parseBatchCreateInput(
        req.body as unknown,
        allowedOrigins,
      );
      const userId = req.user?._id;
      if (userId === undefined) throw new AppError(401, "Authentication required.");
      const batch = await withTransaction(startSession, async (session) => {
        const operator = await userModel
          .findById(userId)
          .select("_id name email role isVerified farmName")
          .session(session)
          .lean<UserRecord | null>()
          .exec();
        if (
          operator === null ||
          operator.role !== "operator" ||
          operator.isVerified !== true
        ) {
          throw new AppError(403, "Verified operator access is required.");
        }
        if (typeof operator.farmName !== "string" || operator.farmName.trim() === "") {
          throw conflict("Complete the operator farm profile before creating a batch.", "OPERATOR_PROFILE_INCOMPLETE");
        }
        const crop = await findCropForBatch(cropModel, input.cropId, session);
        const created = await batchModel.create(
          [
            {
              ...input,
              cropName: crop.name,
              category: crop.category,
              availableKg: input.totalKg,
              status: "open",
              operatorName: operator.name,
              operatorEmail: operator.email,
              farmName: operator.farmName,
            },
          ],
          { session },
        );
        return created[0] as BatchRecord;
      });
      res.status(201).json({ success: true, data: { batch: serializeBatch(batch) } });
    } catch (error) {
      forwardManagementError(error, next);
    }
  });

  router.patch(
    "/:id",
    tokenMiddleware,
    verifiedOperatorMiddleware,
    async (req, res, next) => {
      try {
        const id = objectId(req.params.id);
        const expectedUpdatedAt = parseIfMatch(req);
        const patch = parseBatchPatchInput(req.body as unknown, allowedOrigins);
        const email = req.user?.email;
        if (email === undefined) throw new AppError(401, "Authentication required.");

        const updated = await withTransaction(startSession, async (session) => {
          const current = await batchModel
            .findById(id)
            .select("_id batchRef cropId cropName category title description image district harvestDate totalKg availableKg pricePerKg minOrderKg deliveryCharge status operatorName operatorEmail farmName createdAt updatedAt __v")
            .session(session)
            .lean<BatchRecord | null>()
            .exec();
          if (current === null) throw notFound();
          assertResourceOwner(email, current.operatorEmail);
          if (current.status !== "open") throw conflict("Only open batches can be edited.");
          if (current.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
            throw conflict("Batch changed since it was loaded. Refresh and retry.", "STALE_UPDATE");
          }

          let cropFields: { cropId?: Types.ObjectId; cropName?: string; category?: CropCategory } = {};
          if (patch.cropId !== undefined && !patch.cropId.equals(current.cropId)) {
            const crop = await findCropForBatch(cropModel, patch.cropId, session);
            cropFields = { cropId: patch.cropId, cropName: crop.name, category: crop.category };
          }

          const totalKg = patch.totalKg ?? current.totalKg;
          const soldKg = current.totalKg - current.availableKg;
          if (totalKg < soldKg) {
            throw conflict("totalKg cannot be less than the quantity already sold.", "CAPACITY_BELOW_SOLD");
          }
          if ((patch.minOrderKg ?? current.minOrderKg) > totalKg) {
            throw validationError("minOrderKg", "Cannot exceed totalKg.");
          }
          const setFields = {
            ...inputSet(patch),
            ...cropFields,
            ...(patch.totalKg === undefined ? {} : { totalKg, availableKg: totalKg - soldKg }),
            updatedAt: nextUpdatedAt(current.updatedAt),
          };
          const result = await batchModel
            .findOneAndUpdate(
              {
                _id: id,
                operatorEmail: email.toLowerCase(),
                status: "open",
                updatedAt: expectedUpdatedAt,
                totalKg: current.totalKg,
                availableKg: current.availableKg,
              },
              { $set: setFields, $inc: { __v: 1 } },
              { new: true, runValidators: true, session, timestamps: false },
            )
            .lean<BatchRecord | null>()
            .exec();
          if (result === null) {
            throw conflict("Batch changed since it was loaded. Refresh and retry.", "STALE_UPDATE");
          }
          return result;
        });
        res.status(200).json({ success: true, data: { batch: serializeBatch(updated) } });
      } catch (error) {
        forwardManagementError(error, next);
      }
    },
  );

  router.delete(
    "/:id",
    tokenMiddleware,
    verifiedOperatorMiddleware,
    async (req, res, next) => {
      try {
        const id = objectId(req.params.id);
        const email = req.user?.email;
        if (email === undefined) throw new AppError(401, "Authentication required.");
        await withTransaction(startSession, async (session) => {
          const batch = await batchModel
            .findById(id)
            .select("_id operatorEmail status")
            .session(session)
            .lean<Pick<BatchRecord, "_id" | "operatorEmail" | "status"> | null>()
            .exec();
          if (batch === null) throw notFound();
          assertResourceOwner(email, batch.operatorEmail);
          if (batch.status !== "open") throw conflict("Only open batches can be deleted.");
          const lock = await batchModel
            .updateOne(
              { _id: id, operatorEmail: email.toLowerCase(), status: "open" },
              { $inc: { __v: 1 } },
            )
            .session(session)
            .exec();
          if (lock.matchedCount === 0) throw conflict("Batch changed while deletion was requested.");
          const orderCount = await orderModel.countDocuments({ batchId: id }).session(session).exec();
          if (orderCount > 0) {
            throw new AppError(
              409,
              "Batch has historical orders and cannot be deleted.",
              true,
              { code: "CONFLICT", details: [{ field: "orders", issue: `${orderCount} order(s) reference this batch.` }] },
            );
          }
          await batchModel.deleteOne({ _id: id }).session(session).exec();
        });
        res.status(204).end();
      } catch (error) {
        forwardManagementError(error, next);
      }
    },
  );

  router.patch(
    "/:id/status",
    tokenMiddleware,
    verifiedOperatorMiddleware,
    async (req, res, next) => {
      try {
        const id = objectId(req.params.id);
        const nextStatus = parseBatchStatus(req.body as unknown);
        const email = req.user?.email;
        if (email === undefined) throw new AppError(401, "Authentication required.");
        const outcome = await withTransaction(startSession, async (session) => {
          const current = await batchModel
            .findById(id)
            .select("_id batchRef cropId cropName category title description image district harvestDate totalKg availableKg pricePerKg minOrderKg deliveryCharge status operatorName operatorEmail farmName createdAt updatedAt __v")
            .session(session)
            .lean<BatchRecord | null>()
            .exec();
          if (current === null) throw notFound();
          assertResourceOwner(email, current.operatorEmail);
          const allowed =
            (current.status === "open" &&
              (nextStatus === "dispatched" || nextStatus === "cancelled")) ||
            (current.status === "dispatched" && nextStatus === "delivered");
          if (!allowed) {
            throw new AppError(409, "Batch status transition is not allowed.", true, {
              code: "INVALID_TRANSITION",
            });
          }
          const updated = await batchModel
            .findOneAndUpdate(
              { _id: id, operatorEmail: email.toLowerCase(), status: current.status, __v: current.__v },
              {
                $set: { status: nextStatus, updatedAt: nextUpdatedAt(current.updatedAt) },
                $inc: { __v: 1 },
              },
              { new: true, session, timestamps: false },
            )
            .lean<BatchRecord | null>()
            .exec();
          if (updated === null) {
            throw conflict("Batch changed while the status update was requested.", "STALE_UPDATE");
          }

          let affectedOrders: number;
          if (nextStatus === "dispatched") {
            const result = await orderModel
              .updateMany(
                { batchId: id, status: "confirmed", paymentStatus: "paid" },
                { $set: { status: "dispatched" } },
                { session },
              )
              .exec();
            affectedOrders = result.modifiedCount;
          } else if (nextStatus === "delivered") {
            const result = await orderModel
              .updateMany(
                { batchId: id, status: "dispatched", paymentStatus: "paid" },
                { $set: { status: "delivered" } },
                { session },
              )
              .exec();
            affectedOrders = result.modifiedCount;
          } else {
            const unpaid = await orderModel
              .updateMany(
                {
                  batchId: id,
                  status: { $in: ["pending", "confirmed", "dispatched"] },
                  paymentStatus: "unpaid",
                },
                { $set: { status: "cancelled" } },
                { session },
              )
              .exec();
            const paid = await orderModel
              .updateMany(
                {
                  batchId: id,
                  status: { $in: ["pending", "confirmed", "dispatched"] },
                  paymentStatus: { $in: ["paid", "refund_pending"] },
                },
                { $set: { status: "cancelled", paymentStatus: "refund_pending" } },
                { session },
              )
              .exec();
            affectedOrders = unpaid.modifiedCount + paid.modifiedCount;
          }
          return { batch: updated, affectedOrders };
        });
        res.status(200).json({
          success: true,
          data: { batch: serializeBatch(outcome.batch), affectedOrders: outcome.affectedOrders },
        });
      } catch (error) {
        forwardManagementError(error, next);
      }
    },
  );

  router.get(
    "/:id/orders",
    tokenMiddleware,
    operatorMiddleware,
    async (req, res, next) => {
      try {
        const id = objectId(req.params.id);
        const email = req.user?.email;
        if (email === undefined) throw new AppError(401, "Authentication required.");
        const batch = await batchModel
          .findById(id)
          .select("_id operatorEmail totalKg availableKg")
          .lean<Pick<BatchRecord, "_id" | "operatorEmail" | "totalKg" | "availableKg"> | null>()
          .exec();
        if (batch === null) throw notFound();
        assertResourceOwner(email, batch.operatorEmail);

        const query = parseOperatorOrderQuery(req.query as Readonly<Record<string, unknown>>);
        const filter = orderFilter(query, id);
        const [orders, total, summary] = await Promise.all([
          orderModel
            .find(filter)
            .select("_id orderRef buyerName buyerEmail buyerPhone deliveryAddress deliveryDistrict quantityKg totalAmount status paymentStatus createdAt settledPaymentId")
            .sort(orderSort(query.sort))
            .skip(query.skip)
            .limit(query.limit)
            .lean<OrderRecord[]>()
            .exec(),
          orderModel.countDocuments(filter).exec(),
          aggregateOrderSummary(orderModel, paymentModel, id),
        ]);
        if (orders.some((order) => order.orderRef === undefined || order.orderRef === "")) {
          throw new AppError(503, "Order references are not initialized.", true, {
            code: "ORDER_REFERENCES_NOT_READY",
          });
        }

        const orderIds = orders.map((order) => order._id);
        const attempts =
          orderIds.length === 0
            ? []
            : await paymentModel
                .find({ orderId: { $in: orderIds } })
                .select("_id orderId status paymentMethodType createdAt")
                .sort({ createdAt: -1, _id: -1 })
                .lean<OrderAttemptRecord[]>()
                .exec();
        const latestAttempt = new Map<string, OrderAttemptRecord>();
        const attemptsById = new Map(attempts.map((attempt) => [attempt._id.toString(), attempt]));
        for (const attempt of attempts) {
          const key = attempt.orderId.toString();
          if (!latestAttempt.has(key)) latestAttempt.set(key, attempt);
        }

        const items = orders.map((order) => {
          const canonicalAttempt =
            order.settledPaymentId === undefined
              ? undefined
              : attemptsById.get(order.settledPaymentId.toString());
          const payment = canonicalAttempt ?? latestAttempt.get(order._id.toString());
          return {
            _id: order._id.toString(),
            orderRef: order.orderRef,
            buyerName: order.buyerName,
            buyerEmail: order.buyerEmail,
            buyerPhone: order.buyerPhone,
            deliveryAddress: order.deliveryAddress,
            deliveryDistrict: order.deliveryDistrict,
            quantityKg: order.quantityKg,
            totalAmount: order.totalAmount,
            status: order.status,
            paymentStatus: order.paymentStatus,
            payment:
              payment === undefined
                ? null
                : {
                    status: payment.status,
                    paymentMethodType: payment.paymentMethodType ?? null,
                  },
            createdAt: order.createdAt,
          };
        });

        res.status(200).json({
          success: true,
          data: {
            summary: {
              totalOrders: summary.totalOrders,
              activeOrders: summary.activeOrders,
              excludedOrders: summary.excludedOrders,
              soldKg: batch.totalKg - batch.availableKg,
              availableKg: batch.availableKg,
              unpaidPendingKg: summary.unpaidPendingKg,
              grossSuccessfulPaymentsBdt: summary.grossSuccessfulPaymentsBdt,
              refundedBdt: summary.refundedBdt,
              netCollectedBdt: summary.netCollectedBdt,
              refundPendingBdt: summary.refundPendingBdt,
              duplicateCaptureRefundPendingBdt: summary.duplicateCaptureRefundPendingBdt,
              totalRefundPendingBdt: summary.totalRefundPendingBdt,
              duplicateCaptureExposureBdt: summary.duplicateCaptureExposureBdt,
            },
            items,
            pagination: paginationResponse(query.page, query.limit, total),
          },
        });
      } catch (error) {
        forwardManagementError(error, next);
      }
    },
  );

  return router;
}
