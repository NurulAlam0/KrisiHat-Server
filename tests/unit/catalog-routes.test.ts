import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express, { type RequestHandler } from "express";
import type { AddressInfo } from "node:net";
import { Types } from "mongoose";
import { createApp } from "../../src/app";
import { errorHandler } from "../../src/middlewares/errorHandler";
import { notFound } from "../../src/middlewares/notFound";
import { createCropRouter } from "../../src/modules/crops/crop.routes";
import type { UserRole } from "../../src/types/enums";
import { CropModel } from "../../src/modules/crops/crop.model";

async function withAppServer(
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

function routeTestApp(cropRouter = createCropRouter()): express.Express {
  const app = express();
  app.use("/api/crops", cropRouter);
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

function testIdentity(role: UserRole): RequestHandler {
  return (req, _res, next) => {
    req.user = {
      _id: new Types.ObjectId(),
      email: `${role}@example.test`,
      name: "Catalog Test",
      role,
      isVerified: true,
    };
    next();
  };
}

test("mounted catalog routes return stable query and identifier errors", async () => {
  await withAppServer(createApp(), async (baseUrl) => {
    const invalidQuery = await fetch(`${baseUrl}/api/batches?limit=101`);
    assert.equal(invalidQuery.status, 400);
    const queryBody = (await invalidQuery.json()) as Record<string, unknown>;
    assert.equal(queryBody.success, false);
    assert.equal(queryBody.code, "INVALID_QUERY");
    assert.ok(Array.isArray(queryBody.details));

    const invalidId = await fetch(`${baseUrl}/api/batches/not-a-batch-id`);
    assert.equal(invalidId.status, 400);
    const idBody = (await invalidId.json()) as Record<string, unknown>;
    assert.equal(idBody.code, "INVALID_ID");
  });
});

test("inactive crop access requires authentication and the admin role", async () => {
  const noIdentity = createCropRouter({
    verifyToken: (_req, _res, next) => next(),
  });
  await withAppServer(routeTestApp(noIdentity), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/crops?includeInactive=true`);
    assert.equal(response.status, 401);
  });

  const buyerIdentity = createCropRouter({ verifyToken: testIdentity("user") });
  await withAppServer(routeTestApp(buyerIdentity), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/crops?includeInactive=true`);
    assert.equal(response.status, 403);
  });
});

test("database dependency errors return safe 503 details without leaking internals", async () => {
  const networkError = new Error("mongodb://private-host/secret");
  networkError.name = "MongoNetworkError";
  const failingQuery = {
    select() { return this; },
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    lean() { return this; },
    async exec() { throw networkError; },
  };
  const failingCropModel = {
    find: () => failingQuery,
    countDocuments: () => ({ exec: async () => { throw networkError; } }),
  };
  const app = routeTestApp(
    createCropRouter({ cropModel: failingCropModel as unknown as typeof CropModel }),
  );

  await withAppServer(app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/crops`);
    assert.equal(response.status, 503);
    const raw = await response.text();
    assert.equal(raw.includes("private-host"), false);
    const body = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(body.code, "DEPENDENCY_UNAVAILABLE");
    assert.equal(body.message, "Catalog data is temporarily unavailable.");
    assert.equal("details" in body, false);
    assert.equal("stack" in body, false);
  });
});

test("invalid query errors preserve the legacy envelope and include safe field details", async () => {
  await withAppServer(routeTestApp(), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/crops?sort=created-desc`);
    assert.equal(response.status, 400);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.success, false);
    assert.equal(body.code, "INVALID_QUERY");
    assert.equal(body.message, "One or more query parameters are invalid.");
    assert.deepEqual(body.details, [{ field: "sort", issue: "Must be name-asc or name-desc." }]);
  });
});
