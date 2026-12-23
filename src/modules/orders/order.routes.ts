import { Router, type RequestHandler } from "express";
import { Error as MongooseError, Types } from "mongoose";
import type { OrderPaymentStatus, OrderStatus } from "../../types/enums";
import { BatchModel, type Batch } from "../batches/batch.model";
import { verifyToken } from "../../middlewares/verifyToken";
import { verifyUser } from "../../middlewares/role";
import { OrderModel, type Order, type OrderDocument } from "./order.model";
import { parseOrderCreateInput, parseOrderListQuery, type OrderListQuery } from "./order-input";
import { AppError } from "../../utils/AppError";
import { escapeSearchTerm } from "../../utils/catalog-query";

type OrderRecord = Pick<
  Order,
  | "orderRef"
  | "batchRef"
  | "batchId"
  | "batchTitle"
  | "cropName"
  | "image"
  | "harvestDate"
  | "farmName"
  | "buyerName"
  | "buyerPhone"
  | "deliveryAddress"
  | "deliveryDistrict"
  | "quantityKg"
  | "pricePerKg"
  | "deliveryCharge"
  | "totalAmount"
  | "status"
  | "paymentStatus"
  | "createdAt"
  | "updatedAt"
> & {
  readonly _id: Types.ObjectId;
  readonly buyerEmail?: string;
  readonly operatorEmail?: string;
  readonly idempotencyRequestHash?: string;
};

interface OrderFilter {
  buyerEmail: string;
  status?: OrderStatus;
  paymentStatus?: OrderPaymentStatus;
  createdAt?: { $gte?: Date; $lt?: Date };
  $or?: {
    orderRef?: RegExp;
    batchTitle?: RegExp;
    cropName?: RegExp;
    _id?: Types.ObjectId;
  }[];
}

type BatchOrderSnapshot = Pick<
  Batch,
  | "batchRef"
  | "status"
  | "cropName"
  | "title"
  | "image"
  | "harvestDate"
  | "operatorName"
  | "operatorEmail"
  | "farmName"
  | "pricePerKg"
  | "deliveryCharge"
  | "minOrderKg"
  | "availableKg"
> & { readonly _id: Types.ObjectId };

export interface OrderRouterDependencies {
  readonly orderModel?: typeof OrderModel;
  readonly batchModel?: typeof BatchModel;
  readonly verifyToken?: RequestHandler;
  readonly verifyUser?: RequestHandler;
  readonly now?: () => Date;
  readonly hasIdempotencyIndex?: () => Promise<boolean>;
}

function notFound(): AppError {
  return new AppError(404, "Order not found.", true, { code: "NOT_FOUND" });
}

function conflict(message: string, code = "CONFLICT"): AppError {
  return new AppError(409, message, true, { code });
}

function containsIdempotencyIndex(
  indexes: Awaited<ReturnType<typeof OrderModel.collection.indexes>>,
): boolean {
  return indexes.some((index) => {
    const filter = index.partialFilterExpression as
      | { readonly idempotencyKey?: { readonly $type?: unknown; readonly $gt?: unknown } }
      | undefined;
    return (
      index.unique === true &&
      index.key.buyerEmail === 1 &&
      index.key.idempotencyKey === 1 &&
      filter?.idempotencyKey?.$type === "string" &&
      filter.idempotencyKey.$gt === ""
    );
  });
}

function isDuplicateKeyError(error: unknown): error is Error & {
  readonly code: number;
  readonly keyPattern?: Record<string, unknown>;
} {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === 11000
  );
}

function isOrderReferenceCollision(error: Error & { readonly keyPattern?: Record<string, unknown> }): boolean {
  return error.keyPattern !== undefined && "orderRef" in error.keyPattern;
}

function forwardOrderError(error: unknown, next: Parameters<RequestHandler>[2]): void {
  if (error instanceof AppError) {
    next(error);
    return;
  }
  if (error instanceof MongooseError.ValidationError) {
    next(
      new AppError(400, "One or more order fields are invalid.", true, {
        code: "VALIDATION_ERROR",
        details: Object.keys(error.errors).map((field) => ({
          field,
          issue: "Value failed schema validation.",
        })),
      }),
    );
    return;
  }
  if (error instanceof MongooseError.CastError) {
    next(
      new AppError(400, "One or more order fields are invalid.", true, {
        code: "VALIDATION_ERROR",
      }),
    );
    return;
  }
  if (error instanceof Error && (/^Mongo/.test(error.name) || /^Mongoose/.test(error.name))) {
    next(
      new AppError(503, "Order data is temporarily unavailable.", true, {
        code: "DEPENDENCY_UNAVAILABLE",
      }),
    );
    return;
  }
  next(error);
}

function orderSort(query: OrderListQuery): Record<string, 1 | -1> {
  if (query.sort === "created-asc") return { createdAt: 1, _id: 1 };
  if (query.sort === "harvest-asc") return { harvestDate: 1, _id: 1 };
  return { createdAt: -1, _id: -1 };
}

function orderFilter(query: OrderListQuery, buyerEmail: string): OrderFilter {
  const filter: {
    buyerEmail: string;
    status?: OrderStatus;
    paymentStatus?: OrderPaymentStatus;
    createdAt?: { $gte?: Date; $lt?: Date };
    $or?: Array<{
      orderRef?: RegExp;
      batchTitle?: RegExp;
      cropName?: RegExp;
      _id?: Types.ObjectId;
    }>;
  } = { buyerEmail };
  if (query.status !== undefined) filter.status = query.status;
  if (query.paymentStatus !== undefined) filter.paymentStatus = query.paymentStatus;
  if (query.from !== undefined || query.toExclusive !== undefined) {
    filter.createdAt = {
      ...(query.from === undefined ? {} : { $gte: query.from }),
      ...(query.toExclusive === undefined ? {} : { $lt: query.toExclusive }),
    };
  }
  if (query.search !== undefined) {
    const expression = new RegExp(escapeSearchTerm(query.search), "i");
    const searchFilters: NonNullable<OrderFilter["$or"]> = [
      { orderRef: expression },
      { batchTitle: expression },
      { cropName: expression },
    ];
    if (/^[a-f\d]{24}$/i.test(query.search)) {
      searchFilters.push({ _id: new Types.ObjectId(query.search) });
    }
    filter.$or = searchFilters;
  }
  return filter;
}

function publicOrder(order: OrderRecord): Record<string, unknown> {
  return {
    _id: order._id.toString(),
    orderRef: order.orderRef ?? null,
    batchId: order.batchId.toString(),
    batchRef: order.batchRef ?? null,
    batchTitle: order.batchTitle,
    cropName: order.cropName,
    image: order.image,
    harvestDate: order.harvestDate,
    farmName: order.farmName,
    buyerName: order.buyerName,
    buyerPhone: order.buyerPhone,
    deliveryAddress: order.deliveryAddress,
    deliveryDistrict: order.deliveryDistrict,
    quantityKg: order.quantityKg,
    pricePerKg: order.pricePerKg,
    deliveryCharge: order.deliveryCharge,
    totalAmount: order.totalAmount,
    status: order.status,
    paymentStatus: order.paymentStatus,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

function publicOrderListItem(order: OrderRecord): Record<string, unknown> {
  return {
    _id: order._id.toString(),
    orderRef: order.orderRef ?? null,
    batchId: order.batchId.toString(),
    batchRef: order.batchRef ?? null,
    batchTitle: order.batchTitle,
    cropName: order.cropName,
    image: order.image,
    harvestDate: order.harvestDate,
    farmName: order.farmName,
    quantityKg: order.quantityKg,
    pricePerKg: order.pricePerKg,
    deliveryCharge: order.deliveryCharge,
    totalAmount: order.totalAmount,
    status: order.status,
    paymentStatus: order.paymentStatus,
    latestPayment: null,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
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

function requireBuyer(
  req: Parameters<RequestHandler>[0],
): { readonly email: string; readonly name: string } {
  const user = req.user;
  if (user === undefined) throw new AppError(401, "Authentication required.");
  return { email: user.email.toLowerCase(), name: user.name };
}

function ensureValidOrderRef(order: OrderRecord): void {
  if (order.orderRef === undefined || order.orderRef === "") {
    throw new AppError(503, "Order references are not initialized.", true, {
      code: "ORDER_REFERENCES_NOT_READY",
    });
  }
}

function replayOrder(existing: OrderRecord, requestHash: string): OrderRecord {
  if (existing.idempotencyRequestHash !== requestHash) {
    throw conflict("Idempotency key was already used with a different request body.");
  }
  ensureValidOrderRef(existing);
  return existing;
}

export function createOrderRouter(dependencies: OrderRouterDependencies = {}): Router {
  const router = Router();
  const orderModel = dependencies.orderModel ?? OrderModel;
  const batchModel = dependencies.batchModel ?? BatchModel;
  const tokenMiddleware = dependencies.verifyToken ?? verifyToken;
  const userMiddleware = dependencies.verifyUser ?? verifyUser;
  const now = dependencies.now ?? (() => new Date());
  let idempotencyIndexCheck: Promise<boolean> | undefined;
  const hasIdempotencyIndex =
    dependencies.hasIdempotencyIndex ??
    (() => {
      if (idempotencyIndexCheck === undefined) {
        idempotencyIndexCheck = orderModel.collection
          .indexes()
          .then(containsIdempotencyIndex)
          .catch((error: unknown) => {
            idempotencyIndexCheck = undefined;
            throw error;
          });
      }
      return idempotencyIndexCheck;
    });

  async function requireIdempotencyIndex(): Promise<void> {
    if (!(await hasIdempotencyIndex())) {
      idempotencyIndexCheck = undefined;
      throw new AppError(
        503,
        "Order creation is temporarily unavailable until its idempotency index is ready.",
        true,
        { code: "IDEMPOTENCY_INDEX_NOT_READY" },
      );
    }
  }

  router.post("/", tokenMiddleware, userMiddleware, async (req, res, next) => {
    try {
      const buyer = requireBuyer(req);
      const buyerEmail = buyer.email;
      const input = parseOrderCreateInput(req.body, req.header("Idempotency-Key"));
      await requireIdempotencyIndex();
      const idempotencyFilter = {
        buyerEmail,
        idempotencyKey: input.idempotencyKey,
      };
      const previous = await orderModel
        .findOne(idempotencyFilter)
        .select(
          "_id orderRef batchRef batchId batchTitle cropName image harvestDate farmName buyerName buyerPhone deliveryAddress deliveryDistrict quantityKg pricePerKg deliveryCharge totalAmount status paymentStatus createdAt updatedAt idempotencyRequestHash",
        )
        .lean<OrderRecord | null>()
        .exec();
      if (previous !== null) {
        const order = replayOrder(previous, input.idempotencyRequestHash);
        res.status(200).json({ success: true, data: { order: publicOrder(order) } });
        return;
      }

      const batch = await batchModel
        .findById(input.batchId)
        .select(
          "_id batchRef status cropName title image harvestDate operatorName operatorEmail farmName pricePerKg deliveryCharge minOrderKg availableKg",
        )
        .lean<BatchOrderSnapshot | null>()
        .exec();
      if (batch === null) throw new AppError(404, "Batch not found.", true, { code: "NOT_FOUND" });
      if (batch.status !== "open" || batch.harvestDate.getTime() <= now().getTime()) {
        throw conflict("This batch is no longer available for new orders.", "BATCH_UNAVAILABLE");
      }
      if (input.quantityKg < batch.minOrderKg) {
        throw new AppError(400, "One or more order fields are invalid.", true, {
          code: "VALIDATION_ERROR",
          details: [{ field: "quantityKg", issue: "Must meet the batch minimum order quantity." }],
        });
      }
      if (batch.availableKg <= 0 || input.quantityKg > batch.availableKg) {
        throw conflict("Requested quantity exceeds current available stock.", "INSUFFICIENT_STOCK");
      }

      const createInput = {
        batchId: batch._id,
        ...(batch.batchRef === undefined ? {} : { batchRef: batch.batchRef }),
        batchTitle: batch.title,
        cropName: batch.cropName,
        image: batch.image,
        harvestDate: batch.harvestDate,
        operatorEmail: batch.operatorEmail,
        farmName: batch.farmName,
        buyerName: buyer.name,
        buyerEmail,
        buyerPhone: input.buyerPhone,
        deliveryAddress: input.deliveryAddress,
        deliveryDistrict: input.deliveryDistrict,
        quantityKg: input.quantityKg,
        pricePerKg: batch.pricePerKg,
        deliveryCharge: batch.deliveryCharge,
        status: "pending" as const,
        paymentStatus: "unpaid" as const,
        idempotencyKey: input.idempotencyKey,
        idempotencyRequestHash: input.idempotencyRequestHash,
      };

      let created: OrderDocument;
      for (let attempt = 0; ; attempt += 1) {
        try {
          created = await orderModel.create(createInput);
          break;
        } catch (error) {
          if (!isDuplicateKeyError(error)) throw error;

          const concurrent = await orderModel
            .findOne(idempotencyFilter)
            .select(
              "_id orderRef batchRef batchId batchTitle cropName image harvestDate farmName buyerName buyerPhone deliveryAddress deliveryDistrict quantityKg pricePerKg deliveryCharge totalAmount status paymentStatus createdAt updatedAt idempotencyRequestHash",
            )
            .lean<OrderRecord | null>()
            .exec();
          if (concurrent !== null) {
            const order = replayOrder(concurrent, input.idempotencyRequestHash);
            res.status(200).json({ success: true, data: { order: publicOrder(order) } });
            return;
          }
          if (attempt < 2 && isOrderReferenceCollision(error)) continue;
          throw conflict("Order could not be created because of a conflicting request.");
        }
      }

      ensureValidOrderRef(created);
      res.status(201).json({
        success: true,
        data: { order: publicOrder(created) },
      });
    } catch (error) {
      forwardOrderError(error, next);
    }
  });

  router.get("/my", tokenMiddleware, userMiddleware, async (req, res, next) => {
    try {
      const buyerEmail = requireBuyer(req).email;
      const query = parseOrderListQuery(req.query as Readonly<Record<string, unknown>>);
      const filter = orderFilter(query, buyerEmail);
      const projection =
        "_id orderRef batchRef batchId batchTitle cropName image harvestDate farmName quantityKg pricePerKg deliveryCharge totalAmount status paymentStatus createdAt updatedAt";
      const [orders, total] = await Promise.all([
        orderModel
          .find(filter)
          .select(projection)
          .sort(orderSort(query))
          .skip(query.skip)
          .limit(query.limit)
          .lean<OrderRecord[]>()
          .exec(),
        orderModel.countDocuments(filter).exec(),
      ]);

      res.status(200).json({
        success: true,
        data: {
          items: orders.map(publicOrderListItem),
          pagination: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
          },
        },
      });
    } catch (error) {
      forwardOrderError(error, next);
    }
  });

  router.get("/:id", tokenMiddleware, userMiddleware, async (req, res, next) => {
    try {
      const id = parseOrderId(req.params.id);
      const buyerEmail = requireBuyer(req).email;
      const order = await orderModel
        .findOne({ _id: id, buyerEmail })
        .select(
          "_id orderRef batchRef batchId batchTitle cropName image harvestDate farmName buyerName buyerEmail buyerPhone deliveryAddress deliveryDistrict quantityKg pricePerKg deliveryCharge totalAmount status paymentStatus createdAt updatedAt",
        )
        .lean<OrderRecord | null>()
        .exec();
      if (order === null) throw notFound();

      res.status(200).json({
        success: true,
        data: { order: publicOrder(order), payments: [] },
      });
    } catch (error) {
      forwardOrderError(error, next);
    }
  });

  return router;
}
