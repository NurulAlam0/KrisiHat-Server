import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  isDedicatedTestDatabaseUri,
  requireDedicatedTestDatabase,
} from "../helpers/test-database";

/**
 * OPTIONAL real-database integration test.
 *
 * It runs only when MONGODB_TEST_URI is set to a disposable test deployment.
 * The database name in MONGODB_TEST_URI must end in `_test`. The test never
 * drops databases, collections or indexes and only removes the exact documents
 * it created itself.
 *
 * It never reads or uses server/.env credentials for the test connection:
 * MONGODB_TEST_URI overrides it before the app modules load. Production data
 * must never be used.
 */
const rawTestUri = process.env.MONGODB_TEST_URI?.trim() ?? "";
const skip =
  rawTestUri === ""
    ? "MONGODB_TEST_URI is not set; optional database integration test skipped."
    : !isDedicatedTestDatabaseUri(rawTestUri)
      ? "MONGODB_TEST_URI must include a dedicated database name ending in _test."
      : false;

test("MongoDB integration: connection, readiness, indexes and unique constraints", { skip }, async (t) => {
  // Must be set before src/config/env is imported (dotenv never overrides existing env).
  requireDedicatedTestDatabase(rawTestUri, process.env.MONGODB_URI);
  process.env.MONGODB_URI = rawTestUri;

  const database = await import("../../src/config/database.js");
  const { env } = await import("../../src/config/env.js");
  const { createApp } = await import("../../src/app.js");
  const { UserModel } = await import("../../src/modules/users/user.model.js");
  const { CropModel } = await import("../../src/modules/crops/crop.model.js");
  const { BatchModel } = await import("../../src/modules/batches/batch.model.js");
  const { OrderModel } = await import("../../src/modules/orders/order.model.js");
  const { PaymentModel } = await import("../../src/modules/payments/payment.model.js");
  const { Types } = await import("mongoose");

  assert.equal(env.MONGODB_URI, rawTestUri);

  const createdUserIds: unknown[] = [];
  const createdPaymentIds: unknown[] = [];

  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await t.test("readiness is 503 before connecting and liveness is always 200", async () => {
      const readyBefore = await fetch(`${baseUrl}/health/ready`);
      assert.equal(readyBefore.status, 503);

      const health = await fetch(`${baseUrl}/health`);
      assert.equal(health.status, 200);
    });

    await t.test("connectDatabase connects once and duplicate calls are harmless", async () => {
      await Promise.all([database.connectDatabase(), database.connectDatabase()]);
      await database.connectDatabase();

      assert.equal(database.getDatabaseState(), "connected");
      assert.equal(database.isDatabaseConnected(), true);

      const ready = await fetch(`${baseUrl}/health/ready`);
      assert.equal(ready.status, 200);
      const body = (await ready.json()) as Record<string, unknown>;
      assert.equal(body.status, "ready");
      assert.equal(body.database, "connected");
      assert.equal(JSON.stringify(body).toLowerCase().includes("mongodb://"), false);
    });

    await t.test("explicit index initialization builds every declared index without dropping any", async () => {
      for (const Model of [UserModel, CropModel, BatchModel, OrderModel, PaymentModel]) {
        await Model.createIndexes();
      }

      const liveUserIndexes = await UserModel.collection.indexes();
      const emailIndex = liveUserIndexes.find((index) => index.key.email === 1);
      assert.equal(emailIndex?.unique, true);

      const livePaymentIndexes = await PaymentModel.collection.indexes();
      const checkoutIndex = livePaymentIndexes.find(
        (index) => index.key.stripeCheckoutSessionId === 1,
      );
      assert.equal(checkoutIndex?.unique, true);
      assert.deepEqual(checkoutIndex?.partialFilterExpression, {
        stripeCheckoutSessionId: { $type: "string" },
      });

      const intentIndex = livePaymentIndexes.find((index) => index.key.stripePaymentIntentId === 1);
      assert.equal(intentIndex?.unique, true);
      assert.deepEqual(intentIndex?.partialFilterExpression, {
        stripePaymentIntentId: { $type: "string" },
      });

      const eventsIndex = livePaymentIndexes.find(
        (index) => index.key.processedStripeEventIds === 1,
      );
      assert.ok(eventsIndex);
      assert.equal(eventsIndex.unique, true);
    });

    const marker = randomUUID();

    await t.test("unique orderId index allows one payment per order; partial unique Stripe indexes allow several attempts without IDs but reject duplicates", async () => {
      const orderId = new Types.ObjectId();
      const batchId = new Types.ObjectId();

      const makePayment = (overrides: Record<string, unknown> = {}) =>
        new PaymentModel({
          orderId,
          batchId,
          orderAmountBdt: 500,
          amount: 50000,
          currency: "bdt",
          buyerEmail: `buyer-${marker}@example.com`,
          operatorEmail: `operator-${marker}@example.com`,
          cropName: "Himsagar Mango",
          ...overrides,
        });

      // One payment per order: unique orderId index rejects a second attempt for the same order.
      const firstAttempt = makePayment();
      await firstAttempt.save();
      createdPaymentIds.push(firstAttempt._id);

      const secondAttempt = makePayment();
      await assert.rejects(
        secondAttempt.save(),
        (error: unknown) =>
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error as { code?: number }).code === 11000,
      );

      // Multiple payments without stripeCheckoutSessionId coexist for different orders (partial index).
      const noSessionA = makePayment({ orderId: new Types.ObjectId() });
      const noSessionB = makePayment({ orderId: new Types.ObjectId() });
      await noSessionA.save();
      await noSessionB.save();
      createdPaymentIds.push(noSessionA._id, noSessionB._id);
      assert.equal(noSessionA.stripeCheckoutSessionId, undefined);
      assert.equal(noSessionB.stripeCheckoutSessionId, undefined);

      // Duplicate stripeCheckoutSessionId is rejected (partial unique index).
      const sessionId = `cs_test_${marker}`;
      const withSessionA = makePayment({
        orderId: new Types.ObjectId(),
        stripeCheckoutSessionId: sessionId,
      });
      await withSessionA.save();
      createdPaymentIds.push(withSessionA._id);

      const duplicateSession = makePayment({
        orderId: new Types.ObjectId(),
        stripeCheckoutSessionId: sessionId,
      });
      await assert.rejects(
        duplicateSession.save(),
        (error: unknown) =>
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error as { code?: number }).code === 11000,
      );

      // Duplicate stripePaymentIntentId is rejected (partial unique index).
      const intentId = `pi_test_${marker}`;
      const withIntentA = makePayment({
        orderId: new Types.ObjectId(),
        stripePaymentIntentId: intentId,
      });
      await withIntentA.save();
      createdPaymentIds.push(withIntentA._id);

      const duplicateIntent = makePayment({
        orderId: new Types.ObjectId(),
        stripePaymentIntentId: intentId,
      });
      await assert.rejects(
        duplicateIntent.save(),
        (error: unknown) =>
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error as { code?: number }).code === 11000,
      );
    });

    await t.test("unique email index rejects a duplicate user", async () => {
      const email = `user-${marker}@example.com`;
      const first = new UserModel({ name: "Integration User", email });
      await first.save();
      createdUserIds.push(first._id);

      const duplicate = new UserModel({ name: "Integration User 2", email });
      await assert.rejects(
        duplicate.save(),
        (error: unknown) =>
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error as { code?: number }).code === 11000,
      );
    });

    await t.test("disconnecting makes readiness 503 while liveness stays 200; reconnecting restores 200", async () => {
      await database.disconnectDatabase();
      assert.equal(database.getDatabaseState(), "disconnected");

      const readyDown = await fetch(`${baseUrl}/health/ready`);
      assert.equal(readyDown.status, 503);
      const downBody = (await readyDown.json()) as Record<string, unknown>;
      assert.equal(downBody.database, "disconnected");

      const health = await fetch(`${baseUrl}/health`);
      assert.equal(health.status, 200);

      await database.connectDatabase();
      assert.equal(database.getDatabaseState(), "connected");
      const readyUp = await fetch(`${baseUrl}/health/ready`);
      assert.equal(readyUp.status, 200);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));

    // Remove only the documents created by this test run; never drop collections or indexes.
    if (createdPaymentIds.length > 0) {
      await PaymentModel.deleteMany({ _id: { $in: createdPaymentIds } });
    }
    if (createdUserIds.length > 0) {
      await UserModel.deleteMany({ _id: { $in: createdUserIds } });
    }
    await database.disconnectDatabase();
  }
});
