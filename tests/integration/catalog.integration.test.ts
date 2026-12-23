import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import express, { type RequestHandler } from "express";
import type { AddressInfo } from "node:net";
import { Types } from "mongoose";
import type { UserRole } from "../../src/types/enums";
import {
  isDedicatedTestDatabaseUri,
  requireDedicatedTestDatabase,
} from "../helpers/test-database";

const rawTestUri = process.env.MONGODB_TEST_URI?.trim() ?? "";
const skip =
  rawTestUri === ""
    ? "MONGODB_TEST_URI is not set; catalog integration tests skipped."
    : !isDedicatedTestDatabaseUri(rawTestUri)
      ? "MONGODB_TEST_URI must include a dedicated database name ending in _test."
      : false;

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

function testAdminApp(
  createCropRouter: typeof import("../../src/modules/crops/crop.routes").createCropRouter,
  notFound: typeof import("../../src/middlewares/notFound").notFound,
  errorHandler: typeof import("../../src/middlewares/errorHandler").errorHandler,
  AppError: typeof import("../../src/utils/AppError").AppError,
): express.Express {
  const authenticate: RequestHandler = (req, _res, next) => {
    const role = req.header("x-test-role");
    if (role !== "admin" && role !== "user") {
      next(new AppError(401, "Authentication required."));
      return;
    }
    req.user = {
      _id: new Types.ObjectId(),
      email: `${role}@example.test`,
      name: "Integration Test",
      role: role as UserRole,
      isVerified: true,
    };
    next();
  };
  const app = express();
  app.use("/api/crops", createCropRouter({ verifyToken: authenticate }));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

test("catalog API integration: filters, envelopes, visibility, references and privacy", { skip }, async (t) => {
  requireDedicatedTestDatabase(rawTestUri, process.env.MONGODB_URI);
  process.env.MONGODB_URI = rawTestUri;

  const [
    database,
    { createApp },
    { createCropRouter },
    { notFound },
    { errorHandler },
    { AppError },
    { BatchModel },
    { CropModel },
    { UserModel },
    { backfillMissingBatchRefs, inspectBatchReferences },
  ] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/app.js"),
    import("../../src/modules/crops/crop.routes.js"),
    import("../../src/middlewares/notFound.js"),
    import("../../src/middlewares/errorHandler.js"),
    import("../../src/utils/AppError.js"),
    import("../../src/modules/batches/batch.model.js"),
    import("../../src/modules/crops/crop.model.js"),
    import("../../src/modules/users/user.model.js"),
    import("../../src/modules/batches/batch-ref-migration.js"),
  ]);
  const { env } = await import("../../src/config/env.js");
  const { Types: MongooseTypes } = await import("mongoose");

  assert.equal(env.MONGODB_URI, rawTestUri);
  const createdCropIds: Types.ObjectId[] = [];
  const createdUserIds: Types.ObjectId[] = [];
  const createdBatchIds: Types.ObjectId[] = [];
  const marker = randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase();
  let publicServer: ReturnType<ReturnType<typeof createApp>["listen"]> | undefined;

  try {
    await database.connectDatabase();
    const referencePreflight = await inspectBatchReferences();
    assert.equal(referencePreflight.duplicateRefs.length, 0);
    assert.equal(referencePreflight.invalidRefs.length, 0);
    const ensureIndexes = async (model: typeof CropModel | typeof UserModel | typeof BatchModel): Promise<void> => {
      try {
        await model.createIndexes();
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && (error as { code?: number }).code === 85) {
          return;
        }
        throw error;
      }
    };
    await Promise.all([
      ensureIndexes(CropModel),
      ensureIndexes(UserModel),
      ensureIndexes(BatchModel),
    ]);

    const activeCrop = await new CropModel({
      name: `Integration ${marker} Mango`,
      category: "Fruit",
      image: "https://example.test/mango.webp",
      season: "Summer",
      description: "Active catalog crop.",
    }).save();
    createdCropIds.push(activeCrop._id);
    const secondActiveCrop = await new CropModel({
      name: `Integration ${marker} Guava`,
      category: "Fruit",
      image: "https://example.test/guava.webp",
      season: "Summer",
      description: "Second active catalog crop.",
    }).save();
    createdCropIds.push(secondActiveCrop._id);
    const inactiveCrop = await new CropModel({
      name: `Integration ${marker} Inactive`,
      category: "Vegetable",
      image: "https://example.test/inactive.webp",
      season: "Winter",
      description: "Inactive catalog crop.",
      isActive: false,
    }).save();
    createdCropIds.push(inactiveCrop._id);
    const verifiedOperator = await new UserModel({
      name: "Verified Integration Operator",
      email: `verified-${marker.toLowerCase()}@example.test`,
      role: "operator",
      isVerified: true,
    }).save();
    createdUserIds.push(verifiedOperator._id);
    const pendingOperator = await new UserModel({
      name: "Pending Integration Operator",
      email: `pending-${marker.toLowerCase()}@example.test`,
      role: "operator",
      isVerified: false,
    }).save();
    createdUserIds.push(pendingOperator._id);

    const batches: InstanceType<typeof BatchModel>[] = [];
    for (let index = 0; index < 8; index += 1) {
      const batch = await new BatchModel({
        cropId: activeCrop._id,
        cropName: index === 7 ? `Mango ${marker}` : "Mango",
        category: index % 2 === 0 ? "Fruit" : "Vegetable",
        title: index === 7 ? "Ordinary title without marker" : `Integration ${marker} harvest ${index}`,
        description: "Catalog integration batch.",
        image: "https://example.test/batch.webp",
        district: index % 2 === 0 ? "Rajshahi" : "Dhaka",
        harvestDate: index === 0
          ? new Date("2020-01-01T00:00:00.000Z")
          : new Date(Date.UTC(2027, 0, index + 1)),
        totalKg: 20,
        availableKg: 20,
        pricePerKg: 100 + index,
        minOrderKg: 1,
        deliveryCharge: 0,
        status: "open",
        operatorName: index === 0 ? "Pending Integration Operator" : "Verified Integration Operator",
        operatorEmail: index === 0 ? pendingOperator.email : verifiedOperator.email,
        farmName: "Integration Farm",
      }).save();
      batches.push(batch);
      createdBatchIds.push(batch._id);
    }
    batches[0]!.availableKg = 0;
    await batches[0]!.save();
    const originalBatchRef = batches[0]!.batchRef;

    const closedBatch = await new BatchModel({
      cropId: activeCrop._id,
      cropName: "Mango",
      category: "Fruit",
      title: `Integration ${marker} closed`,
      description: "Not publicly visible.",
      image: "https://example.test/closed.webp",
      district: "Rajshahi",
      harvestDate: new Date("2027-01-01T00:00:00.000Z"),
      totalKg: 20,
      availableKg: 20,
      pricePerKg: 100,
      minOrderKg: 1,
      deliveryCharge: 0,
      status: "dispatched",
      operatorName: "Verified Integration Operator",
      operatorEmail: verifiedOperator.email,
      farmName: "Integration Farm",
    }).save();
    createdBatchIds.push(closedBatch._id);

    const legacyId = new MongooseTypes.ObjectId();
    await BatchModel.collection.insertOne({
      _id: legacyId,
      cropId: activeCrop._id,
      cropName: "Mango",
      category: "Fruit",
      title: `Integration ${marker} legacy`,
      description: "Legacy record for reference migration.",
      image: "https://example.test/legacy.webp",
      district: "Rajshahi",
      harvestDate: new Date("2027-07-01T00:00:00.000Z"),
      totalKg: 20,
      availableKg: 20,
      pricePerKg: 100,
      minOrderKg: 1,
      deliveryCharge: 0,
      status: "open",
      operatorName: "Verified Integration Operator",
      operatorEmail: verifiedOperator.email,
      farmName: "Integration Farm",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    createdBatchIds.push(legacyId);
    const backfilledCount = await backfillMissingBatchRefs(10);
    assert.ok(backfilledCount >= 1);
    const migratedLegacy = await BatchModel.findById(legacyId).select("batchRef").lean().exec();
    assert.match(migratedLegacy?.batchRef ?? "", /^KH-B-\d{4}-[A-Z2-7]{10}$/);
    const legacyRef = migratedLegacy?.batchRef;
    assert.equal(await backfillMissingBatchRefs(10), 0);
    const afterRetry = await BatchModel.findById(legacyId).select("batchRef").lean().exec();
    assert.equal(afterRetry?.batchRef, legacyRef);
    const existingBatch = await BatchModel.findById(batches[0]!._id).select("batchRef").lean().exec();
    assert.equal(existingBatch?.batchRef, originalBatchRef);

    await t.test("batch reference unique index rejects duplicate references", async () => {
      const source = batches[0]!;
      const duplicate = {
        ...source.toObject(),
        _id: new MongooseTypes.ObjectId(),
      };
      await assert.rejects(
        BatchModel.collection.insertOne(duplicate),
        (error: unknown) =>
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === 11000,
      );
    });

    const app = createApp();
    publicServer = app.listen(0, "127.0.0.1");
    await once(publicServer, "listening");
    const publicAddress = publicServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${publicAddress.port}`;

    await t.test("crops: public active-only, strict projection, and authenticated inactive access", async () => {
      const publicResponse = await fetch(
        `${baseUrl}/api/crops?search=${marker}&category=Fruit&sort=name-desc`,
      );
      assert.equal(publicResponse.status, 200);
      const publicBody = await publicResponse.json() as {
        success: boolean;
        data: { items: Array<Record<string, unknown>>; pagination: Record<string, number> };
      };
      assert.equal(publicBody.success, true);
      assert.equal(publicBody.data.items.length, 2);
      assert.equal(publicBody.data.items.every((item) => item.isActive === true), true);
      assert.deepEqual(Object.keys(publicBody.data.items[0]!).sort(), [
        "_id", "category", "createdAt", "description", "image", "isActive", "name", "season", "updatedAt",
      ]);
      assert.equal(publicBody.data.pagination.total, 2);
      assert.equal(publicBody.data.pagination.totalPages, 1);

      const inactiveResponse = await fetch(`${baseUrl}/api/crops?search=${marker}&includeInactive=true`);
      assert.equal(inactiveResponse.status, 401);

      const adminApp = testAdminApp(createCropRouter, notFound, errorHandler, AppError);
      await withServer(adminApp, async (adminBaseUrl) => {
        const forbidden = await fetch(
          `${adminBaseUrl}/api/crops?search=${marker}&includeInactive=true`,
          { headers: { "x-test-role": "user" } },
        );
        assert.equal(forbidden.status, 403);

        const allowed = await fetch(
          `${adminBaseUrl}/api/crops?search=${marker}&includeInactive=true`,
          { headers: { "x-test-role": "admin" } },
        );
        assert.equal(allowed.status, 200);
        const adminBody = await allowed.json() as {
          data: { items: Array<Record<string, unknown>>; pagination: Record<string, number> };
        };
        assert.equal(adminBody.data.items.length, 3);
        assert.equal(adminBody.data.items.some((item) => item.isActive === false), true);
      });
    });

    await t.test("batches: exact homepage envelope, Mongo pagination, sold-out/past visibility and filters", async () => {
      const response = await fetch(
        `${baseUrl}/api/batches?search=${marker}&limit=6`,
      );
      assert.equal(response.status, 200);
      const body = await response.json() as {
        batches: Array<Record<string, unknown>>;
        total: number;
        page: number;
        limit: number;
        totalPages: number;
      };
      assert.deepEqual(Object.keys(body).sort(), ["batches", "limit", "page", "total", "totalPages"]);
      assert.equal(body.batches.length, 6);
      assert.equal(body.total, 9);
      assert.equal(body.page, 1);
      assert.equal(body.limit, 6);
      assert.equal(body.totalPages, 2);
      assert.equal(body.batches.some((item) => item.status !== "open"), false);
      assert.equal(body.batches.some((item) => item.operatorVerified === true), true);
      assert.equal(body.batches.some((item) => item.operatorVerified === false), true);
      assert.equal(body.batches.some((item) => "operatorEmail" in item || "buyerEmail" in item), false);

      const all = await fetch(`${baseUrl}/api/batches?search=${marker}&limit=100`);
      const allBody = await all.json() as { batches: Array<Record<string, unknown>>; total: number };
      assert.equal(allBody.total, 9);
      assert.equal(allBody.batches.some((item) => item.isSoldOut === true), true);
      assert.equal(allBody.batches.some((item) =>
        new Date(String(item.harvestDate)).getUTCFullYear() === 2020,
      ), true);
      assert.deepEqual(Object.keys(allBody.batches[0]!).sort(), [
        "_id", "availableKg", "batchRef", "category", "createdAt", "cropId", "cropName",
        "deliveryCharge", "description", "district", "farmName", "harvestDate", "image",
        "isSoldOut", "minOrderKg", "operatorName", "operatorVerified", "pricePerKg",
        "status", "title", "totalKg", "updatedAt",
      ]);

      const filtered = await fetch(
        `${baseUrl}/api/batches?search=${marker}&category=Fruit&district=Rajshahi&sort=price-asc&limit=100`,
      );
      const filteredBody = await filtered.json() as { batches: Array<Record<string, unknown>>; total: number };
      assert.equal(filteredBody.total, 5);
      assert.equal(filteredBody.batches.every((item) =>
        item.category === "Fruit" && item.district === "Rajshahi",
      ), true);
      assert.equal(
        Number(filteredBody.batches[0]?.pricePerKg) <= Number(filteredBody.batches[1]?.pricePerKg),
        true,
      );

      const secondPage = await fetch(`${baseUrl}/api/batches?search=${marker}&page=2&limit=3`);
      const secondPageBody = await secondPage.json() as { batches: unknown[]; total: number; totalPages: number };
      assert.equal(secondPageBody.batches.length, 3);
      assert.equal(secondPageBody.total, 9);
      assert.equal(secondPageBody.totalPages, 3);

      const literalSearch = await fetch(
        `${baseUrl}/api/batches?search=${encodeURIComponent(`${marker}.*`)}`,
      );
      const literalBody = await literalSearch.json() as { batches: unknown[]; total: number };
      assert.equal(literalBody.total, 0);
      assert.equal(literalBody.batches.length, 0);
    });

    await t.test("batch detail resolves ObjectId and batchRef, and hides private fields", async () => {
      const batch = batches[0]!;
      for (const identifier of [batch._id.toString(), batch.batchRef!]) {
        const response = await fetch(`${baseUrl}/api/batches/${identifier}`);
        assert.equal(response.status, 200);
        const body = await response.json() as {
          success: boolean;
          data: Record<string, unknown>;
        };
        assert.equal(body.success, true);
        assert.equal(body.data.operatorVerified, false);
        assert.equal(body.data.isSoldOut, true);
        assert.equal("operatorEmail" in body.data, false);
        assert.equal("buyerEmail" in body.data, false);
        assert.equal("payments" in body.data, false);
      }

      const invalid = await fetch(`${baseUrl}/api/batches/invalid`);
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json() as { code: string }).code, "INVALID_ID");

      const missing = await fetch(`${baseUrl}/api/batches/${new MongooseTypes.ObjectId().toString()}`);
      assert.equal(missing.status, 404);
      assert.equal((await missing.json() as { code: string }).code, "NOT_FOUND");

      const nonPublic = await fetch(`${baseUrl}/api/batches/${closedBatch.batchRef}`);
      assert.equal(nonPublic.status, 404);
    });

    await t.test("invalid catalog filters return safe validation details", async () => {
      for (const url of [
        "/api/crops?sort=bad",
        "/api/crops?category=bad",
        "/api/batches?limit=101",
        "/api/batches?district=Unknown",
        "/api/batches?unknown=1",
      ]) {
        const response = await fetch(`${baseUrl}${url}`);
        assert.equal(response.status, 400);
        const body = await response.json() as { success: boolean; code: string; details: unknown[] };
        assert.equal(body.success, false);
        assert.equal(body.code, "INVALID_QUERY");
        assert.ok(body.details.length > 0);
      }
    });
  } finally {
    if (publicServer !== undefined) {
      await new Promise<void>((resolve) => publicServer!.close(() => resolve()));
    }
    if (createdBatchIds.length > 0) {
      await BatchModel.deleteMany({ _id: { $in: createdBatchIds } });
    }
    if (createdCropIds.length > 0) {
      await CropModel.deleteMany({ _id: { $in: createdCropIds } });
    }
    if (createdUserIds.length > 0) {
      await UserModel.deleteMany({ _id: { $in: createdUserIds } });
    }
    await database.disconnectDatabase();
  }
});
