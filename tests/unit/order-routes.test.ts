import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import express, { type RequestHandler } from "express";
import type { AddressInfo } from "node:net";
import { Types } from "mongoose";
import { BatchModel, type Batch } from "../../src/modules/batches/batch.model";
import { createOrderRouter } from "../../src/modules/orders/order.routes";
import { OrderModel, type Order, type OrderDocument } from "../../src/modules/orders/order.model";
import { errorHandler } from "../../src/middlewares/errorHandler";
import { notFound } from "../../src/middlewares/notFound";
import { generateBatchRef } from "../../src/modules/batches/batch-ref";
import type { UserRole } from "../../src/types/enums";

type TestIdentity = { readonly role: UserRole; readonly email: string; readonly name: string };
type MemoryBatch = Batch & { readonly _id: Types.ObjectId };

class TestQuery<T> {
  private sorter: Record<string, 1 | -1> | undefined;
  private offset = 0;
  private count: number | undefined;

  constructor(private readonly run: () => T | Promise<T>) {}

  select(): this { return this; }
  lean(): this { return this; }
  sort(value: Record<string, 1 | -1>): this { this.sorter = value; return this; }
  skip(value: number): this { this.offset = value; return this; }
  limit(value: number): this { this.count = value; return this; }

  async exec(): Promise<T> {
    const value = await this.run();
    if (!Array.isArray(value)) return value;
    const items = [...value] as Array<Record<string, unknown>>;
    if (this.sorter !== undefined) {
      const entries = Object.entries(this.sorter);
      items.sort((left, right) => {
        for (const [field, direction] of entries) {
          const a = left[field];
          const b = right[field];
          const comparison =
            a instanceof Date && b instanceof Date
              ? a.getTime() - b.getTime()
              : String(a ?? "").localeCompare(String(b ?? ""));
          if (comparison !== 0) return comparison * direction;
        }
        return 0;
      });
    }
    return items.slice(this.offset, this.count === undefined ? undefined : this.offset + this.count) as T;
  }
}

function matches(document: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$or") {
      return (condition as Array<Record<string, unknown>>).some((entry) => matches(document, entry));
    }
    const actual = document[key];
    if (condition instanceof RegExp) return condition.test(String(actual ?? ""));
    if (condition instanceof Types.ObjectId) {
      return actual instanceof Types.ObjectId && actual.equals(condition);
    }
    if (typeof condition === "object" && condition !== null && !(condition instanceof Date)) {
      const operators = condition as Record<string, unknown>;
      if ("$gte" in operators && !(actual instanceof Date && operators.$gte instanceof Date && actual >= operators.$gte)) {
        return false;
      }
      if ("$lt" in operators && !(actual instanceof Date && operators.$lt instanceof Date && actual < operators.$lt)) {
        return false;
      }
      return true;
    }
    return actual === condition;
  });
}

function makeBatch(overrides: Partial<MemoryBatch> = {}): MemoryBatch {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    _id: new Types.ObjectId(),
    batchRef: generateBatchRef(now),
    cropId: new Types.ObjectId(),
    cropName: "Himsagar Mango",
    category: "Fruit",
    title: "Summer mango harvest",
    description: "Harvest description",
    image: "https://images.example.test/batch.webp",
    district: "Rajshahi",
    harvestDate: new Date("2027-06-15T00:00:00.000Z"),
    totalKg: 20,
    availableKg: 20,
    pricePerKg: 120,
    minOrderKg: 5,
    deliveryCharge: 80,
    status: "open",
    operatorName: "Operator",
    operatorEmail: "operator@example.test",
    farmName: "Mango Farm",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeOrderModel(batchOrders: OrderDocument[]) {
  return {
    findOne(filter: Record<string, unknown>) {
      return new TestQuery(() =>
        batchOrders.find((order) => matches(order as unknown as Record<string, unknown>, filter)) ?? null,
      );
    },
    find(filter: Record<string, unknown>) {
      return new TestQuery(() =>
        batchOrders.filter((order) => matches(order as unknown as Record<string, unknown>, filter)),
      );
    },
    countDocuments(filter: Record<string, unknown>) {
      return { exec: async () => batchOrders.filter((order) => matches(order as unknown as Record<string, unknown>, filter)).length };
    },
    async create(input: Partial<Order>) {
      if (
        batchOrders.some(
          (order) =>
            order.buyerEmail === input.buyerEmail &&
            order.idempotencyKey === input.idempotencyKey,
        )
      ) {
        const duplicate = new Error("duplicate key") as Error & { code: number; keyPattern: Record<string, number> };
        duplicate.code = 11000;
        duplicate.keyPattern = { buyerEmail: 1, idempotencyKey: 1 };
        throw duplicate;
      }
      const order = new OrderModel(input);
      await order.validate();
      order.createdAt = new Date("2026-01-01T00:00:00.000Z");
      order.updatedAt = order.createdAt;
      batchOrders.push(order);
      return order;
    },
  };
}

function testIdentity(identity: TestIdentity | undefined): RequestHandler {
  return (req, _res, next) => {
    if (identity !== undefined) {
      req.user = {
        _id: new Types.ObjectId(),
        email: identity.email,
        name: identity.name,
        role: identity.role,
        isVerified: true,
      };
    }
    next();
  };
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

function testApp(
  batchOrders: OrderDocument[],
  batch: MemoryBatch | null,
  identity: TestIdentity | undefined,
  orderModel = makeOrderModel(batchOrders),
  hasIdempotencyIndex: () => Promise<boolean> = async () => true,
): express.Express {
  const batchModel = {
    findById(id: Types.ObjectId) {
      return new TestQuery(() => (batch !== null && batch._id.equals(id) ? batch : null));
    },
  };
  const app = express();
  app.use(express.json());
  app.use(
    "/api/orders",
    createOrderRouter({
      orderModel: orderModel as unknown as typeof OrderModel,
      batchModel: batchModel as unknown as typeof BatchModel,
      verifyToken: testIdentity(identity),
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      hasIdempotencyIndex,
    }),
  );
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

function orderBody(batch: MemoryBatch, overrides: Record<string, unknown> = {}) {
  return {
    batchId: batch._id.toHexString(),
    quantityKg: 5,
    buyerPhone: "01712345678",
    deliveryAddress: "12 Example Road",
    deliveryDistrict: "Dhaka",
    ...overrides,
  };
}

async function addStoredOrder(
  orders: OrderDocument[],
  batch: MemoryBatch,
  overrides: Partial<Order>,
): Promise<OrderDocument> {
  const order = new OrderModel({
    batchId: batch._id,
    batchRef: batch.batchRef,
    batchTitle: batch.title,
    cropName: batch.cropName,
    image: batch.image,
    harvestDate: batch.harvestDate,
    operatorEmail: batch.operatorEmail,
    farmName: batch.farmName,
    buyerName: "Buyer",
    buyerEmail: "buyer@example.test",
    buyerPhone: "01712345678",
    deliveryAddress: "12 Example Road",
    deliveryDistrict: "Dhaka",
    quantityKg: 5,
    pricePerKg: batch.pricePerKg,
    deliveryCharge: batch.deliveryCharge,
    ...overrides,
  });
  await order.validate();
  order.createdAt = overrides.createdAt ?? new Date("2026-01-01T00:00:00.000Z");
  order.updatedAt = order.createdAt;
  orders.push(order);
  return order;
}

test("order routes require a buyer and reject operators and admins", async () => {
  const batch = makeBatch();
  const orderId = new Types.ObjectId().toHexString();
  for (const [identity, expectedStatus] of [
    [undefined, 401],
    [{ role: "operator", email: "operator@example.test", name: "Operator" }, 403],
    [{ role: "admin", email: "admin@example.test", name: "Admin" }, 403],
  ] as const) {
    await withServer(testApp([], batch, identity), async (baseUrl) => {
      const responses = await Promise.all([
        fetch(`${baseUrl}/api/orders/my`),
        fetch(`${baseUrl}/api/orders/${orderId}`),
        fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": randomUUID() },
          body: JSON.stringify(orderBody(batch)),
        }),
      ]);
      assert.deepEqual(responses.map((response) => response.status), [
        expectedStatus,
        expectedStatus,
        expectedStatus,
      ]);
    });
  }
});

test("buyer order search, filters, sorting and pagination stay within the authenticated account", async () => {
  const batch = makeBatch();
  const orders: OrderDocument[] = [];
  const first = await addStoredOrder(orders, batch, {
    batchTitle: "Early Mango",
    createdAt: new Date("2026-01-02T00:00:00.000Z"),
  });
  const second = await addStoredOrder(orders, batch, {
    batchTitle: "Late Guava",
    status: "cancelled",
    paymentStatus: "refund_pending",
    createdAt: new Date("2026-01-03T00:00:00.000Z"),
  });
  await addStoredOrder(orders, batch, {
    buyerEmail: "another@example.test",
    batchTitle: "Private Mango",
    createdAt: new Date("2026-01-04T00:00:00.000Z"),
  });
  const app = testApp(orders, batch, {
    role: "user",
    email: "buyer@example.test",
    name: "Buyer",
  });

  await withServer(app, async (baseUrl) => {
    const filtered = await fetch(
      `${baseUrl}/api/orders/my?search=Guava&status=cancelled&paymentStatus=refund_pending&from=2026-01-03&to=2026-01-03`,
    );
    const filteredBody = (await filtered.json()) as {
      data: { items: Array<{ _id: string }>; pagination: { total: number } };
    };
    assert.equal(filtered.status, 200);
    assert.equal(filteredBody.data.pagination.total, 1);
    assert.equal(filteredBody.data.items[0]?._id, second._id.toString());

    const firstPage = await fetch(`${baseUrl}/api/orders/my?sort=created-desc&page=1&limit=1`);
    const firstPageBody = (await firstPage.json()) as {
      data: { items: Array<{ _id: string }>; pagination: { total: number; totalPages: number } };
    };
    assert.equal(firstPageBody.data.items[0]?._id, second._id.toString());
    assert.equal(firstPageBody.data.pagination.total, 2);
    assert.equal(firstPageBody.data.pagination.totalPages, 2);

    const secondPage = await fetch(`${baseUrl}/api/orders/my?sort=created-desc&page=2&limit=1`);
    const secondPageBody = (await secondPage.json()) as {
      data: { items: Array<{ _id: string }> };
    };
    assert.equal(secondPageBody.data.items[0]?._id, first._id.toString());

    const byId = await fetch(`${baseUrl}/api/orders/my?search=${first._id.toString()}`);
    const byIdBody = (await byId.json()) as { data: { items: Array<{ _id: string }> } };
    assert.deepEqual(byIdBody.data.items.map((item) => item._id), [first._id.toString()]);
  });
});

test("order creation trusts batch and verified buyer data, computes totals and does not reserve stock", async () => {
  const batch = makeBatch();
  const orders: OrderDocument[] = [];
  const identity = { role: "user", email: "buyer@example.test", name: "Verified Buyer" } as const;
  const app = testApp(orders, batch, identity);
  const key = randomUUID();

  await withServer(app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify(orderBody(batch)),
    });
    assert.equal(response.status, 201);
    const body = (await response.json()) as {
      success: boolean;
      data: { order: Record<string, unknown> };
    };
    assert.equal(body.success, true);
    assert.equal(body.data.order.buyerName, "Verified Buyer");
    assert.equal(body.data.order.pricePerKg, 120);
    assert.equal(body.data.order.totalAmount, 680);
    assert.equal(body.data.order.status, "pending");
    assert.equal(body.data.order.paymentStatus, "unpaid");
    assert.equal("payment" in body.data, false);
    assert.equal(orders[0]?.buyerName, "Verified Buyer");
    assert.equal(orders[0]?.buyerEmail, "buyer@example.test");
    assert.equal(orders[0]?.idempotencyKey?.length, 64);
    assert.notEqual(orders[0]?.idempotencyKey, key);
    assert.equal(batch.availableKg, 20);
  });
});

test("idempotent replay returns the original order and body mismatch conflicts", async () => {
  const batch = makeBatch();
  const orders: OrderDocument[] = [];
  const app = testApp(orders, batch, {
    role: "user",
    email: "buyer@example.test",
    name: "Buyer",
  });
  const key = randomUUID();

  await withServer(app, async (baseUrl) => {
    const send = (quantityKg: number) =>
      fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(orderBody(batch, { quantityKg })),
      });

    const first = await send(5);
    const firstBody = (await first.json()) as { data: { order: { _id: string } } };
    const replay = await send(5);
    const replayBody = (await replay.json()) as { data: { order: { _id: string } } };
    assert.equal(first.status, 201);
    assert.equal(replay.status, 200);
    assert.equal(replayBody.data.order._id, firstBody.data.order._id);
    assert.equal(orders.length, 1);

    const mismatch = await send(6);
    assert.equal(mismatch.status, 409);
    const mismatchBody = (await mismatch.json()) as Record<string, unknown>;
    assert.equal(mismatchBody.code, "CONFLICT");
    assert.equal(orders.length, 1);
  });
});

test("buyer list and detail are owner-scoped and omit private identity and payment data", async () => {
  const batch = makeBatch();
  const orders: OrderDocument[] = [];
  const app = testApp(orders, batch, {
    role: "user",
    email: "buyer@example.test",
    name: "Buyer",
  });
  const key = randomUUID();

  await withServer(app, async (baseUrl) => {
    const createdResponse = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(orderBody(batch)),
    });
    const created = (await createdResponse.json()) as { data: { order: { _id: string } } };

    const listResponse = await fetch(`${baseUrl}/api/orders/my?search=Mango&page=1&limit=2`);
    const list = (await listResponse.json()) as {
      data: { items: Array<Record<string, unknown>>; pagination: Record<string, unknown> };
    };
    assert.equal(listResponse.status, 200);
    assert.equal(list.data.items.length, 1);
    assert.equal(list.data.items[0]?.latestPayment, null);
    assert.equal("buyerEmail" in list.data.items[0]!, false);
    assert.equal("operatorEmail" in list.data.items[0]!, false);
    assert.equal(list.data.pagination.total, 1);

    const detailResponse = await fetch(`${baseUrl}/api/orders/${created.data.order._id}`);
    const detail = (await detailResponse.json()) as {
      data: { order: Record<string, unknown>; payments: unknown[] };
    };
    assert.equal(detailResponse.status, 200);
    assert.equal(detail.data.payments.length, 0);
    assert.equal("buyerEmail" in detail.data.order, false);
    assert.equal("operatorEmail" in detail.data.order, false);

    const otherBuyerApp = testApp(orders, batch, {
      role: "user",
      email: "other@example.test",
      name: "Other Buyer",
    });
    await withServer(otherBuyerApp, async (otherBaseUrl) => {
      const notOwned = await fetch(`${otherBaseUrl}/api/orders/${created.data.order._id}`);
      assert.equal(notOwned.status, 404);
    });

    const malformed = await fetch(`${baseUrl}/api/orders/not-an-id`);
    assert.equal(malformed.status, 400);
    const missing = await fetch(`${baseUrl}/api/orders/${new Types.ObjectId().toHexString()}`);
    assert.equal(missing.status, 404);
  });
});

test("order creation rejects invalid batch state, minimum quantity and insufficient stock", async () => {
  const identity = { role: "user", email: "buyer@example.test", name: "Buyer" } as const;
  const checks: Array<{ readonly batch: MemoryBatch; readonly quantity: number; readonly expected: number }> = [
    { batch: makeBatch({ status: "dispatched" }), quantity: 5, expected: 409 },
    { batch: makeBatch({ harvestDate: new Date("2025-01-01T00:00:00.000Z") }), quantity: 5, expected: 409 },
    { batch: makeBatch(), quantity: 4, expected: 400 },
    { batch: makeBatch({ availableKg: 4 }), quantity: 5, expected: 409 },
  ];

  for (const check of checks) {
    await withServer(testApp([], check.batch, identity), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": randomUUID() },
        body: JSON.stringify(orderBody(check.batch, { quantityKg: check.quantity })),
      });
      assert.equal(response.status, check.expected);
    });
  }
});

test("MongoDB failures return safe dependency errors", async () => {
  const batch = makeBatch();
  const orders: OrderDocument[] = [];
  const failingModel = makeOrderModel(orders);
  const databaseError = new Error("mongodb://private-host/secret");
  databaseError.name = "MongoNetworkError";
  failingModel.findOne = () => new TestQuery(() => { throw databaseError; });

  await withServer(
    testApp(
      orders,
      batch,
      { role: "user", email: "buyer@example.test", name: "Buyer" },
      failingModel,
    ),
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": randomUUID() },
        body: JSON.stringify(orderBody(batch)),
      });
      const raw = await response.text();
      assert.equal(response.status, 503);
      assert.equal(raw.includes("private-host"), false);
      const body = JSON.parse(raw) as Record<string, unknown>;
      assert.equal(body.code, "DEPENDENCY_UNAVAILABLE");
    },
  );
});

test("order creation fails closed when the partial unique idempotency index is missing", async () => {
  const batch = makeBatch();
  const app = testApp(
    [],
    batch,
    { role: "user", email: "buyer@example.test", name: "Buyer" },
    makeOrderModel([]),
    async () => false,
  );

  await withServer(app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify(orderBody(batch)),
    });
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(response.status, 503);
    assert.equal(body.code, "IDEMPOTENCY_INDEX_NOT_READY");
  });
});
