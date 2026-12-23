import test from "node:test";
import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import {
  createAdminDashboardRouter,
  createOperatorDashboardRouter,
} from "../../src/modules/dashboards/dashboard.routes";
import { AppError } from "../../src/utils/AppError";
import { errorHandler } from "../../src/middlewares/errorHandler";
import { notFound } from "../../src/middlewares/notFound";

async function request(
  app: express.Express,
  path: string,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
    return { status: response.status, body: await response.json() };
  } finally {
    server.close();
  }
}

test("B6A operator dashboard requires operator authorization", async () => {
  const deny: RequestHandler = (_req, _res, next) =>
    next(new AppError(403, "Insufficient privileges: operator role required."));
  const app = express();
  app.use(
    "/api/operator",
    createOperatorDashboardRouter({
      verifyToken: (_req, _res, next) => next(),
      verifyOperator: deny,
    }),
  );
  app.use(notFound);
  app.use(errorHandler);

  const result = await request(app, "/api/operator/stats");
  assert.equal(result.status, 403);
});

test("B6A admin dashboard requires admin authorization", async () => {
  const deny: RequestHandler = (_req, _res, next) =>
    next(new AppError(403, "Insufficient privileges: admin role required."));
  const app = express();
  app.use(
    "/api/admin",
    createAdminDashboardRouter({
      verifyToken: (_req, _res, next) => next(),
      verifyAdmin: deny,
    }),
  );
  app.use(notFound);
  app.use(errorHandler);

  for (const path of [
    "/api/admin/stats",
    "/api/admin/batches",
    "/api/admin/batches/507f1f77bcf86cd799439011",
    "/api/admin/payments",
    "/api/admin/payments/507f1f77bcf86cd799439011",
  ]) {
    const result = await request(app, path);
    assert.equal(result.status, 403);
  }
});

test("B6A admin stats rejects unsupported months", async () => {
  const allow: RequestHandler = (_req, _res, next) => next();
  const app = express();
  app.use(
    "/api/admin",
    createAdminDashboardRouter({
      verifyToken: allow,
      verifyAdmin: (_req, _res, next) => next(),
    }),
  );
  app.use(notFound);
  app.use(errorHandler);

  const result = await request(app, "/api/admin/stats?months=3");
  assert.equal(result.status, 400);
  assert.equal((result.body as { code?: string }).code, "INVALID_QUERY");
});
