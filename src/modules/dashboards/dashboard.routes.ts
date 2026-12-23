import { Router, type RequestHandler } from "express";
import { Types } from "mongoose";
import { verifyToken } from "../../middlewares/verifyToken";
import { verifyOperator, verifyAdmin } from "../../middlewares/role";
import { AppError } from "../../utils/AppError";
import { forwardCatalogError } from "../../utils/catalog-errors";
import { escapeSearchTerm } from "../../utils/catalog-query";
import { BANGLADESH_DISTRICTS } from "../../types/districts";
import { BATCH_STATUSES, PAYMENT_STATUSES } from "../../types/enums";
import { BatchModel, type Batch } from "../batches/batch.model";
import { OrderModel, type Order } from "../orders/order.model";
import { PaymentModel, type Payment } from "../payments/payment.model";
import { UserModel, type User } from "../users/user.model";
import { getDashboardRevenueSummary } from "./revenue-summary";

interface DashboardDependencies {
  readonly batchModel?: typeof BatchModel;
  readonly orderModel?: typeof OrderModel;
  readonly paymentModel?: typeof PaymentModel;
  readonly userModel?: typeof UserModel;
  readonly verifyToken?: RequestHandler;
  readonly verifyOperator?: RequestHandler;
  readonly verifyAdmin?: RequestHandler;
  readonly now?: () => Date;
}

function invalidQuery(field: string, issue: string): AppError {
  return new AppError(400, "One or more query parameters are invalid.", true, {
    code: "INVALID_QUERY",
    details: [{ field, issue }],
  });
}

function readString(query: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = query[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw invalidQuery(key, "Must be provided once as a string.");
  return value;
}

function parsePagination(query: Readonly<Record<string, unknown>>) {
  const read = (key: "page" | "limit", fallback: number, max: number): number => {
    const raw = readString(query, key);
    if (raw === undefined) return fallback;
    if (!/^[1-9]\d*$/.test(raw)) throw invalidQuery(key, "Must be a positive whole number.");
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value > max) {
      throw invalidQuery(key, `Must be between 1 and ${max}.`);
    }
    return value;
  };
  const page = read("page", 1, Number.MAX_SAFE_INTEGER);
  const limit = read("limit", 9, 100);
  const skip = (page - 1) * limit;
  if (!Number.isSafeInteger(skip)) throw invalidQuery("page", "Results offset is too large.");
  return { page, limit, skip };
}

function routeParam(value: string | string[] | undefined): string {
  return typeof value === "string" ? value : "";
}

function parseDate(raw: string | undefined, field: string): Date | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw invalidQuery(field, "Must use YYYY-MM-DD.");
  const date = new Date(`${raw}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== raw) {
    throw invalidQuery(field, "Must be a valid calendar date.");
  }

  return date;
}

function statusCounts(rows: readonly { readonly status: string }[]) {
  const result: Record<string, number> = {};
  for (const row of rows) result[row.status] = (result[row.status] ?? 0) + 1;
  return result;
}

function batchSummary(rows: readonly Batch[]) {
  return {
    total: rows.length,
    open: rows.filter((row) => row.status === "open").length,
    dispatched: rows.filter((row) => row.status === "dispatched").length,
    delivered: rows.filter((row) => row.status === "delivered").length,
    cancelled: rows.filter((row) => row.status === "cancelled").length,
  };
}

export function createOperatorDashboardRouter(dependencies: DashboardDependencies = {}): Router {
  const router = Router();
  const batchModel = dependencies.batchModel ?? BatchModel;
  const orderModel = dependencies.orderModel ?? OrderModel;
  const paymentModel = dependencies.paymentModel ?? PaymentModel;
  const tokenMiddleware = dependencies.verifyToken ?? verifyToken;
  const operatorMiddleware = dependencies.verifyOperator ?? verifyOperator;

  router.get("/stats", tokenMiddleware, operatorMiddleware, async (req, res, next) => {
    try {
      const email = req.user?.email.toLowerCase();
      if (email === undefined) throw new AppError(401, "Authentication required.");
      const batchFilter = { operatorEmail: email };
      const orderFilter = { operatorEmail: email };
      const [batches, inventory, orders, recentBatches, recentOrders, revenue] =
        await Promise.all([
          batchModel.find(batchFilter).select("status").lean<Array<{ readonly status: Batch["status"] }>>().exec(),
          batchModel.aggregate<{ readonly _id: null; readonly totalKg: number; readonly availableKg: number }>([
            { $match: batchFilter },
            { $group: { _id: null, totalKg: { $sum: "$totalKg" }, availableKg: { $sum: "$availableKg" } } },
          ]).exec(),
          orderModel.find(orderFilter).select("status").lean<Array<{ readonly status: Order["status"] }>>().exec(),
          batchModel
            .find(batchFilter)
            .select("_id batchRef cropName title availableKg totalKg status harvestDate createdAt")
            .sort({ createdAt: -1, _id: -1 })
            .limit(5)
            .lean<Array<Record<string, unknown>>>()
            .exec(),
          orderModel
            .find(orderFilter)
            .select("_id orderRef batchTitle quantityKg totalAmount status paymentStatus createdAt")
            .sort({ createdAt: -1, _id: -1 })
            .limit(5)
            .lean<Array<Record<string, unknown>>>()
            .exec(),
          getDashboardRevenueSummary(paymentModel, orderModel, { operatorEmail: email }),
        ]);

      const batchCounts = statusCounts(batches);
      const orderCounts = statusCounts(orders);
      const inventoryRow = inventory[0];
      const totalKg = inventoryRow?.totalKg ?? 0;
      const availableKg = inventoryRow?.availableKg ?? 0;

      res.status(200).json({
        success: true,
        data: {
          batchCounts: {
            total: batches.length,
            open: batchCounts.open ?? 0,
            dispatched: batchCounts.dispatched ?? 0,
            delivered: batchCounts.delivered ?? 0,
            cancelled: batchCounts.cancelled ?? 0,
          },
          inventory: { totalKg, availableKg, soldKg: Math.max(0, totalKg - availableKg) },
          orders: {
            total: orders.length,
            pending: orderCounts.pending ?? 0,
            confirmed: orderCounts.confirmed ?? 0,
            dispatched: orderCounts.dispatched ?? 0,
            delivered: orderCounts.delivered ?? 0,
            cancelled: orderCounts.cancelled ?? 0,
            failed: orderCounts.failed ?? 0,
          },
          revenue,
          recentBatches,
          recentOrders,
        },
      });
    } catch (error) {
      forwardCatalogError(error, next);
    }
  });

  return router;
}

export function createAdminDashboardRouter(dependencies: DashboardDependencies = {}): Router {
  const router = Router();
  const batchModel = dependencies.batchModel ?? BatchModel;
  const orderModel = dependencies.orderModel ?? OrderModel;
  const paymentModel = dependencies.paymentModel ?? PaymentModel;
  const userModel = dependencies.userModel ?? UserModel;
  const tokenMiddleware = dependencies.verifyToken ?? verifyToken;
  const adminMiddleware = dependencies.verifyAdmin ?? verifyAdmin;
  const now = dependencies.now ?? (() => new Date());

  router.get("/stats", tokenMiddleware, adminMiddleware, async (req, res, next) => {
    try {
      const unsupported = Object.keys(req.query).find((key) => key !== "months");
      if (unsupported !== undefined) throw invalidQuery(unsupported, "Unknown query parameter.");
      const monthsRaw = readString(req.query as Readonly<Record<string, unknown>>, "months");
      const months = monthsRaw === undefined ? 6 : Number(monthsRaw);
      if (months !== 6 && months !== 12) throw invalidQuery("months", "Must be 6 or 12.");
      const current = now();
      const chartStart = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - months + 1, 1));
      const chartEnd = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1));

      const [users, batches, orders, chart, revenue] = await Promise.all([
        userModel.find({}).select("role isVerified").lean<Array<Pick<User, "role" | "isVerified">>>().exec(),
        batchModel.find({}).select("status").lean<Array<{ readonly status: Batch["status"] }>>().exec(),
        orderModel.find({}).select("status").lean<Array<{ readonly status: Order["status"] }>>().exec(),
        orderModel.aggregate<{ readonly month: string; readonly count: number }>([
          { $match: { createdAt: { $gte: chartStart, $lt: chartEnd } } },
          { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "UTC" } }, count: { $sum: 1 } } },
          { $project: { _id: 0, month: "$_id", count: 1 } },
          { $sort: { month: 1 } },
        ]).exec(),
        getDashboardRevenueSummary(paymentModel, orderModel, {}),
      ]);

      const batchCounts = statusCounts(batches);
      const orderCounts = statusCounts(orders);
      const chartMap = new Map(chart.map((row) => [row.month, row.count]));
      const ordersOverTime: Array<{ month: string; count: number }> = [];
      for (let offset = months - 1; offset >= 0; offset -= 1) {
        const date = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - offset, 1));
        const month = date.toISOString().slice(0, 7);
        ordersOverTime.push({ month, count: chartMap.get(month) ?? 0 });
      }
      res.status(200).json({
        success: true,
        data: {
          users: {
            total: users.length,
            buyers: users.filter((user) => user.role === "user").length,
            operators: users.filter((user) => user.role === "operator").length,
            admins: users.filter((user) => user.role === "admin").length,
            pendingOperators: users.filter((user) => user.role === "operator" && !user.isVerified).length,
          },
          batches: {
            total: batches.length,
            open: batchCounts.open ?? 0,
            dispatched: batchCounts.dispatched ?? 0,
            delivered: batchCounts.delivered ?? 0,
            cancelled: batchCounts.cancelled ?? 0,
          },
          orders: {
            total: orders.length,
            pending: orderCounts.pending ?? 0,
            confirmed: orderCounts.confirmed ?? 0,
            dispatched: orderCounts.dispatched ?? 0,
            delivered: orderCounts.delivered ?? 0,
            failed: orderCounts.failed ?? 0,
            cancelled: orderCounts.cancelled ?? 0,
          },
          revenue,
          ordersOverTime,
          recentActivity: [],
        },
      });
    } catch (error) {
      forwardCatalogError(error, next);
    }
  });

  router.get("/batches", tokenMiddleware, adminMiddleware, async (req, res, next) => {
    try {
      const allowed = ["search", "cropId", "operatorId", "operator", "district", "status", "harvestFrom", "harvestTo", "sort", "page", "limit"];
      const unsupported = Object.keys(req.query).find((key) => !allowed.includes(key));
      if (unsupported !== undefined) throw invalidQuery(unsupported, "Unknown query parameter.");
      const pagination = parsePagination(req.query as Readonly<Record<string, unknown>>);
      const search = readString(req.query as Readonly<Record<string, unknown>>, "search")?.trim();
      if (search !== undefined && (search.length === 0 || search.length > 100)) {
        throw invalidQuery("search", "Must contain 1 to 100 characters.");
      }
      const cropId = readString(req.query as Readonly<Record<string, unknown>>, "cropId");
      if (cropId !== undefined && !Types.ObjectId.isValid(cropId)) throw invalidQuery("cropId", "Must be a valid MongoDB ObjectId.");
      const district = readString(req.query as Readonly<Record<string, unknown>>, "district");
      if (district !== undefined && !(BANGLADESH_DISTRICTS as readonly string[]).includes(district)) {
        throw invalidQuery("district", "Must be one of the 64 Bangladesh districts.");
      }
      const status = readString(req.query as Readonly<Record<string, unknown>>, "status");
      if (status !== undefined && !(BATCH_STATUSES as readonly string[]).includes(status)) {
        throw invalidQuery("status", "Must be open, dispatched, delivered, or cancelled.");
      }
      const sort = readString(req.query as Readonly<Record<string, unknown>>, "sort") ?? "created-desc";
      if (!["created-desc", "harvest-asc", "price-asc", "price-desc"].includes(sort)) {
        throw invalidQuery("sort", "Unsupported batch sort.");
      }
      const harvestFrom = parseDate(readString(req.query as Readonly<Record<string, unknown>>, "harvestFrom"), "harvestFrom");
      const harvestTo = parseDate(readString(req.query as Readonly<Record<string, unknown>>, "harvestTo"), "harvestTo");
      if (harvestFrom && harvestTo && harvestFrom > harvestTo) throw invalidQuery("harvestTo", "Must not be before harvestFrom.");
      const operatorId = readString(req.query as Readonly<Record<string, unknown>>, "operatorId");
      let operatorEmail = readString(req.query as Readonly<Record<string, unknown>>, "operator");
      if (operatorId !== undefined) {
        if (!Types.ObjectId.isValid(operatorId)) throw invalidQuery("operatorId", "Must be a valid MongoDB ObjectId.");
        const operator = await userModel.findById(new Types.ObjectId(operatorId)).select("email role").lean<{ email: string; role: string } | null>().exec();
        if (operator === null || operator.role !== "operator") throw invalidQuery("operatorId", "Must identify an operator.");
        operatorEmail = operator.email;
      }

      const filter: Record<string, unknown> = {};
      if (search) {
        const expression = new RegExp(escapeSearchTerm(search), "i");
        filter.$or = [{ title: expression }, { cropName: expression }, { batchRef: expression }];
      }
      if (cropId) filter.cropId = new Types.ObjectId(cropId);
      if (operatorEmail) filter.operatorEmail = operatorEmail.toLowerCase();
      if (district) filter.district = district;
      if (status) filter.status = status;
      if (harvestFrom || harvestTo) {
        filter.harvestDate = {
          ...(harvestFrom === undefined ? {} : { $gte: harvestFrom }),
          ...(harvestTo === undefined ? {} : { $lt: new Date(harvestTo.getTime() + 86_400_000) }),
        };
      }

      const sortDoc: Record<string, 1 | -1> =
        sort === "harvest-asc" ? { harvestDate: 1, _id: 1 } :
        sort === "price-asc" ? { pricePerKg: 1, _id: 1 } :
        sort === "price-desc" ? { pricePerKg: -1, _id: -1 } :
        { createdAt: -1, _id: -1 };

      const [allMatches, items, total] = await Promise.all([
        batchModel.find(filter).select("status").lean<Array<{ readonly status: Batch["status"] }>>().exec(),
        batchModel.find(filter).select("_id batchRef cropId cropName category title description image district harvestDate totalKg availableKg pricePerKg minOrderKg deliveryCharge status operatorName operatorEmail farmName createdAt updatedAt").sort(sortDoc).skip(pagination.skip).limit(pagination.limit).lean<Array<Batch & { readonly _id: Types.ObjectId }>>().exec(),
        batchModel.countDocuments(filter).exec(),
      ]);
      const emails = [...new Set(items.map((item) => item.operatorEmail.toLowerCase()))];
      const operators = emails.length === 0 ? [] : await userModel.find({ email: { $in: emails }, role: "operator" }).select("email isVerified").lean<Array<{ email: string; isVerified: boolean }>>().exec();
      const verification = new Map(operators.map((operator) => [operator.email.toLowerCase(), operator.isVerified]));

      res.status(200).json({
        success: true,
        data: {
          summary: batchSummary(allMatches as unknown as Batch[]),
          items: items.map((item) => ({
            _id: item._id.toString(),
            batchRef: item.batchRef ?? null,
            cropId: item.cropId.toString(),
            cropName: item.cropName,
            category: item.category,
            title: item.title,
            description: item.description,
            image: item.image,
            district: item.district,
            harvestDate: item.harvestDate,
            operatorName: item.operatorName,
            farmName: item.farmName,
            operatorVerified: verification.get(item.operatorEmail.toLowerCase()) ?? false,
            totalKg: item.totalKg,
            availableKg: item.availableKg,
            soldKg: Math.max(0, item.totalKg - item.availableKg),
            pricePerKg: item.pricePerKg,
            minOrderKg: item.minOrderKg,
            deliveryCharge: item.deliveryCharge,
            status: item.status,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
          })),
          pagination: {
            page: pagination.page,
            limit: pagination.limit,
            total,
            totalPages: total === 0 ? 0 : Math.ceil(total / pagination.limit),
          },
        },
      });
    } catch (error) {
      forwardCatalogError(error, next);
    }
  });

  router.get("/batches/:id", tokenMiddleware, adminMiddleware, async (req, res, next) => {
    try {
      const identifier = routeParam(req.params.id);
      const filter = /^[a-f\d]{24}$/i.test(identifier)
        ? { _id: new Types.ObjectId(identifier) }
        : /^KH-B-/i.test(identifier) ? { batchRef: identifier } : null;
      if (filter === null) throw invalidQuery("id", "Must be a valid MongoDB ObjectId or batchRef.");
      const batch = await batchModel.findOne(filter).lean<Batch & { readonly _id: Types.ObjectId } | null>().exec();
      if (batch === null) throw new AppError(404, "Batch not found.", true, { code: "NOT_FOUND" });
      const [orders, confirmedOrders, succeededPayments] = await Promise.all([
        orderModel.countDocuments({ batchId: batch._id }).exec(),
        orderModel.countDocuments({ batchId: batch._id, status: "confirmed" }).exec(),
        paymentModel.countDocuments({ batchId: batch._id, status: "succeeded" }).exec(),
      ]);
      const operator = await userModel.findOne({ email: batch.operatorEmail.toLowerCase(), role: "operator" }).select("isVerified").lean<{ isVerified: boolean } | null>().exec();
      res.status(200).json({
        success: true,
        data: {
          batch: {
            _id: batch._id.toString(),
            batchRef: batch.batchRef ?? null,
            cropId: batch.cropId.toString(),
            cropName: batch.cropName,
            category: batch.category,
            title: batch.title,
            description: batch.description,
            image: batch.image,
            district: batch.district,
            harvestDate: batch.harvestDate,
            operatorName: batch.operatorName,
            farmName: batch.farmName,
            operatorVerified: operator?.isVerified ?? false,
            totalKg: batch.totalKg,
            availableKg: batch.availableKg,
            soldKg: Math.max(0, batch.totalKg - batch.availableKg),
            pricePerKg: batch.pricePerKg,
            minOrderKg: batch.minOrderKg,
            deliveryCharge: batch.deliveryCharge,
            status: batch.status,
            createdAt: batch.createdAt,
            updatedAt: batch.updatedAt,
          },
          counts: {
            orders,
            confirmedOrders,
            succeededPayments,
            soldKg: Math.max(0, batch.totalKg - batch.availableKg),
          },
        },
      });
    } catch (error) {
      forwardCatalogError(error, next);
    }
  });

  router.get("/payments", tokenMiddleware, adminMiddleware, async (req, res, next) => {
    try {
      const allowed = ["search", "status", "paymentMethodType", "currency", "from", "to", "sort", "page", "limit"];
      const unsupported = Object.keys(req.query).find((key) => !allowed.includes(key));
      if (unsupported !== undefined) throw invalidQuery(unsupported, "Unknown query parameter.");
      const pagination = parsePagination(req.query as Readonly<Record<string, unknown>>);
      const search = readString(req.query as Readonly<Record<string, unknown>>, "search")?.trim();
      if (search !== undefined && (search.length === 0 || search.length > 100)) {
        throw invalidQuery("search", "Must contain 1 to 100 characters.");
      }
      const status = readString(req.query as Readonly<Record<string, unknown>>, "status");
      if (status !== undefined && !(PAYMENT_STATUSES as readonly string[]).includes(status)) {
        throw invalidQuery("status", "Unsupported payment status.");
      }
      const currency = readString(req.query as Readonly<Record<string, unknown>>, "currency")?.toLowerCase();
      if (currency !== undefined && !/^[a-z]{3}$/.test(currency)) {
        throw invalidQuery("currency", "Must be a 3-letter currency code.");
      }
      const paymentMethodType = readString(req.query as Readonly<Record<string, unknown>>, "paymentMethodType");
      const sort = readString(req.query as Readonly<Record<string, unknown>>, "sort") ?? "created-desc";
      if (!["created-desc", "created-asc", "amount-desc"].includes(sort)) {
        throw invalidQuery("sort", "Must be created-desc, created-asc, or amount-desc.");
      }
      const from = parseDate(readString(req.query as Readonly<Record<string, unknown>>, "from"), "from");
      const to = parseDate(readString(req.query as Readonly<Record<string, unknown>>, "to"), "to");
      if (from && to && from > to) throw invalidQuery("to", "Must not be before from.");

      const filter: Record<string, unknown> = {};
      if (status) filter.status = status;
      if (currency) filter.currency = currency;
      if (paymentMethodType) filter.paymentMethodType = paymentMethodType;
      if (from || to) {
        filter.createdAt = {
          ...(from === undefined ? {} : { $gte: from }),
          ...(to === undefined ? {} : { $lt: new Date((to as Date).getTime() + 86_400_000) }),
        };
      }
      if (search) {
        const expression = new RegExp(escapeSearchTerm(search), "i");
        const searchOr: Record<string, unknown>[] = [
          { paymentRef: expression },
        ];
        if (/^[a-f\d]{24}$/i.test(search)) {
          const id = new Types.ObjectId(search);
          searchOr.push({ _id: id }, { orderId: id }, { batchId: id }, { stripePaymentIntentId: search }, { stripeCheckoutSessionId: search });
        } else {
          searchOr.push({ stripePaymentIntentId: search }, { stripeCheckoutSessionId: search });
        }
        const orders = await orderModel.find({ orderRef: expression }).select("_id").lean<Array<{ _id: Types.ObjectId }>>().exec();
        if (orders.length > 0) searchOr.push({ orderId: { $in: orders.map((order) => order._id) } });
        filter.$or = searchOr;
      }

      const sortDoc: Record<string, 1 | -1> =
        sort === "created-asc" ? { createdAt: 1, _id: 1 } :
        sort === "amount-desc" ? { amount: -1, _id: -1 } :
        { createdAt: -1, _id: -1 };
      const [payments, total, revenue, [attemptCountRows, canonicalCountRows]] = await Promise.all([
        paymentModel
          .find(filter)
          .select("_id paymentRef orderId batchId cropName orderAmountBdt amount currency status stripeCheckoutSessionId stripePaymentIntentId stripePaymentStatus paymentMethodType stripeRefundId captureDisposition refundReason createdAt updatedAt")
          .sort(sortDoc)
          .skip(pagination.skip)
          .limit(pagination.limit)
          .lean<Array<Payment & { readonly _id: Types.ObjectId }>>()
          .exec(),
        paymentModel.countDocuments(filter).exec(),
        getDashboardRevenueSummary(paymentModel, orderModel, filter),
        Promise.all([
          paymentModel.aggregate<{ capturedAttemptCount: number; pendingCount: number; failedCount: number }>([
            { $match: filter },
            {
              $group: {
                _id: null,
                capturedAttemptCount: {
                  $sum: { $cond: [{ $in: ["$status", ["succeeded", "refund_pending", "refunded"]] }, 1, 0] },
                },
                pendingCount: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
                failedCount: { $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] } },
              },
            },
          ]).exec(),
          paymentModel.aggregate<{ count: number }>([
            { $match: { ...filter, status: "succeeded", captureDisposition: { $ne: "duplicate_capture" } } },
            { $lookup: { from: orderModel.collection.collectionName, localField: "orderId", foreignField: "_id", as: "order" } },
            { $unwind: "$order" },
            { $match: { $expr: { $eq: ["$order.settledPaymentId", "$_id"] } } },
            { $count: "count" },
          ]).exec(),
        ]),
      ]);
      const orderIds = [...new Set(payments.map((payment) => payment.orderId.toHexString()))].map((id) => new Types.ObjectId(id));
      const batchIds = [...new Set(payments.map((payment) => payment.batchId.toHexString()))].map((id) => new Types.ObjectId(id));
      const [orders, batches] = await Promise.all([
        orderIds.length === 0 ? [] : orderModel.find({ _id: { $in: orderIds } }).select("_id orderRef batchTitle status paymentStatus").lean<Array<{ _id: Types.ObjectId; orderRef?: string; batchTitle: string; status: string; paymentStatus: string }>>().exec(),
        batchIds.length === 0 ? [] : batchModel.find({ _id: { $in: batchIds } }).select("_id batchRef").lean<Array<{ _id: Types.ObjectId; batchRef?: string }>>().exec(),
      ]);
      const ordersById = new Map(orders.map((order) => [order._id.toHexString(), order]));
      const batchesById = new Map(batches.map((batch) => [batch._id.toHexString(), batch]));

      res.status(200).json({
        success: true,
        data: {
          summary: {
            capturedAttemptCount: attemptCountRows[0]?.capturedAttemptCount ?? 0,
            pendingCount: attemptCountRows[0]?.pendingCount ?? 0,
            failedCount: attemptCountRows[0]?.failedCount ?? 0,
            canonicalPaidOrderCount: canonicalCountRows[0]?.count ?? 0,
            ...revenue,
          },
          items: payments.map((payment) => {
            const order = ordersById.get(payment.orderId.toHexString());
            const batch = batchesById.get(payment.batchId.toHexString());
            return {
              _id: payment._id.toString(),
              paymentRef: payment.paymentRef ?? null,
              orderId: payment.orderId.toString(),
              orderRef: order?.orderRef ?? null,
              batchId: payment.batchId.toString(),
              batchRef: batch?.batchRef ?? null,
              batchTitle: order?.batchTitle ?? null,
              cropName: payment.cropName,
              orderAmountBdt: payment.orderAmountBdt,
              amount: payment.amount,
              currency: payment.currency,
              status: payment.status,
              captureDisposition: payment.captureDisposition ?? null,
              refundReason: payment.refundReason ?? null,
              stripeCheckoutSessionId: payment.stripeCheckoutSessionId ?? null,
              stripePaymentIntentId: payment.stripePaymentIntentId ?? null,
              stripePaymentStatus: payment.stripePaymentStatus ?? null,
              paymentMethodType: payment.paymentMethodType ?? null,
              stripeRefundId: payment.stripeRefundId ?? null,
              createdAt: payment.createdAt,
              updatedAt: payment.updatedAt,
            };
          }),
          pagination: {
            page: pagination.page,
            limit: pagination.limit,
            total,
            totalPages: total === 0 ? 0 : Math.ceil(total / pagination.limit),
          },
        },
      });
    } catch (error) {
      forwardCatalogError(error, next);
    }
  });

  router.get("/payments/:id", tokenMiddleware, adminMiddleware, async (req, res, next) => {
    try {
      const identifier = routeParam(req.params.id);
      const filter = /^[a-f\d]{24}$/i.test(identifier)
        ? { _id: new Types.ObjectId(identifier) }
        : /^KH-PAY-/i.test(identifier) ? { paymentRef: identifier } : null;
      if (filter === null) throw invalidQuery("id", "Must be a valid MongoDB ObjectId or paymentRef.");
      const payment = await paymentModel.findOne(filter).lean<Payment & { readonly _id: Types.ObjectId } | null>().exec();
      if (payment === null) throw new AppError(404, "Payment not found.", true, { code: "NOT_FOUND" });
      const [order, batch, buyer, operator] = await Promise.all([
        orderModel.findById(payment.orderId).lean<Order & { readonly _id: Types.ObjectId } | null>().exec(),
        batchModel.findById(payment.batchId).lean<Batch & { readonly _id: Types.ObjectId } | null>().exec(),
        userModel.findOne({ email: payment.buyerEmail }).lean<User | null>().exec(),
        userModel.findOne({ email: payment.operatorEmail }).lean<User | null>().exec(),
      ]);
      if (order === null) throw new AppError(404, "Payment order not found.", true, { code: "NOT_FOUND" });
      res.status(200).json({
        success: true,
        data: {
          payment: {
            _id: payment._id.toString(),
            paymentRef: payment.paymentRef ?? null,
            orderId: payment.orderId.toString(),
            orderRef: order.orderRef ?? null,
            batchId: payment.batchId.toString(),
            batchRef: batch?.batchRef ?? null,
            orderAmountBdt: payment.orderAmountBdt,
            amount: payment.amount,
            currency: payment.currency,
            status: payment.status,
            stripeCheckoutSessionId: payment.stripeCheckoutSessionId ?? null,
            stripePaymentIntentId: payment.stripePaymentIntentId ?? null,
            stripeCustomerId: payment.stripeCustomerId ?? null,
            stripePaymentStatus: payment.stripePaymentStatus ?? null,
            paymentMethodType: payment.paymentMethodType ?? null,
            stripeRefundId: payment.stripeRefundId ?? null,
            captureDisposition: payment.captureDisposition ?? null,
            refundReason: payment.refundReason ?? null,
            createdAt: payment.createdAt,
            updatedAt: payment.updatedAt,
          },
          order: {
            _id: order._id.toString(),
            orderRef: order.orderRef ?? null,
            batchTitle: order.batchTitle,
            quantityKg: order.quantityKg,
            pricePerKg: order.pricePerKg,
            deliveryCharge: order.deliveryCharge,
            totalAmount: order.totalAmount,
            status: order.status,
            paymentStatus: order.paymentStatus,
          },
          buyer: {
            name: buyer?.name ?? order.buyerName,
            email: payment.buyerEmail,
          },
          operator: {
            name: operator?.name ?? order.operatorEmail,
            email: payment.operatorEmail,
          },
        },
      });
    } catch (error) {
      forwardCatalogError(error, next);
    }
  });

  return router;
}
