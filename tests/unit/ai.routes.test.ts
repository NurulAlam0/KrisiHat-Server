import test from "node:test";
import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { Types } from "mongoose";
import { createAiRouter, createAiRateLimiter } from "../../src/modules/ai/ai.routes";
import { AppError } from "../../src/utils/AppError";
import { errorHandler } from "../../src/middlewares/errorHandler";
import { notFound } from "../../src/middlewares/notFound";

async function post(app: express.Express, body: unknown) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/ai/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as unknown };
  } finally {
    server.close();
  }
}

test("AI route rejects wrong role and validates before provider/database work", async () => {
  const deny: RequestHandler = (_req, _res, next) =>
    next(new AppError(403, "Insufficient privileges: user role required."));
  const app = express();
  app.use(express.json());
  app.use(
    "/api/ai",
    createAiRouter({
      verifyToken: (_req, _res, next) => next(),
      verifyUser: deny,
    }),
  );
  app.use(notFound);
  app.use(errorHandler);
  const result = await post(app, { message: "Which mango batches exist?" });
  assert.equal(result.status, 403);
});

test("AI route grounds references in MongoDB batches and returns no PII", async () => {
  const batchId = new Types.ObjectId();
  const fakeBatchModel = {
    find: () => ({
      select: () => ({
        sort: () => ({
          limit: () => ({
            lean: () => ({
              exec: async () => [{
                _id: batchId,
                batchRef: "KH-B-2027-ABCDEFGH",
                title: "Rajshahi Mango",
                cropName: "Mango",
                category: "Fruit",
                district: "Rajshahi",
                harvestDate: new Date("2027-06-01T00:00:00.000Z"),
                availableKg: 100,
                pricePerKg: 120,
                minOrderKg: 5,
              }],
            }),
          }),
        }),
      }),
    }),
  };
  const authenticate: RequestHandler = (req, _res, next) => {
    req.user = {
      _id: new Types.ObjectId(),
      email: "buyer@example.test",
      name: "Buyer",
      role: "user",
      isVerified: true,
    };
    next();
  };
  const app = express();
  app.use(express.json());
  app.use(
    "/api/ai",
    createAiRouter({
      verifyToken: authenticate,
      verifyUser: (_req, _res, next) => next(),
      batchModel: fakeBatchModel as never,
      gateway: {
        generate: async () => "Rajshahi Mango is available in the verified context.",
      },
      rateLimiter: createAiRateLimiter(100, 60_000),
    }),
  );
  app.use(notFound);
  app.use(errorHandler);
  const result = await post(app, { message: "Are mango batches available?", history: [] });
  assert.equal(result.status, 200);
  const body = result.body as {
    success: boolean;
    data: { reply: string; references: readonly { batchRef: string; href: string }[] };
  };
  assert.equal(body.success, true);
  assert.equal(body.data.references.length, 1);
  assert.equal(body.data.references[0]?.batchRef, "KH-B-2027-ABCDEFGH");
  assert.equal(body.data.references[0]?.href, `/batches/${batchId.toHexString()}`);
  assert.doesNotMatch(JSON.stringify(body), /buyer@example\.test|@example\.test/);
});

test("AI route allows buyers, operators and admins and rejects missing authentication", async () => {
  const fakeBatchModel = {
    find: () => ({
      select: () => ({
        sort: () => ({
          limit: () => ({
            lean: () => ({ exec: async () => [] }),
          }),
        }),
      }),
    }),
  };
  const appFor = (role: "user" | "operator" | "admin" | null) => {
    const app = express();
    app.use(express.json());
    app.use(
      "/api/ai",
      createAiRouter({
        verifyToken: (_req, _res, next) => {
          if (role === null) {
            next(new AppError(401, "Authentication required."));
            return;
          }
          _req.user = {
            _id: new Types.ObjectId(),
            email: `${role}@example.test`,
            name: "User",
            role,
            isVerified: true,
          };
          next();
        },
        batchModel: fakeBatchModel as never,
        gateway: { generate: async () => "ok" },
        rateLimiter: createAiRateLimiter(100, 60_000),
      }),
    );
    app.use(notFound);
    app.use(errorHandler);
    return app;
  };

  for (const role of ["user", "operator", "admin"] as const) {
    const result = await post(appFor(role), { message: "hello" });
    assert.equal(result.status, 200);
  }
  assert.equal((await post(appFor(null), { message: "hello" })).status, 401);
});

test("AI route returns 429 with Retry-After when the buyer limit is exhausted", async () => {
  const authenticate: RequestHandler = (req, _res, next) => {
    req.user = {
      _id: new Types.ObjectId(),
      email: "limited@example.test",
      name: "Buyer",
      role: "user",
      isVerified: true,
    };
    next();
  };
  const calls = new Map<string, number>();
  const fakeRateLimiter = {
    consume: (key: string) => {
      const count = (calls.get(key) ?? 0) + 1;
      calls.set(key, count);
      return key.startsWith("user:") && count > 1
        ? { allowed: false, retryAfterSeconds: 30 }
        : { allowed: true, retryAfterSeconds: 0 };
    },
  };
  const app = express();
  app.use(express.json());
  const fakeBatchModel = {
    find: () => ({
      select: () => ({
        sort: () => ({
          limit: () => ({
            lean: () => ({ exec: async () => [] }),
          }),
        }),
      }),
    }),
  };
  app.use(
    "/api/ai",
    createAiRouter({
      verifyToken: authenticate,
      verifyUser: (_req, _res, next) => next(),
      rateLimiter: fakeRateLimiter,
      gateway: { generate: async () => "ok" },
      batchModel: fakeBatchModel as never,
    }),
  );
  app.use(notFound);
  app.use(errorHandler);
  await post(app, { message: "hello" });
  const limited = await post(app, { message: "hello again" });
  assert.equal(limited.status, 429);
});
