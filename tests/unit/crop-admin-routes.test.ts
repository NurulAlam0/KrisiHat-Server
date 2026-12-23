import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express, { type RequestHandler } from "express";
import type { AddressInfo } from "node:net";
import { Types, type ClientSession } from "mongoose";
import { errorHandler } from "../../src/middlewares/errorHandler";
import { notFound } from "../../src/middlewares/notFound";
import { createCropRouter } from "../../src/modules/crops/crop.routes";
import { CropModel, type Crop } from "../../src/modules/crops/crop.model";
import { BatchModel } from "../../src/modules/batches/batch.model";
import type { CropWriteInput } from "../../src/modules/crops/crop-input";
import { AppError } from "../../src/utils/AppError";
import type { UserRole } from "../../src/types/enums";

interface MemoryCrop extends Crop {
  _id: Types.ObjectId;
  __v: number;
}

class TestQuery<T> {
  constructor(private readonly run: () => Promise<T> | T) {}

  select(): this {
    return this;
  }

  sort(): this {
    return this;
  }

  skip(): this {
    return this;
  }

  limit(): this {
    return this;
  }

  lean(): this {
    return this;
  }

  session(): this {
    return this;
  }

  async exec(): Promise<T> {
    return this.run();
  }
}

interface MemoryCropModel {
  readonly documents: MemoryCrop[];
  create(input: CropWriteInput): Promise<MemoryCrop>;
  find(filter: Record<string, unknown>): TestQuery<MemoryCrop[]>;
  countDocuments(filter: Record<string, unknown>): TestQuery<number>;
  findByIdAndUpdate(
    id: Types.ObjectId,
    update: { $set: Partial<CropWriteInput> },
  ): TestQuery<MemoryCrop | null>;
  updateOne(
    filter: { _id: Types.ObjectId },
    update: { $inc: { __v: number } },
  ): TestQuery<{ matchedCount: number }>;
  deleteOne(filter: { _id: Types.ObjectId }): TestQuery<{ deletedCount: number }>;
}

const APPROVED_ORIGIN = "https://images.example.test";

function cropInput(overrides: Partial<CropWriteInput> = {}): CropWriteInput {
  return {
    name: "Himsagar Mango",
    category: "Fruit",
    image: `${APPROVED_ORIGIN}/himsagar.webp`,
    season: "May to July",
    description: "Seasonal mango from Rajshahi.",
    isActive: true,
    ...overrides,
  };
}

function makeCrop(input: Partial<Crop> = {}): MemoryCrop {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    _id: new Types.ObjectId(),
    __v: 0,
    name: "Himsagar Mango",
    category: "Fruit",
    image: `${APPROVED_ORIGIN}/himsagar.webp`,
    season: "May to July",
    description: "Seasonal mango from Rajshahi.",
    isActive: true,
    createdAt: now,
    updatedAt: now,
    ...input,
  };
}

function duplicateKeyError(): Error & { code: number } {
  return Object.assign(new Error("duplicate key"), { code: 11000 });
}

function makeMemoryCropModel(initial: MemoryCrop[] = []): MemoryCropModel {
  const documents = [...initial];
  return {
    documents,
    async create(input) {
      if (documents.some((crop) => crop.name === input.name)) throw duplicateKeyError();
      const crop = makeCrop(input);
      documents.push(crop);
      return crop;
    },
    find(filter) {
      return new TestQuery(() => {
        let results = [...documents];
        if (typeof filter.isActive === "boolean") {
          results = results.filter((crop) => crop.isActive === filter.isActive);
        }
        if (typeof filter.category === "string") {
          results = results.filter((crop) => crop.category === filter.category);
        }
        const name = filter.name as { $regex?: RegExp } | undefined;
        if (name?.$regex) results = results.filter((crop) => name.$regex!.test(crop.name));
        return results.map(({ __v: _version, ...crop }) => crop as MemoryCrop);
      });
    },
    countDocuments(filter) {
      return new TestQuery(async () => (await this.find(filter).exec()).length);
    },
    findByIdAndUpdate(id, update) {
      return new TestQuery(() => {
        const crop = documents.find((item) => item._id.equals(id));
        if (!crop) return null;
        if (
          update.$set.name !== undefined &&
          documents.some((item) => item !== crop && item.name === update.$set.name)
        ) {
          throw duplicateKeyError();
        }
        Object.assign(crop, update.$set, { updatedAt: new Date() });
        return crop;
      });
    },
    updateOne(filter, update) {
      return new TestQuery(() => {
        const crop = documents.find((item) => item._id.equals(filter._id));
        if (!crop) return { matchedCount: 0 };
        crop.__v += update.$inc.__v;
        return { matchedCount: 1 };
      });
    },
    deleteOne(filter) {
      return new TestQuery(() => {
        const index = documents.findIndex((crop) => crop._id.equals(filter._id));
        if (index < 0) return { deletedCount: 0 };
        documents.splice(index, 1);
        return { deletedCount: 1 };
      });
    },
  };
}

function makeBatchModel(count: number) {
  return {
    countDocuments: () => new TestQuery(() => count),
  };
}

function authForTest(): RequestHandler {
  return (req, _res, next) => {
    const authorization = req.header("authorization");
    if (authorization !== "Bearer admin" && authorization !== "Bearer user") {
      next(new AppError(401, "Authentication required."));
      return;
    }

    const role: UserRole = authorization === "Bearer admin" ? "admin" : "user";
    req.user = {
      _id: new Types.ObjectId(),
      email: `${role}@example.test`,
      name: "Crop API Test",
      role,
      isVerified: true,
    };
    next();
  };
}

function makeSession(): ClientSession {
  return {
    withTransaction: async (callback: () => Promise<void>) => callback(),
    endSession: async () => undefined,
  } as unknown as ClientSession;
}

function makeApp(
  cropModel: MemoryCropModel,
  batchCount = 0,
  imageAllowedOrigins: readonly string[] = [APPROVED_ORIGIN],
): express.Express {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/crops",
    createCropRouter({
      cropModel: cropModel as unknown as typeof CropModel,
      batchModel: makeBatchModel(batchCount) as unknown as typeof BatchModel,
      verifyToken: authForTest(),
      imageAllowedOrigins,
      startSession: async () => makeSession(),
    }),
  );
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
  method: "POST" | "PATCH" | "DELETE" | "GET",
  path: string,
  options: { token?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.authorization = options.token;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

test("all crop mutations require authentication and the admin role", async () => {
  const cropId = new Types.ObjectId().toString();
  const operations = [
    { method: "POST" as const, path: "/api/crops", body: cropInput() },
    { method: "PATCH" as const, path: `/api/crops/${cropId}`, body: { isActive: false } },
    { method: "DELETE" as const, path: `/api/crops/${cropId}` },
  ];

  await withServer(makeApp(makeMemoryCropModel()), async (baseUrl) => {
    for (const operation of operations) {
      const missing = await request(baseUrl, operation.method, operation.path, {
        body: operation.body,
      });
      assert.equal(missing.status, 401);

      const invalid = await request(baseUrl, operation.method, operation.path, {
        token: "Bearer invalid",
        body: operation.body,
      });
      assert.equal(invalid.status, 401);

      const buyer = await request(baseUrl, operation.method, operation.path, {
        token: "Bearer user",
        body: operation.body,
      });
      assert.equal(buyer.status, 403);
    }
  });
});

test("admin crop creation validates fields and returns the documented crop envelope", async () => {
  const model = makeMemoryCropModel();
  await withServer(makeApp(model), async (baseUrl) => {
    const response = await request(baseUrl, "POST", "/api/crops", {
      token: "Bearer admin",
      body: { ...cropInput(), isActive: undefined },
    });
    assert.equal(response.status, 201);
    const body = await response.json() as {
      success: boolean;
      data: { crop: Record<string, unknown> };
    };
    assert.equal(body.success, true);
    assert.equal(body.data.crop.isActive, true);
    assert.deepEqual(Object.keys(body.data.crop).sort(), [
      "_id", "category", "createdAt", "description", "image", "isActive", "name", "season", "updatedAt",
    ]);

    const invalidBodies = [
      { ...cropInput(), unsupported: "value" },
      { ...cropInput(), category: "fruit" },
      { ...cropInput(), name: "x" },
      { ...cropInput(), season: " ".repeat(81) },
      { ...cropInput(), image: "http://images.example.test/crop.webp" },
      { ...cropInput(), image: "https://unapproved.example.test/crop.webp" },
      { ...cropInput(), isActive: "false" },
      { name: "Missing description", category: "Fruit", image: cropInput().image, season: "Summer" },
    ];
    for (const invalidBody of invalidBodies) {
      const invalid = await request(baseUrl, "POST", "/api/crops", {
        token: "Bearer admin",
        body: invalidBody,
      });
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json() as { code: string }).code, "VALIDATION_ERROR");
    }

    await withServer(makeApp(makeMemoryCropModel(), 0, []), async (noPolicyBaseUrl) => {
      const noPolicy = await request(noPolicyBaseUrl, "POST", "/api/crops", {
        token: "Bearer admin",
        body: cropInput(),
      });
      assert.equal(noPolicy.status, 503);
      assert.equal(
        (await noPolicy.json() as { code: string }).code,
        "IMAGE_POLICY_NOT_CONFIGURED",
      );
    });
  });
});

test("duplicate crop names return 409 and partial updates accept only allowlisted fields", async () => {
  const existing = makeCrop();
  const second = makeCrop({ name: "Guava", category: "Fruit" });
  const model = makeMemoryCropModel([existing, second]);
  await withServer(makeApp(model), async (baseUrl) => {
    const duplicateCreate = await request(baseUrl, "POST", "/api/crops", {
      token: "Bearer admin",
      body: cropInput(),
    });
    assert.equal(duplicateCreate.status, 409);
    assert.equal((await duplicateCreate.json() as { code: string }).code, "DUPLICATE_RESOURCE");

    const duplicateUpdate = await request(baseUrl, "PATCH", `/api/crops/${second._id}`, {
      token: "Bearer admin",
      body: { name: existing.name },
    });
    assert.equal(duplicateUpdate.status, 409);
    assert.equal((await duplicateUpdate.json() as { code: string }).code, "DUPLICATE_RESOURCE");

    const updated = await request(baseUrl, "PATCH", `/api/crops/${existing._id}`, {
      token: "Bearer admin",
      body: { isActive: false, season: "June" },
    });
    assert.equal(updated.status, 200);
    const body = await updated.json() as { data: { crop: Record<string, unknown> } };
    assert.equal(body.data.crop.name, existing.name);
    assert.equal(body.data.crop.isActive, false);
    assert.equal(body.data.crop.season, "June");

    const unsupported = await request(baseUrl, "PATCH", `/api/crops/${existing._id}`, {
      token: "Bearer admin",
      body: { _id: new Types.ObjectId().toString() },
    });
    assert.equal(unsupported.status, 400);
    assert.equal((await unsupported.json() as { code: string }).code, "VALIDATION_ERROR");
  });
});

test("crop updates and deletes return stable errors for invalid or missing IDs", async () => {
  await withServer(makeApp(makeMemoryCropModel()), async (baseUrl) => {
    for (const method of ["PATCH", "DELETE"] as const) {
      const invalid = await request(baseUrl, method, "/api/crops/not-an-object-id", {
        token: "Bearer admin",
        ...(method === "PATCH" ? { body: { isActive: false } } : {}),
      });
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json() as { code: string }).code, "INVALID_ID");

      const missing = await request(baseUrl, method, `/api/crops/${new Types.ObjectId()}`, {
        token: "Bearer admin",
        ...(method === "PATCH" ? { body: { isActive: false } } : {}),
      });
      assert.equal(missing.status, 404);
      assert.equal((await missing.json() as { code: string }).code, "NOT_FOUND");
    }
  });
});

test("crop deletion blocks referenced crops with a safe batch count and deletes unused crops transactionally", async () => {
  const inUse = makeCrop();
  const inUseModel = makeMemoryCropModel([inUse]);
  await withServer(makeApp(inUseModel, 3), async (baseUrl) => {
    const response = await request(baseUrl, "DELETE", `/api/crops/${inUse._id}`, {
      token: "Bearer admin",
    });
    assert.equal(response.status, 409);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.code, "CROP_IN_USE");
    assert.equal(body.batchCount, 3);
    assert.equal(inUseModel.documents.length, 1);
  });

  const unused = makeCrop();
  const unusedModel = makeMemoryCropModel([unused]);
  await withServer(makeApp(unusedModel), async (baseUrl) => {
    const response = await request(baseUrl, "DELETE", `/api/crops/${unused._id}`, {
      token: "Bearer admin",
    });
    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");
    assert.equal(unusedModel.documents.length, 0);
  });
});

test("public crop listing keeps B1 active-only and admin inactive behavior", async () => {
  const model = makeMemoryCropModel([
    makeCrop({ name: "Active Mango", isActive: true }),
    makeCrop({ name: "Inactive Mango", isActive: false }),
  ]);
  await withServer(makeApp(model), async (baseUrl) => {
    const publicResponse = await request(baseUrl, "GET", "/api/crops");
    assert.equal(publicResponse.status, 200);
    const publicBody = await publicResponse.json() as {
      success: boolean;
      data: { items: Array<Record<string, unknown>>; pagination: Record<string, number> };
    };
    assert.equal(publicBody.success, true);
    assert.deepEqual(publicBody.data.items.map((crop) => crop.name), ["Active Mango"]);
    assert.deepEqual(Object.keys(publicBody).sort(), ["data", "success"]);
    assert.deepEqual(Object.keys(publicBody.data).sort(), ["items", "pagination"]);
    assert.deepEqual(Object.keys(publicBody.data.items[0]!).sort(), [
      "_id", "category", "createdAt", "description", "image", "isActive", "name", "season", "updatedAt",
    ]);
    assert.deepEqual(publicBody.data.pagination, {
      page: 1,
      limit: 9,
      total: 1,
      totalPages: 1,
    });
    assert.equal(publicBody.data.pagination.total, 1);

    const forbidden = await request(baseUrl, "GET", "/api/crops?includeInactive=true", {
      token: "Bearer user",
    });
    assert.equal(forbidden.status, 403);

    const adminResponse = await request(baseUrl, "GET", "/api/crops?includeInactive=true", {
      token: "Bearer admin",
    });
    assert.equal(adminResponse.status, 200);
    const adminBody = await adminResponse.json() as {
      data: { items: Array<Record<string, unknown>>; pagination: Record<string, number> };
    };
    assert.equal(adminBody.data.items.length, 2);
    assert.equal(adminBody.data.pagination.total, 2);
  });
});

test("crop database failures return safe dependency errors", async () => {
  const model = makeMemoryCropModel();
  model.create = async () => {
    throw Object.assign(new Error("mongodb://private-host/secret"), {
      name: "MongoServerSelectionError",
    });
  };
  await withServer(makeApp(model), async (baseUrl) => {
    const response = await request(baseUrl, "POST", "/api/crops", {
      token: "Bearer admin",
      body: cropInput(),
    });
    assert.equal(response.status, 503);
    const raw = await response.text();
    assert.equal(raw.includes("private-host"), false);
    assert.equal(raw.includes("secret"), false);
    assert.equal((JSON.parse(raw) as { code: string }).code, "DEPENDENCY_UNAVAILABLE");
  });
});
