import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import express, { type RequestHandler } from "express";
import type { AddressInfo } from "node:net";
import { Types } from "mongoose";
import {
  isDedicatedTestDatabaseUri,
  requireDedicatedTestDatabase,
} from "../helpers/test-database";

const rawTestUri = process.env.MONGODB_TEST_URI?.trim() ?? "";
const skip =
  rawTestUri === ""
    ? "MONGODB_TEST_URI is not set; order integration tests skipped."
    : !isDedicatedTestDatabaseUri(rawTestUri)
      ? "MONGODB_TEST_URI must include a dedicated database name ending in _test."
      : false;

test("Buyer orders: idempotency concurrency, ownership, pricing and no stock reservation", { skip }, async (t) => {
  requireDedicatedTestDatabase(rawTestUri, process.env.MONGODB_URI);
  process.env.MONGODB_URI = rawTestUri;

  const [
    database,
    { OrderModel },
    { BatchModel },
    { PaymentModel },
    { createOrderRouter },
    { errorHandler },
    { notFound },
    { inspectOrderIdempotency, hasOrderIdempotencyBlockers },
  ] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/modules/orders/order.model.js"),
    import("../../src/modules/batches/batch.model.js"),
    import("../../src/modules/payments/payment.model.js"),
    import("../../src/modules/orders/order.routes.js"),
    import("../../src/middlewares/errorHandler.js"),
    import("../../src/middlewares/notFound.js"),
    import("../../src/modules/orders/order-idempotency-migration.js"),
  ]);
  const { env } = await import("../../src/config/env.js");
  assert.equal(env.MONGODB_URI, rawTestUri);

  const createdBatchIds: Types.ObjectId[] = [];
  const marker = randomUUID().replace(/-/g, "").slice(0, 12).toLowerCase();
  const buyerEmail = `buyer-${marker}@example.test`;
  let server: ReturnType<express.Express["listen"]> | undefined;

  try {
    await database.connectDatabase();
    const databaseHandle = OrderModel.db.db;
    assert.ok(databaseHandle, "Connected MongoDB database handle is available.");
    const hello = await databaseHandle.admin().command({ hello: 1 });
    if (typeof hello.setName !== "string" || hello.setName.length === 0) {
      t.skip("Order concurrency tests require a dedicated MongoDB replica set.");
      return;
    }

    const preflight = await inspectOrderIdempotency();
    assert.equal(hasOrderIdempotencyBlockers(preflight), false);
    await Promise.all([OrderModel.createIndexes(), BatchModel.createIndexes()]);
    const orderIndexes = await OrderModel.collection.indexes();
    const idempotencyIndex = orderIndexes.find(
      (index) => index.key.buyerEmail === 1 && index.key.idempotencyKey === 1,
    );
    assert.equal(idempotencyIndex?.unique, true);
    assert.deepEqual(idempotencyIndex?.partialFilterExpression, {
      idempotencyKey: { $type: "string", $gt: "" },
    });

    const now = new Date();
    const futureHarvest = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const batchOne = await new BatchModel({
      cropId: new Types.ObjectId(),
      cropName: `Integration Mango ${marker}`,
      category: "Fruit",
      title: `Integration ${marker} idempotent`,
      description: "Dedicated order integration batch.",
      image: "https://images.example.test/order.webp",
      district: "Rajshahi",
      harvestDate: futureHarvest,
      totalKg: 20,
      availableKg: 20,
      pricePerKg: 125,
      minOrderKg: 2,
      deliveryCharge: 70,
      status: "open",
      operatorName: "Integration Operator",
      operatorEmail: `operator-${marker}@example.test`,
      farmName: "Integration Farm",
    }).save();
    createdBatchIds.push(batchOne._id);

    const batchTwo = await new BatchModel({
      cropId: new Types.ObjectId(),
      cropName: `Integration Guava ${marker}`,
      category: "Fruit",
      title: `Integration ${marker} limited stock`,
      description: "Dedicated concurrency test batch.",
      image: "https://images.example.test/order.webp",
      district: "Rajshahi",
      harvestDate: futureHarvest,
      totalKg: 10,
      availableKg: 10,
      pricePerKg: 100,
      minOrderKg: 1,
      deliveryCharge: 0,
      status: "open",
      operatorName: "Integration Operator",
      operatorEmail: `operator-${marker}@example.test`,
      farmName: "Integration Farm",
    }).save();
    createdBatchIds.push(batchTwo._id);

    const authenticate: RequestHandler = (req, _res, next) => {
      const email = req.header("x-test-email") ?? buyerEmail;
      const role = req.header("x-test-role") ?? "user";
      if (role !== "user" && role !== "operator" && role !== "admin") {
        next(new Error("Unsupported integration test identity."));
        return;
      }
      req.user = {
        _id: new Types.ObjectId(),
        email,
        name: "Integration Buyer",
        role,
        isVerified: true,
      };
      next();
    };
    const app = express();
    app.use(express.json());
    app.use("/api/orders", createOrderRouter({ verifyToken: authenticate }));
    app.use(notFound);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const createOrder = (batchId: Types.ObjectId, key: string, quantityKg: number) =>
      fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify({
          batchId: batchId.toHexString(),
          quantityKg,
          buyerPhone: "01712345678",
          deliveryAddress: "12 Integration Road",
          deliveryDistrict: "Dhaka",
        }),
      });

    await t.test("simultaneous same-key requests create and return one order", async () => {
      const key = randomUUID();
      const [first, second] = await Promise.all([
        createOrder(batchOne._id, key, 5),
        createOrder(batchOne._id, key, 5),
      ]);
      assert.deepEqual([first.status, second.status].sort(), [200, 201]);
      const [firstBody, secondBody] = await Promise.all([
        first.json() as Promise<{ data: { order: { _id: string; totalAmount: number } } }>,
        second.json() as Promise<{ data: { order: { _id: string; totalAmount: number } } }>,
      ]);
      assert.equal(firstBody.data.order._id, secondBody.data.order._id);
      assert.equal(firstBody.data.order.totalAmount, 695);
      const digest = createHash("sha256").update(key).digest("hex");
      const persisted = await OrderModel.findOne({ buyerEmail, idempotencyKey: digest })
        .select("_id idempotencyKey idempotencyRequestHash")
        .lean()
        .exec();
      assert.ok(persisted);
      assert.notEqual(persisted.idempotencyKey, key);
      assert.equal(await OrderModel.countDocuments({ buyerEmail, idempotencyKey: digest }).exec(), 1);
    });

    await t.test("independent pending orders do not reserve or decrement stock", async () => {
      const [first, second] = await Promise.all([
        createOrder(batchTwo._id, randomUUID(), 7),
        createOrder(batchTwo._id, randomUUID(), 7),
      ]);
      assert.equal(first.status, 201);
      assert.equal(second.status, 201);
      const after = await BatchModel.findById(batchTwo._id).select("availableKg").lean().exec();
      assert.equal(after?.availableKg, 10);
      assert.equal(
        await OrderModel.countDocuments({ batchId: batchTwo._id, buyerEmail }).exec(),
        2,
      );
      assert.equal(await PaymentModel.countDocuments({ buyerEmail }).exec(), 0);
      const created = await OrderModel.find({ batchId: batchTwo._id, buyerEmail })
        .select("_id")
        .lean<{ _id: Types.ObjectId }[]>()
        .exec();
      assert.equal(created.length, 2);
    });

    await t.test("buyer listing is private and reports no fabricated payment attempt", async () => {
      const list = await fetch(`${baseUrl}/api/orders/my`);
      assert.equal(list.status, 200);
      const body = (await list.json()) as {
        data: { items: Array<Record<string, unknown>>; pagination: { total: number } };
      };
      assert.equal(body.data.pagination.total, 3);
      assert.ok(body.data.items.every((item) => item.latestPayment === null));
      assert.ok(body.data.items.every((item) => !("buyerEmail" in item) && !("operatorEmail" in item)));

      const otherBuyer = await fetch(`${baseUrl}/api/orders/my`, {
        headers: { "x-test-email": `other-${marker}@example.test` },
      });
      const otherBody = (await otherBuyer.json()) as { data: { items: unknown[] } };
      assert.equal(otherBody.data.items.length, 0);
    });
  } finally {
    if (server !== undefined) {
      await new Promise<void>((resolve, reject) => {
        server!.close((error) => (error ? reject(error) : resolve()));
      });
    }
    await OrderModel.deleteMany({ buyerEmail }).exec();
    if (createdBatchIds.length > 0) {
      await BatchModel.deleteMany({ _id: { $in: createdBatchIds } }).exec();
    }
    await database.disconnectDatabase();
  }
});
