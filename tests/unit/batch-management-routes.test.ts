import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express, { type RequestHandler } from "express";
import type { AddressInfo } from "node:net";
import { Types, type ClientSession } from "mongoose";
import { errorHandler } from "../../src/middlewares/errorHandler";
import { notFound } from "../../src/middlewares/notFound";
import {
  createBatchManagementRouter,
  createOperatorBatchRouter,
  type BatchManagementRouterDependencies,
} from "../../src/modules/batches/batch-management.routes";
import { generateBatchRef } from "../../src/modules/batches/batch-ref";
import { BatchModel, type Batch } from "../../src/modules/batches/batch.model";
import { CropModel, type Crop } from "../../src/modules/crops/crop.model";
import { OrderModel, type Order } from "../../src/modules/orders/order.model";
import { PaymentModel, type Payment } from "../../src/modules/payments/payment.model";
import { UserModel, type User } from "../../src/modules/users/user.model";
import { AppError } from "../../src/utils/AppError";
import type { UserRole } from "../../src/types/enums";

type MemoryBatch = Batch & { _id: Types.ObjectId; __v: number };
type MemoryCrop = Crop & { _id: Types.ObjectId; __v: number };
type MemoryUser = User & { _id: Types.ObjectId };
type MemoryOrder = Order & { _id: Types.ObjectId; orderRef: string };
type MemoryPayment = Payment & {
  _id: Types.ObjectId;
  orderId: Types.ObjectId;
  createdAt: Date;
};

function matchesFilter(document: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$or") {
      return (condition as Array<Record<string, unknown>>).some((entry) =>
        matchesFilter(document, entry),
      );
    }
    if (key === "$and") {
      return (condition as Array<Record<string, unknown>>).every((entry) =>
        matchesFilter(document, entry),
      );
    }
    const actual = document[key];
    if (condition instanceof RegExp) return condition.test(String(actual ?? ""));
    if (condition instanceof Types.ObjectId) {
      return actual instanceof Types.ObjectId && actual.equals(condition);
    }
    if (condition instanceof Date) {
      return actual instanceof Date && actual.getTime() === condition.getTime();
    }
    if (typeof condition === "object" && condition !== null) {
      const operators = condition as Record<string, unknown>;
      if ("$in" in operators) {
        return (operators.$in as unknown[]).includes(actual);
      }
      if ("$gte" in operators && !(actual instanceof Date && operators.$gte instanceof Date && actual >= operators.$gte)) {
        return false;
      }
      if ("$lte" in operators && !(actual instanceof Date && operators.$lte instanceof Date && actual <= operators.$lte)) {
        return false;
      }
      if ("$exists" in operators && (actual !== undefined) !== operators.$exists) {
        return false;
      }
      if ("$ne" in operators && actual === operators.$ne) return false;
      return true;
    }
    return actual === condition;
  });
}

class TestQuery<T> {
  private sorter: Record<string, 1 | -1> | undefined;
  private offset = 0;
  private count: number | undefined;

  constructor(private readonly run: () => T | Promise<T>) {}

  select(): this { return this; }
  session(): this { return this; }
  lean(): this { return this; }

  sort(value: Record<string, 1 | -1>): this {
    this.sorter = value;
    return this;
  }

  skip(value: number): this {
    this.offset = value;
    return this;
  }

  limit(value: number): this {
    this.count = value;
    return this;
  }

  async exec(): Promise<T> {
    const value = await this.run();
    if (!Array.isArray(value)) return value;
    const items = [...value] as Array<Record<string, unknown>>;
    if (this.sorter !== undefined) {
      const [field, direction] = Object.entries(this.sorter)[0]!;
      items.sort((left, right) => {
        const a = left[field];
        const b = right[field];
        const compared =
          a instanceof Date && b instanceof Date
            ? a.getTime() - b.getTime()
            : String(a ?? "").localeCompare(String(b ?? ""));
        return compared * direction;
      });
    }
    return items.slice(this.offset, this.count === undefined ? undefined : this.offset + this.count) as T;
  }
}

function makeBatch(overrides: Partial<MemoryBatch> = {}): MemoryBatch {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    _id: new Types.ObjectId(),
    __v: 0,
    batchRef: generateBatchRef(now),
    cropId: new Types.ObjectId(),
    cropName: "Mango",
    category: "Fruit",
    title: "Summer mango harvest",
    description: "Harvest description",
    image: "https://images.example.test/batch.webp",
    district: "Rajshahi",
    harvestDate: new Date("2099-06-15T00:00:00.000Z"),
    totalKg: 500,
    availableKg: 500,
    pricePerKg: 120,
    minOrderKg: 5,
    deliveryCharge: 80,
    status: "open",
    operatorName: "Operator",
    operatorEmail: "operator@example.test",
    farmName: "Operator Farm",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeCrop(overrides: Partial<MemoryCrop> = {}): MemoryCrop {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    _id: new Types.ObjectId(),
    __v: 0,
    name: "Himsagar Mango",
    category: "Fruit",
    image: "https://images.example.test/crop.webp",
    season: "Summer",
    description: "Crop description",
    isActive: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeUser(overrides: Partial<MemoryUser> = {}): MemoryUser {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    _id: new Types.ObjectId(),
    name: "Operator Name",
    email: "operator@example.test",
    emailVerified: true,
    role: "operator",
    farmName: "Operator Farm",
    isVerified: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeOrder(batchId: Types.ObjectId, overrides: Partial<MemoryOrder> = {}): MemoryOrder {
  const now = new Date("2026-01-02T00:00:00.000Z");
  return {
    _id: new Types.ObjectId(),
    orderRef: "KH-ORD-2026-AAAAAAAAAA",
    batchId,
    batchTitle: "Harvest",
    cropName: "Mango",
    image: "https://images.example.test/batch.webp",
    harvestDate: new Date("2027-06-15T00:00:00.000Z"),
    operatorEmail: "operator@example.test",
    farmName: "Operator Farm",
    buyerName: "Buyer Name",
    buyerEmail: "buyer@example.test",
    buyerPhone: "01712345678",
    deliveryAddress: "Dhaka address",
    deliveryDistrict: "Dhaka",
    quantityKg: 10,
    pricePerKg: 120,
    deliveryCharge: 80,
    totalAmount: 1_280,
    status: "confirmed",
    paymentStatus: "paid",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeSession(): ClientSession {
  return {
    withTransaction: async (callback: () => Promise<void>) => callback(),
    endSession: async () => undefined,
  } as unknown as ClientSession;
}

function authMiddleware(): RequestHandler {
  return (req, _res, next) => {
    const token = req.header("authorization");
    const identities: Record<string, { role: UserRole; verified: boolean; email: string }> = {
      "Bearer operator": { role: "operator", verified: true, email: "operator@example.test" },
      "Bearer unverified": { role: "operator", verified: false, email: "operator@example.test" },
      "Bearer other-operator": { role: "operator", verified: true, email: "other@example.test" },
      "Bearer buyer": { role: "user", verified: true, email: "buyer@example.test" },
      "Bearer admin": { role: "admin", verified: true, email: "admin@example.test" },
    };
    const identity = token === undefined ? undefined : identities[token];
    if (identity === undefined) {
      next(new AppError(401, "Authentication required."));
      return;
    }
    req.user = {
      _id: operatorUser._id,
      email: identity.email,
      name: "Operator Name",
      role: identity.role,
      isVerified: identity.verified,
    };
    next();
  };
}

const operatorUser = makeUser();
const IMAGE_ORIGIN = "https://images.example.test";

function createMemoryModels(options: {
  readonly batches?: MemoryBatch[];
  readonly crop?: MemoryCrop;
  readonly crops?: MemoryCrop[];
  readonly orders?: MemoryOrder[];
  readonly payments?: MemoryPayment[];
  readonly aggregate?: Record<string, unknown>;
} = {}) {
  const batches = [...(options.batches ?? [])];
  const crops = options.crops ?? [options.crop ?? makeCrop()];
  const crop = crops[0]!;
  let batchCreateInput: Record<string, unknown> | undefined;
  let cropLockCount = 0;
  let orderFindCount = 0;

  const batchModel = {
    db: { startSession: async () => makeSession() },
    find(filter: Record<string, unknown>) {
      return new TestQuery(() =>
        batches.filter((batch) =>
          matchesFilter(batch as unknown as Record<string, unknown>, filter),
        ),
      );
    },
    findById(id: Types.ObjectId) {
      return new TestQuery(() => batches.find((batch) => batch._id.equals(id)) ?? null);
    },
    countDocuments(filter: Record<string, unknown>) {
      return new TestQuery(async () => (await this.find(filter).exec()).length);
    },
    async create(docs: Array<Record<string, unknown>>) {
      batchCreateInput = docs[0];
      const now = new Date();
      const created = makeBatch({
        ...docs[0],
        _id: new Types.ObjectId(),
        __v: 0,
        batchRef: generateBatchRef(),
        createdAt: now,
        updatedAt: now,
      } as Partial<MemoryBatch>);
      batches.push(created);
      return [created];
    },
    findOneAndUpdate(
      filter: Record<string, unknown>,
      update: { $set?: Record<string, unknown>; $inc?: Record<string, number> },
    ) {
      return new TestQuery(() => {
        const batch = batches.find((item) =>
          matchesFilter(item as unknown as Record<string, unknown>, filter),
        );
        if (batch === undefined) return null;
        Object.assign(batch, update.$set);
        for (const [key, increment] of Object.entries(update.$inc ?? {})) {
          (batch as unknown as Record<string, number>)[key] =
            ((batch as unknown as Record<string, number>)[key] ?? 0) + increment;
        }
        return batch;
      });
    },
    deleteOne(filter: Record<string, unknown>) {
      return new TestQuery(() => {
        const index = batches.findIndex((batch) =>
          matchesFilter(batch as unknown as Record<string, unknown>, filter),
        );
        if (index < 0) return { deletedCount: 0 };
        batches.splice(index, 1);
        return { deletedCount: 1 };
      });
    },
    updateOne(filter: Record<string, unknown>, update: { $inc: Record<string, number> }) {
      return new TestQuery(() => {
        const batch = batches.find((item) =>
          matchesFilter(item as unknown as Record<string, unknown>, filter),
        );
        if (batch === undefined) return { matchedCount: 0 };
        for (const [key, increment] of Object.entries(update.$inc)) {
          (batch as unknown as Record<string, number>)[key] =
            ((batch as unknown as Record<string, number>)[key] ?? 0) + increment;
        }
        return { matchedCount: 1 };
      });
    },
  };

  const cropModel = {
    findById(id: Types.ObjectId) {
      return new TestQuery(() => crops.find((item) => item._id.equals(id)) ?? null);
    },
    updateOne(filter: { _id: Types.ObjectId; isActive: boolean }) {
      return new TestQuery(() => {
        const target = crops.find((item) => item._id.equals(filter._id));
        if (target === undefined || !target.isActive) return { matchedCount: 0 };
        target.__v += 1;
        cropLockCount += 1;
        return { matchedCount: 1 };
      });
    },
  };

  const userModel = {
    findById(id: Types.ObjectId) {
      return new TestQuery(() => (operatorUser._id.equals(id) ? operatorUser : null));
    },
  };

  const orderDocs = [...(options.orders ?? [])];
  const orderModel = {
    find(filter: Record<string, unknown>) {
      orderFindCount += 1;
      return new TestQuery(() =>
        orderDocs.filter((order) =>
          matchesFilter(order as unknown as Record<string, unknown>, filter),
        ),
      );
    },
    countDocuments(filter: Record<string, unknown>) {
      return new TestQuery(async () => (await this.find(filter).exec()).length);
    },
    aggregate() {
      return new TestQuery(() => [
        {
          _id: null,
          totalOrders: options.aggregate?.totalOrders ?? orderDocs.length,
          activeOrders: options.aggregate?.activeOrders ?? orderDocs.length,
          excludedOrders: options.aggregate?.excludedOrders ?? 0,
          unpaidPendingKg: options.aggregate?.unpaidPendingKg ?? 0,
          grossSuccessfulPaymentsBdt: options.aggregate?.grossSuccessfulPaymentsBdt ?? 0,
          refundedBdt: options.aggregate?.refundedBdt ?? 0,
          refundPendingBdt: options.aggregate?.refundPendingBdt ?? 0,
          duplicateCaptureRefundPendingBdt: options.aggregate?.duplicateCaptureRefundPendingBdt ?? 0,
          duplicateCaptureExposureBdt: options.aggregate?.duplicateCaptureExposureBdt ?? 0,
          unreconciledCount: options.aggregate?.unreconciledCount ?? 0,
        },
      ]);
    },
    updateMany(filter: Record<string, unknown>, update: { $set: Partial<MemoryOrder> }) {
      return new TestQuery(() => {
        let modifiedCount = 0;
        for (const order of orderDocs) {
          if (!matchesFilter(order as unknown as Record<string, unknown>, filter)) continue;
          Object.assign(order, update.$set);
          modifiedCount += 1;
        }
        return { modifiedCount };
      });
    },
  };

  const paymentModel = {
    collection: { collectionName: "payments" },
    find(filter: { orderId: { $in: Types.ObjectId[] } }) {
      const wanted = new Set(filter.orderId.$in.map((id) => id.toString()));
      return new TestQuery(() =>
        (options.payments ?? []).filter((payment) => wanted.has(payment.orderId.toString())),
      );
    },
  };

  return {
    batches,
    crop,
    crops,
    orderDocs,
    get batchCreateInput() { return batchCreateInput; },
    get cropLockCount() { return cropLockCount; },
    get orderFindCount() { return orderFindCount; },
    dependencies: {
      batchModel: batchModel as unknown as typeof BatchModel,
      cropModel: cropModel as unknown as typeof CropModel,
      userModel: userModel as unknown as typeof UserModel,
      orderModel: orderModel as unknown as typeof OrderModel,
      paymentModel: paymentModel as unknown as typeof PaymentModel,
      verifyToken: authMiddleware(),
      imageAllowedOrigins: [IMAGE_ORIGIN],
      startSession: async () => makeSession(),
    } satisfies BatchManagementRouterDependencies,
  };
}

function createApp(dependencies: BatchManagementRouterDependencies): express.Express {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/operator/batches",
    createOperatorBatchRouter(dependencies),
  );
  app.use("/api/batches", createBatchManagementRouter(dependencies));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

async function withServer(
  app: express.Express,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

async function request(
  baseUrl: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  options: { token?: string; body?: unknown; ifMatch?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.authorization = options.token;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.ifMatch !== undefined) headers["if-match"] = options.ifMatch;
  return fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

function batchCreateBody(cropId: Types.ObjectId): Record<string, unknown> {
  return {
    cropId: cropId.toString(),
    title: "Summer mango harvest",
    description: "Harvest description",
    image: `${IMAGE_ORIGIN}/batch.webp`,
    district: "Rajshahi",
    harvestDate: "2099-06-15T00:00:00.000Z",
    totalKg: 500,
    pricePerKg: 120,
    minOrderKg: 5,
    deliveryCharge: 80,
  };
}

test("batch creation is verified-operator-only and derives protected fields from database records", async () => {
  const models = createMemoryModels();
  await withServer(createApp(models.dependencies), async (baseUrl) => {
    const missing = await request(baseUrl, "POST", "/api/batches", {
      body: batchCreateBody(models.crop._id),
    });
    assert.equal(missing.status, 401);

    const buyer = await request(baseUrl, "POST", "/api/batches", {
      token: "Bearer buyer",
      body: batchCreateBody(models.crop._id),
    });
    assert.equal(buyer.status, 403);

    const unverified = await request(baseUrl, "POST", "/api/batches", {
      token: "Bearer unverified",
      body: batchCreateBody(models.crop._id),
    });
    assert.equal(unverified.status, 403);

    const created = await request(baseUrl, "POST", "/api/batches", {
      token: "Bearer operator",
      body: { ...batchCreateBody(models.crop._id), operatorEmail: "attacker@example.test" },
    });
    assert.equal(created.status, 400);
    assert.equal((await created.json() as { code: string }).code, "VALIDATION_ERROR");

    const success = await request(baseUrl, "POST", "/api/batches", {
      token: "Bearer operator",
      body: batchCreateBody(models.crop._id),
    });
    assert.equal(success.status, 201);
    const body = await success.json() as {
      data: { batch: Record<string, unknown> };
    };
    assert.equal(body.data.batch.operatorName, "Operator Name");
    assert.equal(body.data.batch.operatorEmail, undefined);
    assert.equal(body.data.batch.farmName, "Operator Farm");
    assert.equal(body.data.batch.status, "open");
    assert.equal(body.data.batch.availableKg, 500);
    assert.match(String(body.data.batch.batchRef), /^KH-B-\d{4}-[A-Z2-7]{10}$/);
    assert.equal(models.batchCreateInput?.operatorEmail, "operator@example.test");
    assert.equal(models.batchCreateInput?.availableKg, 500);
    assert.equal(models.cropLockCount, 1);
  });
});

test("batch creation and crop reassignment require active crops and use the Crop version lock", async () => {
  const inactive = makeCrop({ isActive: false });
  const inactiveModels = createMemoryModels({ crop: inactive });
  await withServer(createApp(inactiveModels.dependencies), async (baseUrl) => {
    const response = await request(baseUrl, "POST", "/api/batches", {
      token: "Bearer operator",
      body: batchCreateBody(inactive._id),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json() as { code: string }).code, "CROP_NOT_ACTIVE");
    assert.equal(inactiveModels.batches.length, 0);
    assert.equal(inactiveModels.cropLockCount, 0);
  });

  const originalCrop = makeCrop();
  const reassignedCrop = makeCrop({ _id: new Types.ObjectId(), name: "Guava", category: "Fruit" });
  const batch = makeBatch({ cropId: originalCrop._id });
  const models = createMemoryModels({
    batches: [batch],
    crops: [originalCrop, reassignedCrop],
  });
  await withServer(createApp(models.dependencies), async (baseUrl) => {
    const response = await request(
      baseUrl,
      "PATCH",
      `/api/batches/${batch._id.toString()}`,
      {
        token: "Bearer operator",
        ifMatch: `"${batch.updatedAt.toISOString()}"`,
        body: { cropId: reassignedCrop._id.toString() },
      },
    );
    assert.equal(response.status, 200);
    const body = await response.json() as { data: { batch: Record<string, unknown> } };
    assert.equal(body.data.batch.cropId, reassignedCrop._id.toString());
    assert.equal(body.data.batch.cropName, "Guava");
    assert.equal(models.cropLockCount, 1);
  });
});

test("batch image policy fails closed and owner batch listings do not expose operator email", async () => {
  const models = createMemoryModels({
    batches: [
      makeBatch(),
      makeBatch({ _id: new Types.ObjectId(), operatorEmail: "other@example.test" }),
    ],
  });
  const noImagePolicy = {
    ...models.dependencies,
    imageAllowedOrigins: [],
  };
  await withServer(createApp(noImagePolicy), async (baseUrl) => {
    const imageBlocked = await request(baseUrl, "POST", "/api/batches", {
      token: "Bearer operator",
      body: batchCreateBody(models.crop._id),
    });
    assert.equal(imageBlocked.status, 503);
    assert.equal((await imageBlocked.json() as { code: string }).code, "IMAGE_POLICY_NOT_CONFIGURED");

    const list = await request(baseUrl, "GET", "/api/operator/batches", {
      token: "Bearer operator",
    });
    assert.equal(list.status, 200);
    const body = await list.json() as { data: { items: Array<Record<string, unknown>> } };
    assert.equal(body.data.items.length, 1);
    assert.equal("operatorEmail" in body.data.items[0]!, false);
    assert.equal(body.data.items[0]?.soldKg, 0);
  });
});

test("operator batch-order endpoint checks ownership before PII queries and limits response fields", async () => {
  const batch = makeBatch({ totalKg: 100, availableKg: 90 });
  const order = makeOrder(batch._id);
  const attempt = {
    _id: new Types.ObjectId(),
    orderId: order._id,
    status: "succeeded",
    paymentMethodType: "card",
    stripePaymentIntentId: "pi_private",
    createdAt: new Date("2026-01-02T00:00:00.000Z"),
  } as MemoryPayment;
  const models = createMemoryModels({ batches: [batch], orders: [order], payments: [attempt] });
  await withServer(createApp(models.dependencies), async (baseUrl) => {
    const forbidden = await request(
      baseUrl,
      "GET",
      `/api/batches/${batch._id.toString()}/orders`,
      { token: "Bearer other-operator" },
    );
    assert.equal(forbidden.status, 403);
    assert.equal(models.orderFindCount, 0);

    const allowed = await request(
      baseUrl,
      "GET",
      `/api/batches/${batch._id.toString()}/orders?limit=6`,
      { token: "Bearer operator" },
    );
    assert.equal(allowed.status, 200);
    const body = await allowed.json() as {
      data: { summary: Record<string, number>; items: Array<Record<string, unknown>>; pagination: Record<string, number> };
    };
    assert.equal(body.data.items.length, 1);
    assert.equal(body.data.summary.soldKg, 10);
    assert.equal(body.data.summary.availableKg, 90);
    assert.equal(body.data.summary.totalRefundPendingBdt, 0);
    assert.equal(body.data.pagination.limit, 6);
    assert.equal(body.data.items[0]?.buyerEmail, "buyer@example.test");
    assert.equal(body.data.items[0]?.orderRef, "KH-ORD-2026-AAAAAAAAAA");
    assert.equal(
      JSON.stringify(body.data.items[0]).includes("pi_private"),
      false,
    );
    assert.equal("operatorEmail" in body.data.items[0]!, false);
  });
});

test("operator order revenue fails closed when paid orders lack canonical payment links", async () => {
  const batch = makeBatch();
  const order = makeOrder(batch._id);
  const models = createMemoryModels({
    batches: [batch],
    orders: [order],
    aggregate: { unreconciledCount: 1 },
  });
  await withServer(createApp(models.dependencies), async (baseUrl) => {
    const response = await request(
      baseUrl,
      "GET",
      `/api/batches/${batch._id.toString()}/orders`,
      { token: "Bearer operator" },
    );
    assert.equal(response.status, 503);
    assert.equal(
      (await response.json() as { code: string }).code,
      "REVENUE_RECONCILIATION_REQUIRED",
    );
  });
});

test("batch edits require If-Match, preserve sold quantity, and reject stale versions", async () => {
  const batch = makeBatch({ totalKg: 100, availableKg: 90 });
  const models = createMemoryModels({ batches: [batch] });
  await withServer(createApp(models.dependencies), async (baseUrl) => {
    const missingHeader = await request(
      baseUrl,
      "PATCH",
      `/api/batches/${batch._id.toString()}`,
      { token: "Bearer operator", body: { title: "Updated harvest" } },
    );
    assert.equal(missingHeader.status, 428);

    const stale = await request(
      baseUrl,
      "PATCH",
      `/api/batches/${batch._id.toString()}`,
      {
        token: "Bearer operator",
        ifMatch: `"${new Date(batch.updatedAt.getTime() - 1).toISOString()}"`,
        body: { title: "Updated harvest" },
      },
    );
    assert.equal(stale.status, 409);
    assert.equal((await stale.json() as { code: string }).code, "STALE_UPDATE");

    const belowSold = await request(
      baseUrl,
      "PATCH",
      `/api/batches/${batch._id.toString()}`,
      {
        token: "Bearer operator",
        ifMatch: `"${batch.updatedAt.toISOString()}"`,
        body: { totalKg: 5 },
      },
    );
    assert.equal(belowSold.status, 409);
    assert.equal((await belowSold.json() as { code: string }).code, "CAPACITY_BELOW_SOLD");

    const updated = await request(
      baseUrl,
      "PATCH",
      `/api/batches/${batch._id.toString()}`,
      {
        token: "Bearer operator",
        ifMatch: `"${batch.updatedAt.toISOString()}"`,
        body: { totalKg: 120 },
      },
    );
    assert.equal(updated.status, 200);
    const body = await updated.json() as { data: { batch: Record<string, unknown> } };
    assert.equal(body.data.batch.totalKg, 120);
    assert.equal(body.data.batch.availableKg, 110);
    assert.equal(body.data.batch.soldKg, 10);
  });
});

test("batch lifecycle only permits documented transitions and preserves paid payment history", async () => {
  const batch = makeBatch();
  const paid = makeOrder(batch._id, { status: "confirmed", paymentStatus: "paid" });
  const unpaid = makeOrder(batch._id, {
    status: "pending",
    paymentStatus: "unpaid",
    buyerEmail: "unpaid@example.test",
  });
  const failed = makeOrder(batch._id, {
    status: "failed",
    paymentStatus: "unpaid",
    buyerEmail: "failed@example.test",
  });
  const models = createMemoryModels({ batches: [batch], orders: [paid, unpaid, failed] });
  await withServer(createApp(models.dependencies), async (baseUrl) => {
    const cancelled = await request(
      baseUrl,
      "PATCH",
      `/api/batches/${batch._id.toString()}/status`,
      { token: "Bearer operator", body: { status: "cancelled" } },
    );
    assert.equal(cancelled.status, 200);
    const body = await cancelled.json() as {
      data: { batch: Record<string, unknown>; affectedOrders: number };
    };
    assert.equal(body.data.batch.status, "cancelled");
    assert.equal(body.data.affectedOrders, 2);
    assert.equal(paid.status, "cancelled");
    assert.equal(paid.paymentStatus, "refund_pending");
    assert.equal(unpaid.status, "cancelled");
    assert.equal(unpaid.paymentStatus, "unpaid");
    assert.equal(failed.status, "failed");
    assert.equal(models.batches[0]?.availableKg, 500);

    const invalid = await request(
      baseUrl,
      "PATCH",
      `/api/batches/${batch._id.toString()}/status`,
      { token: "Bearer operator", body: { status: "delivered" } },
    );
    assert.equal(invalid.status, 409);
    assert.equal((await invalid.json() as { code: string }).code, "INVALID_TRANSITION");
  });
});

test("batch deletion is blocked by any historical order and never cascades", async () => {
  const batch = makeBatch();
  const failedOrder = makeOrder(batch._id, { status: "failed", paymentStatus: "unpaid" });
  const models = createMemoryModels({ batches: [batch], orders: [failedOrder] });
  await withServer(createApp(models.dependencies), async (baseUrl) => {
    const blocked = await request(baseUrl, "DELETE", `/api/batches/${batch._id.toString()}`, {
      token: "Bearer operator",
    });
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json() as { code: string }).code, "CONFLICT");
    assert.equal(models.batches.length, 1);
    assert.equal(models.orderDocs.length, 1);

    models.orderDocs.splice(0, 1);
    const deleted = await request(baseUrl, "DELETE", `/api/batches/${batch._id.toString()}`, {
      token: "Bearer operator",
    });
    assert.equal(deleted.status, 204);
    assert.equal(models.batches.length, 0);
  });
});
