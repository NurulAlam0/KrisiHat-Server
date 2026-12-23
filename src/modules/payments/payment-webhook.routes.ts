import express, { Router, type RequestHandler } from "express";
import { OrderModel } from "../orders/order.model";
import { PaymentModel } from "./payment.model";
import {
  processStripeWebhookEvent,
  type WebhookProcessingResult,
} from "./payment-webhook.service";
import { stripeGateway as defaultStripeGateway, type StripeGateway } from "./stripe-gateway";
import { AppError } from "../../utils/AppError";

interface StripeWebhookRouterDependencies {
  readonly paymentModel?: typeof PaymentModel;
  readonly orderModel?: typeof OrderModel;
  readonly stripeGateway?: StripeGateway;
  readonly processEvent?: (
    event: Awaited<ReturnType<StripeGateway["constructWebhookEvent"]>>,
  ) => Promise<WebhookProcessingResult>;
  readonly hasWebhookIndexes?: () => Promise<boolean>;
}

function hasRequiredWebhookIndexes(
  paymentIndexes: Awaited<ReturnType<typeof PaymentModel.collection.indexes>>,
  orderIndexes: Awaited<ReturnType<typeof OrderModel.collection.indexes>>,
): boolean {
  const paymentEventIndex = paymentIndexes.some((index) => {
    const filter = index.partialFilterExpression as
      | { readonly processedStripeEventIds?: { readonly $type?: unknown } }
      | undefined;
    return (
      index.unique === true &&
      index.key.processedStripeEventIds === 1 &&
      filter?.processedStripeEventIds?.$type === "string"
    );
  });
  const hasPartialIdentifierIndex = (field: "stripeCheckoutSessionId" | "stripePaymentIntentId") =>
    paymentIndexes.some((index) => {
      const filter = index.partialFilterExpression as
        | Record<string, { readonly $type?: unknown }>
        | undefined;
      return (
        index.unique === true &&
        index.key[field] === 1 &&
        filter?.[field]?.$type === "string"
      );
    });
  const canonicalPaymentIndex = orderIndexes.some((index) => {
    const filter = index.partialFilterExpression as
      | { readonly settledPaymentId?: { readonly $type?: unknown } }
      | undefined;
    return (
      index.unique === true &&
      index.key.settledPaymentId === 1 &&
      filter?.settledPaymentId?.$type === "objectId"
    );
  });
  return (
    paymentEventIndex &&
    hasPartialIdentifierIndex("stripeCheckoutSessionId") &&
    hasPartialIdentifierIndex("stripePaymentIntentId") &&
    canonicalPaymentIndex
  );
}

export function createStripeWebhookRouter(
  dependencies: StripeWebhookRouterDependencies = {},
): Router {
  const router = Router();
  const paymentModel = dependencies.paymentModel ?? PaymentModel;
  const orderModel = dependencies.orderModel ?? OrderModel;
  const gateway = dependencies.stripeGateway ?? defaultStripeGateway;
  let indexCheck: Promise<boolean> | undefined;
  const hasWebhookIndexes =
    dependencies.hasWebhookIndexes ??
    (() => {
      if (indexCheck === undefined) {
        indexCheck = Promise.all([
          paymentModel.collection.indexes(),
          orderModel.collection.indexes(),
        ])
          .then(([paymentIndexes, orderIndexes]) =>
            hasRequiredWebhookIndexes(paymentIndexes, orderIndexes),
          )
          .catch((error: unknown) => {
            indexCheck = undefined;
            throw error;
          });
      }
      return indexCheck;
    });
  const processEvent =
    dependencies.processEvent ??
    ((event) =>
      processStripeWebhookEvent(event, {
        paymentModel,
        orderModel,
      }));

  const rawBodyParser: RequestHandler = express.raw({
    type: "application/json",
    limit: "1mb",
  });

  router.post("/", rawBodyParser, async (req, res, next) => {
    try {
      if (!(await hasWebhookIndexes())) {
        indexCheck = undefined;
        throw new AppError(
          503,
          "Stripe webhook processing is unavailable until payment indexes are initialized.",
          true,
          { code: "PAYMENT_INDEX_NOT_READY" },
        );
      }
      if (!Buffer.isBuffer(req.body)) {
        res.status(400).json({ error: "Invalid signature" });
        return;
      }
      const signature = req.header("Stripe-Signature");
      if (signature === undefined) {
        res.status(400).json({ error: "Invalid signature" });
        return;
      }
      let event;
      try {
        event = gateway.constructWebhookEvent(req.body, signature);
      } catch (error) {
        if (error instanceof AppError) {
          next(error);
          return;
        }
        res.status(400).json({ error: "Invalid signature" });
        return;
      }
      await processEvent(event);
      res.status(200).json({ received: true });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
