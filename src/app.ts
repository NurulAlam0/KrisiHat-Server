import cors from "cors";
import express, { type Express } from "express";
import { connectDatabase, getDatabaseState } from "./config/database";
import { env } from "./config/env";
import { errorHandler } from "./middlewares/errorHandler";
import { notFound } from "./middlewares/notFound";
import { createBatchRouter } from "./modules/batches/batch.routes";
import {
  createBatchManagementRouter,
  createOperatorBatchRouter,
} from "./modules/batches/batch-management.routes";
import { createCropRouter } from "./modules/crops/crop.routes";
import { createOrderRouter } from "./modules/orders/order.routes";
import { createCheckoutRouter, createPaymentRouter } from "./modules/payments/payment.routes";
import { createStripeWebhookRouter } from "./modules/payments/payment-webhook.routes";
import { createAdminUserRouter } from "./modules/users/admin-user.routes";
import {
  createOperatorDashboardRouter,
  createAdminDashboardRouter,
} from "./modules/dashboards/dashboard.routes";
import { createAiRouter } from "./modules/ai/ai.routes";
import { createUploadRouter, UPLOAD_DIR } from "./modules/uploads/upload.routes";

/**
 * Builds the Express application. Kept separate from the HTTP listener so the
 * app can be imported directly by future integration tests.
 */
export function createApp(): Express {
  const app = express();

  app.disable("x-powered-by");

  // Allow only the configured Client origin to call the API from a browser.
  app.use(cors({ origin: env.CLIENT_URL }));

  // Vercel does not run src/server.ts, so establish the database connection
  // for each serverless invocation before route handlers execute.
  if (process.env.VERCEL) {
    app.use(async (_req, _res, next) => {
      try {
        await connectDatabase();
      } catch {
        // Database failures must not prevent liveness or public route handling.
      }
      next();
    });
  }

  app.use("/api/payments/stripe/webhook", createStripeWebhookRouter());

  // Image uploads carry a base64 payload, so that route gets its own larger
  // JSON budget; body-parser skips already-parsed bodies for every route.
  app.use("/api/uploads", express.json({ limit: "4mb" }));

  app.use(express.json({ limit: "1mb" }));

  // Liveness endpoint: the process is running. Independent of database state.
  app.get("/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: "krishihaat-server",
      environment: env.NODE_ENV,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  // Readiness endpoint: 200 only when MongoDB is connected, 503 otherwise.
  // Only a coarse connection state is exposed - never URIs, hosts or driver errors.
  app.get("/health/ready", (_req, res) => {
    const database = getDatabaseState();
    const ready = database === "connected";
    res.status(ready ? 200 : 503).json({
      status: ready ? "ready" : "not_ready",
      service: "krishihaat-server",
      database,
      timestamp: new Date().toISOString(),
    });
  });

  app.use("/api/crops", createCropRouter());
  app.use("/api/admin/users", createAdminUserRouter());
  app.use("/api/operator", createOperatorDashboardRouter());
  app.use("/api/admin", createAdminDashboardRouter());
  app.use("/api/operator/batches", createOperatorBatchRouter());
  app.use("/api/batches", createBatchRouter());
  app.use("/api/batches", createBatchManagementRouter());
  app.use("/api/orders", createOrderRouter());
  app.use("/api/orders", createCheckoutRouter());
  app.use("/api/payments", createPaymentRouter());
  app.use("/api/ai", createAiRouter());
  app.use("/api/uploads", createUploadRouter());

  // Uploaded images are served as static files (random per-upload filenames).
  app.use(
    "/uploads",
    express.static(UPLOAD_DIR, { index: false, dotfiles: "deny", maxAge: "7d" }),
  );

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

export const app = createApp();
export default app;
