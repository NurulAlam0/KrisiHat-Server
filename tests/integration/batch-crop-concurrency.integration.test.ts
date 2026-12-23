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
    ? "MONGODB_TEST_URI is not set; batch/crop concurrency test skipped."
    : !isDedicatedTestDatabaseUri(rawTestUri)
      ? "MONGODB_TEST_URI must include a dedicated database name ending in _test."
      : false;

test("crop deletion and batch creation coordinate through a transaction lock", { skip }, async (t) => {
  requireDedicatedTestDatabase(rawTestUri, process.env.MONGODB_URI);
  process.env.MONGODB_URI = rawTestUri;

  const [
    mongoose,
    database,
    { createCropRouter },
    { createBatchManagementRouter },
    { errorHandler },
    { notFound },
    { AppError },
    { BatchModel },
    { CropModel },
    { UserModel },
  ] = await Promise.all([
    import("mongoose"),
    import("../../src/config/database.js"),
    import("../../src/modules/crops/crop.routes.js"),
    import("../../src/modules/batches/batch-management.routes.js"),
    import("../../src/middlewares/errorHandler.js"),
    import("../../src/middlewares/notFound.js"),
    import("../../src/utils/AppError.js"),
    import("../../src/modules/batches/batch.model.js"),
    import("../../src/modules/crops/crop.model.js"),
    import("../../src/modules/users/user.model.js"),
  ]);
  const { env } = await import("../../src/config/env.js");
  assert.equal(env.MONGODB_URI, rawTestUri);

  const marker = randomUUID().replace(/-/g, "").slice(0, 12).toLowerCase();
  const operatorId = new Types.ObjectId();
  const operatorEmail = `operator-${marker}@example.test`;
  const createdCropIds: Types.ObjectId[] = [];
  const createdBatchIds: Types.ObjectId[] = [];
  let server: ReturnType<express.Express["listen"]> | undefined;

  const authenticate: RequestHandler = (req, _res, next) => {
    const token = req.header("authorization");
    const isAdmin = token === "Bearer admin";
    if (!isAdmin && token !== "Bearer operator") {
      next(new AppError(401, "Authentication required."));
      return;
    }
    req.user = {
      _id: isAdmin ? new Types.ObjectId() : operatorId,
      email: isAdmin ? `admin-${marker}@example.test` : operatorEmail,
      name: isAdmin ? "Integration Admin" : "Integration Operator",
      role: (isAdmin ? "admin" : "operator") as UserRole,
      isVerified: true,
    };
    next();
  };

  try {
    await database.connectDatabase();
    const hello = await mongoose.default.connection.db?.admin().command({ hello: 1 });
    if (typeof hello?.setName !== "string") {
      t.skip("Configured MongoDB test deployment is not a replica set; transactions are unavailable.");
      return;
    }

    await Promise.all([
      UserModel.createIndexes(),
      CropModel.createIndexes(),
      BatchModel.createIndexes(),
    ]);
    const operator = await UserModel.create({
      _id: operatorId,
      name: "Integration Operator",
      email: operatorEmail,
      role: "operator",
      isVerified: true,
      farmName: "Integration Farm",
    });
    const crop = await CropModel.create({
      name: `Concurrency ${marker}`,
      category: "Fruit",
      image: "https://example.test/crop.webp",
      season: "Summer",
      description: "Concurrency test crop.",
    });
    createdCropIds.push(crop._id);

    const app = express();
    app.use(express.json());
    app.use(
      "/api/crops",
      createCropRouter({
        verifyToken: authenticate,
        imageAllowedOrigins: [],
      }),
    );
    app.use(
      "/api/batches",
      createBatchManagementRouter({
        verifyToken: authenticate,
        imageAllowedOrigins: ["https://example.test"],
      }),
    );
    app.use(notFound);
    app.use(errorHandler);

    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const createPromise = fetch(`${baseUrl}/api/batches`, {
      method: "POST",
      headers: { authorization: "Bearer operator", "content-type": "application/json" },
      body: JSON.stringify({
        cropId: crop._id.toString(),
        title: "Concurrency test batch",
        description: "Batch creation racing crop deletion.",
        image: "https://example.test/batch.webp",
        district: "Rajshahi",
        harvestDate: "2099-06-15T00:00:00.000Z",
        totalKg: 20,
        pricePerKg: 100,
        minOrderKg: 1,
        deliveryCharge: 0,
      }),
    });
    const deletePromise = fetch(`${baseUrl}/api/crops/${crop._id.toString()}`, {
      method: "DELETE",
      headers: { authorization: "Bearer admin" },
    });
    const [createResponse, deleteResponse] = await Promise.all([createPromise, deletePromise]);

    const remainingCrop = await CropModel.findById(crop._id).lean().exec();
    const referencingBatches = await BatchModel.find({ cropId: crop._id }).select("_id").lean().exec();
    if (createResponse.status === 201) {
      const body = await createResponse.json() as { data: { batch: { _id: string } } };
      createdBatchIds.push(new Types.ObjectId(body.data.batch._id));
      assert.equal(deleteResponse.status, 409);
      assert.ok(remainingCrop !== null);
      assert.equal(referencingBatches.length, 1);
    } else {
      assert.equal(deleteResponse.status, 204);
      assert.ok(createResponse.status === 404 || createResponse.status === 409);
      assert.equal(remainingCrop, null);
      assert.equal(referencingBatches.length, 0);
    }
    assert.ok(
      remainingCrop !== null || referencingBatches.length === 0,
      "a batch must never reference a deleted crop",
    );
    assert.equal(operator.email, operatorEmail);
  } finally {
    if (server !== undefined) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    if (createdBatchIds.length > 0) {
      await BatchModel.deleteMany({ _id: { $in: createdBatchIds } });
    }
    if (createdCropIds.length > 0) {
      await CropModel.deleteMany({ _id: { $in: createdCropIds } });
    }
    await UserModel.deleteMany({ _id: operatorId });
    await database.disconnectDatabase();
  }
});
