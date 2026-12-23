import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import express, { type RequestHandler } from "express";
import type { AddressInfo } from "node:net";
import Stripe from "stripe";
import { Types } from "mongoose";
import type { UserRole } from "../../src/types/enums";
import type {
  CheckoutSessionResult,
  StripeGateway,
} from "../../src/modules/payments/stripe-gateway";
import {
  isDedicatedTestDatabaseUri,
  requireDedicatedTestDatabase,
} from "../helpers/test-database";

const rawTestUri = process.env.MONGODB_TEST_URI?.trim() ?? "";
const skip =
  rawTestUri === ""
    ? "MONGODB_TEST_URI is not set; payment transaction and concurrency tests skipped."
    : !isDedicatedTestDatabaseUri(rawTestUri)
      ? "MONGODB_TEST_URI must include a dedicated database name ending in _test."
      : false;

test("B5 payments: checkout idempotency, webhook settlement, ownership and concurrent stock claim", { skip }, async (t) => {
  requireDedicatedTestDatabase(rawTestUri, process.env.MONGODB_URI);
  process.env.MONGODB_URI = rawTestUri;

  const [
    database,
    { OrderModel },
    { BatchModel },
    { PaymentModel },
    { createCheckoutRouter, createPaymentRouter },
    { createStripeWebhookRouter },
    { errorHandler },
    { notFound },
  ] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/modules/orders/order.model.js"),
    import("../../src/modules/batches/batch.model.js"),
    import("../../src/modules/payments/payment.model.js"),
    import("../../src/modules/payments/payment.routes.js"),
    import("../../src/modules/payments/payment-webhook.routes.js"),
    import("../../src/middlewares/errorHandler.js"),
    import("../../src/middlewares/notFound.js"),
  ]);
  const { env } = await import("../../src/config/env.js");
  assert.equal(env.MONGODB_URI, rawTestUri);

  const marker = randomUUID().replace(/-/g, "").slice(0, 12).toLowerCase();
  const buyerEmail = `b5-${marker}@example.test`;
  const createdBatchIds: Types.ObjectId[] = [];
  let server: ReturnType<express.Express["listen"]> | undefined;
  let eligibilityFailure = false;
  let failAfterCreatingOrderId: string | undefined;
  interface TestCheckoutSession extends CheckoutSessionResult {
    readonly client_reference_id: string;
    readonly metadata: Record<string, string>;
    readonly mode: "payment";
    readonly amount_total: number;
    readonly currency: string;
    readonly payment_status: "paid" | "unpaid";
  }
  const sessionsByKey = new Map<string, TestCheckoutSession>();
  const receivedIdempotencyKeys: string[] = [];
  const gateway: StripeGateway = {
    async assertTestBdtEligibility() {
      if (eligibilityFailure) {
        const { AppError } = await import("../../src/utils/AppError.js");
        throw new AppError(503, "Test account is not eligible.", true, {
          code: "PAYMENT_ACCOUNT_NOT_ELIGIBLE",
        });
      }
    },
    async createCheckoutSession(input, idempotencyKey) {
      receivedIdempotencyKeys.push(idempotencyKey);
      let session = sessionsByKey.get(idempotencyKey);
      if (session === undefined) {
        const sessionId = `cs_test_${randomUUID().replace(/-/g, "")}`;
        const testSession: TestCheckoutSession = {
          id: sessionId,
          client_reference_id: input.orderId,
          metadata: {
            paymentId: input.paymentId,
            paymentRef: input.paymentRef,
            orderId: input.orderId,
            orderRef: input.orderRef,
          },
          mode: "payment",
          amount_total: input.amount,
          currency: "bdt",
          payment_status: "unpaid",
          payment_intent: `pi_test_${randomUUID().replace(/-/g, "")}`,
          customer: null,
          expires_at: Math.floor((Date.now() + 60 * 60 * 1000) / 1000),
          url: `https://checkout.stripe.com/c/pay/${sessionId}`,
        };
        session = testSession;
        sessionsByKey.set(idempotencyKey, testSession);
      }
      if (failAfterCreatingOrderId === input.orderId) {
        failAfterCreatingOrderId = undefined;
        throw new Error("Simulated lost Checkout response.");
      }
      return session;
    },
    constructWebhookEvent(payload: Buffer, signature: string) {
      if (signature === "invalid") throw new Error("Invalid signature");
      return JSON.parse(payload.toString()) as Stripe.Event;
    },
  };

  const authenticate: RequestHandler = (req, _res, next) => {
    const role = req.header("x-test-role") ?? "user";
    if (role !== "user" && role !== "operator" && role !== "admin") {
      next(new Error("Unsupported integration test identity."));
      return;
    }
    req.user = {
      _id: new Types.ObjectId(),
      email: req.header("x-test-email") ?? buyerEmail,
      name: "Integration Buyer",
      role: role as UserRole,
      isVerified: true,
    };
    next();
  };

  function makeCheckoutEvent(
    type:
      | "checkout.session.completed"
      | "checkout.session.expired"
      | "checkout.session.async_payment_failed",
    session: TestCheckoutSession,
    eventId = `evt_${randomUUID().replace(/-/g, "")}`,
  ): Stripe.Event {
    return {
      id: eventId,
      object: "event",
      api_version: null,
      created: Math.floor(Date.now() / 1000),
      data: { object: session as Stripe.Checkout.Session },
      livemode: false,
      pending_webhooks: 1,
      request: null,
      type,
    } as Stripe.Event;
  }

  const batchIds: Types.ObjectId[] = [];
  const orderIds: Types.ObjectId[] = [];
  try {
    await database.connectDatabase();
    const databaseHandle = OrderModel.db.db;
    assert.ok(databaseHandle, "Connected MongoDB database handle is available.");
    const hello = await databaseHandle.admin().command({ hello: 1 });
    if (typeof hello.setName !== "string" || hello.setName.length === 0) {
      t.skip("Payment transaction/concurrency tests require a dedicated MongoDB replica set.");
      return;
    }

    await Promise.all([
      OrderModel.createIndexes(),
      BatchModel.createIndexes(),
      PaymentModel.createIndexes(),
    ]);

    const app = express();
    app.use(
      "/api/payments/stripe/webhook",
      createStripeWebhookRouter({
        stripeGateway: gateway,
      }),
    );
    app.use(express.json());
    app.use(
      "/api/orders",
      createCheckoutRouter({
        verifyToken: authenticate,
        stripeGateway: gateway,
      }),
    );
    app.use(
      "/api/payments",
      createPaymentRouter({
        verifyToken: authenticate,
        now: () => new Date(),
      }),
    );
    app.use(notFound);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    async function createBatch(availableKg: number, title: string) {
      const batch = await new BatchModel({
        cropId: new Types.ObjectId(),
        cropName: `Integration Mango ${marker}`,
        category: "Fruit",
        title,
        description: "Dedicated B5 payment integration batch.",
        image: "https://images.example.test/payment.webp",
        district: "Rajshahi",
        harvestDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        totalKg: availableKg,
        availableKg,
        pricePerKg: 100,
        minOrderKg: 1,
        deliveryCharge: 10,
        status: "open",
        operatorName: "Integration Operator",
        operatorEmail: `operator-${marker}@example.test`,
        farmName: "Integration Farm",
      }).save();
      batchIds.push(batch._id);
      createdBatchIds.push(batch._id);
      return batch;
    }

    async function createOrder(batchId: Types.ObjectId, quantityKg: number) {
      const digest = createHash("sha256").update(randomUUID()).digest("hex");
      const order = await new OrderModel({
        batchId,
        batchTitle: `Integration payment batch ${marker}`,
        cropName: `Integration Mango ${marker}`,
        image: "https://images.example.test/payment.webp",
        harvestDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        operatorEmail: `operator-${marker}@example.test`,
        farmName: "Integration Farm",
        buyerName: "Integration Buyer",
        buyerEmail,
        buyerPhone: "01712345678",
        deliveryAddress: "12 Payment Test Road",
        deliveryDistrict: "Dhaka",
        quantityKg,
        pricePerKg: 100,
        deliveryCharge: 10,
        status: "pending",
        paymentStatus: "unpaid",
        idempotencyKey: digest,
        idempotencyRequestHash: createHash("sha256").update(`body-${digest}`).digest("hex"),
      }).save();
      orderIds.push(order._id);
      return order;
    }

    const checkout = (orderId: Types.ObjectId, email = buyerEmail, role = "user") =>
      fetch(`${baseUrl}/api/orders/${orderId.toHexString()}/checkout-session`, {
        method: "POST",
        headers: { "x-test-email": email, "x-test-role": role },
      });

    const sendWebhook = (event: Stripe.Event, signature = "valid") => {
      return fetch(`${baseUrl}/api/payments/stripe/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "Stripe-Signature": signature },
        body: JSON.stringify(event),
      });
    };

    const mainBatch = await createBatch(20, `B5 main ${marker}`);
    const mainOrder = await createOrder(mainBatch._id, 5);

    await t.test("buyer-only checkout uses the saved attempt and Stripe key on retries", async () => {
      assert.equal((await checkout(mainOrder._id, `other-${marker}@example.test`)).status, 404);
      assert.equal((await checkout(mainOrder._id, buyerEmail, "operator")).status, 403);
      assert.equal((await checkout(mainOrder._id, buyerEmail, "admin")).status, 403);

      const first = await checkout(mainOrder._id);
      assert.equal(first.status, 201);
      const firstBody = (await first.json()) as {
        data: {
          payment: {
            _id: string;
            paymentRef: string;
            checkoutUrl: string;
            amount: number;
            currency: string;
          };
          reused: boolean;
        };
      };
      assert.equal(firstBody.data.payment.amount, 51000);
      assert.equal(firstBody.data.payment.currency, "bdt");
      assert.equal(firstBody.data.reused, false);

      const second = await checkout(mainOrder._id);
      assert.equal(second.status, 200);
      const secondBody = (await second.json()) as typeof firstBody;
      assert.equal(secondBody.data.payment._id, firstBody.data.payment._id);
      assert.equal(secondBody.data.payment.paymentRef, firstBody.data.payment.paymentRef);
      assert.equal(secondBody.data.payment.checkoutUrl, firstBody.data.payment.checkoutUrl);
      assert.equal(secondBody.data.reused, true);
      assert.equal(receivedIdempotencyKeys.length, 1);
      assert.equal(await PaymentModel.countDocuments({ orderId: mainOrder._id }).exec(), 1);
    });

    await t.test("unknown Checkout result retries the same persisted Stripe idempotency key", async () => {
      const order = await createOrder(mainBatch._id, 2);
      failAfterCreatingOrderId = order._id.toHexString();
      const uncertain = await checkout(order._id);
      assert.equal(uncertain.status, 503);
      const payment = await PaymentModel.findOne({ orderId: order._id })
        .select("_id stripeCheckoutIdempotencyKey checkoutCreationState")
        .lean()
        .exec();
      assert.ok(payment);
      assert.equal(payment.checkoutCreationState, "unknown");

      const retry = await checkout(order._id);
      assert.equal(retry.status, 201);
      assert.equal(receivedIdempotencyKeys.at(-1), receivedIdempotencyKeys.at(-2));
      const persisted = await PaymentModel.findById(payment._id)
        .select("stripeCheckoutSessionId stripeCheckoutUrl checkoutCreationState")
        .lean()
        .exec();
      assert.equal(persisted?.checkoutCreationState, "created");
      assert.ok(persisted?.stripeCheckoutSessionId);
      assert.ok(persisted?.stripeCheckoutUrl);
    });

    await t.test("account eligibility failure creates no Payment attempt", async () => {
      const order = await createOrder(mainBatch._id, 1);
      eligibilityFailure = true;
      const response = await checkout(order._id);
      eligibilityFailure = false;
      assert.equal(response.status, 503);
      assert.equal(await PaymentModel.countDocuments({ orderId: order._id }).exec(), 0);
    });

    const mismatchBatch = await createBatch(10, `B5 mismatch ${marker}`);
    const mismatchOrder = await createOrder(mismatchBatch._id, 2);
    const mismatchCheckout = await checkout(mismatchOrder._id);
    assert.equal(mismatchCheckout.status, 201);
    const mismatchPayment = await PaymentModel.findOne({ orderId: mismatchOrder._id })
      .select("stripeCheckoutSessionId")
      .lean()
      .exec();
    assert.ok(mismatchPayment?.stripeCheckoutSessionId);
    const mismatchSession = [...sessionsByKey.values()].find(
      (session) => session.id === mismatchPayment.stripeCheckoutSessionId,
    );
    assert.ok(mismatchSession);

    await t.test("invalid signatures and amount/metadata mismatches never change inventory", async () => {
      const before = await BatchModel.findById(mismatchBatch._id).select("availableKg").lean().exec();
      const invalidSignature = await sendWebhook(
        makeCheckoutEvent("checkout.session.completed", mismatchSession),
        "invalid",
      );
      assert.equal(invalidSignature.status, 400);

      const wrongAmount = {
        ...mismatchSession,
        amount_total: (mismatchSession.amount_total ?? 0) + 1,
        payment_status: "paid",
      } as TestCheckoutSession;
      const amountResponse = await sendWebhook(
        makeCheckoutEvent("checkout.session.completed", wrongAmount),
      );
      assert.equal(amountResponse.status, 400);

      const wrongMetadata = {
        ...mismatchSession,
        payment_status: "paid",
        metadata: { ...mismatchSession.metadata, orderRef: "KH-ORD-0000-AAAAAAAAAA" },
      } as TestCheckoutSession;
      const metadataResponse = await sendWebhook(
        makeCheckoutEvent("checkout.session.completed", wrongMetadata),
      );
      assert.equal(metadataResponse.status, 400);
      const after = await BatchModel.findById(mismatchBatch._id).select("availableKg").lean().exec();
      assert.equal(after?.availableKg, before?.availableKg);
    });

    const mainPayment = await PaymentModel.findOne({ orderId: mainOrder._id })
      .select("stripeCheckoutSessionId")
      .lean()
      .exec();
    assert.ok(mainPayment?.stripeCheckoutSessionId);
    const mainSession = [...sessionsByKey.values()].find(
      (session) => session.id === mainPayment.stripeCheckoutSessionId,
    );
    assert.ok(mainSession);
    const paidMainSession = {
      ...mainSession,
      payment_status: "paid",
    } as TestCheckoutSession;
    const paidEvent = makeCheckoutEvent("checkout.session.completed", paidMainSession);

    await t.test("signed payment settlement is atomic and duplicate/out-of-order events do not decrement twice", async () => {
      assert.equal((await sendWebhook(paidEvent)).status, 200);
      const afterFirst = await BatchModel.findById(mainBatch._id).select("availableKg").lean().exec();
      assert.equal(afterFirst?.availableKg, 15);

      assert.equal((await sendWebhook(paidEvent)).status, 200);
      const expiredAfterPaid = {
        ...mainSession,
        payment_status: "unpaid",
      } as TestCheckoutSession;
      assert.equal(
        (
          await sendWebhook(
            makeCheckoutEvent("checkout.session.expired", expiredAfterPaid),
          )
        ).status,
        200,
      );
      const afterRetries = await BatchModel.findById(mainBatch._id).select("availableKg").lean().exec();
      assert.equal(afterRetries?.availableKg, 15);
      const order = await OrderModel.findById(mainOrder._id)
        .select("status paymentStatus settledPaymentId")
        .lean()
        .exec();
      assert.equal(order?.status, "confirmed");
      assert.equal(order?.paymentStatus, "paid");
      assert.ok(order?.settledPaymentId);
      const payment = await PaymentModel.findOne({ orderId: mainOrder._id })
        .select("status captureDisposition")
        .lean()
        .exec();
      assert.equal(payment?.status, "succeeded");
      assert.equal(payment?.captureDisposition, "canonical");
    });

    await t.test("buyer payment status/history are private and use persisted state", async () => {
      const status = await fetch(
        `${baseUrl}/api/payments/status?session_id=${mainPayment.stripeCheckoutSessionId}`,
        { headers: { "x-test-email": buyerEmail } },
      );
      assert.equal(status.status, 200);
      const statusBody = (await status.json()) as {
        data: { displayState: string; payment: Record<string, unknown> };
      };
      assert.equal(statusBody.data.displayState, "confirmed");
      assert.equal("stripePaymentIntentId" in statusBody.data.payment, false);

      const otherBuyer = await fetch(
        `${baseUrl}/api/payments/status?session_id=${mainPayment.stripeCheckoutSessionId}`,
        { headers: { "x-test-email": `other-${marker}@example.test` } },
      );
      assert.equal(otherBuyer.status, 404);

      const history = await fetch(
        `${baseUrl}/api/payments/my?search=${mainOrder.orderRef}&status=succeeded`,
        { headers: { "x-test-email": buyerEmail } },
      );
      assert.equal(history.status, 200);
      const historyBody = (await history.json()) as {
        data: {
          items: Array<Record<string, unknown>>;
          summary: { grossSuccessfulPaymentsBdt: number; capturedAmountsByCurrency: Record<string, number> };
          pagination: { total: number };
        };
      };
      assert.equal(historyBody.data.pagination.total, 1);
      assert.equal(historyBody.data.summary.grossSuccessfulPaymentsBdt, 510);
      assert.equal(historyBody.data.summary.capturedAmountsByCurrency.bdt, 51000);
      assert.ok(historyBody.data.items[0]);
      assert.equal("operatorEmail" in historyBody.data.items[0], false);
      assert.equal("stripeCustomerId" in historyBody.data.items[0], false);
      assert.equal("stripeCheckoutSessionId" in historyBody.data.items[0], false);
    });

    const limitedBatch = await createBatch(5, `B5 concurrent ${marker}`);
    const concurrentOrders = await Promise.all([
      createOrder(limitedBatch._id, 5),
      createOrder(limitedBatch._id, 5),
    ]);
    const concurrentCheckouts = await Promise.all(
      concurrentOrders.map((order) => checkout(order._id)),
    );
    assert.deepEqual(concurrentCheckouts.map((response) => response.status), [201, 201]);
    const concurrentPayments = await Promise.all(
      concurrentOrders.map((order) =>
        PaymentModel.findOne({ orderId: order._id })
          .select("stripeCheckoutSessionId")
          .lean()
          .exec(),
      ),
    );
    const concurrentSessions = await Promise.all(
      concurrentPayments.map(async (payment) => {
        assert.ok(payment?.stripeCheckoutSessionId);
        const session = [...sessionsByKey.values()].find(
          (candidate) => candidate.id === payment.stripeCheckoutSessionId,
        );
        assert.ok(session);
        return { ...session, payment_status: "paid" } as TestCheckoutSession;
      }),
    );
    const concurrentEvents = concurrentSessions.map((session) =>
      makeCheckoutEvent("checkout.session.completed", session),
    );
    const concurrentResults = await Promise.all(
      concurrentEvents.map((event) => sendWebhook(event)),
    );
    assert.deepEqual(concurrentResults.map((response) => response.status), [200, 200]);
    const finalBatch = await BatchModel.findById(limitedBatch._id)
      .select("availableKg")
      .lean()
      .exec();
    assert.equal(finalBatch?.availableKg, 0);
    const concurrentOrderResults = await OrderModel.find({
      _id: { $in: concurrentOrders.map((order) => order._id) },
    })
      .select("status paymentStatus settledPaymentId")
      .lean()
      .exec();
    assert.equal(concurrentOrderResults.filter((order) => order.paymentStatus === "paid").length, 1);
    assert.equal(
      concurrentOrderResults.filter((order) => order.paymentStatus === "refund_pending").length,
      1,
    );
    assert.equal(concurrentOrderResults.filter((order) => order.settledPaymentId !== undefined).length, 2);
  } finally {
    if (server !== undefined) {
      await new Promise<void>((resolve, reject) => {
        server!.close((error) => (error ? reject(error) : resolve()));
      });
    }
    if (orderIds.length > 0) {
      await OrderModel.deleteMany({ _id: { $in: orderIds }, buyerEmail }).exec();
    }
    await PaymentModel.deleteMany({ buyerEmail }).exec();
    if (createdBatchIds.length > 0) {
      await BatchModel.deleteMany({ _id: { $in: batchIds } }).exec();
    }
    await database.disconnectDatabase();
  }
});
