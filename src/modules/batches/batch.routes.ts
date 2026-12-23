import { Router } from "express";
import { Types } from "mongoose";
import { UserModel } from "../users/user.model";
import { AppError } from "../../utils/AppError";
import { forwardCatalogError } from "../../utils/catalog-errors";
import {
  escapeSearchTerm,
  parseBatchListQuery,
  type BatchListQuery,
} from "../../utils/catalog-query";
import { BatchModel, type Batch } from "./batch.model";
import { BATCH_REF_PATTERN } from "./batch-ref";

interface PublicBatchRecord {
  readonly _id: Types.ObjectId;
  readonly batchRef?: string;
  readonly cropId: Types.ObjectId;
  readonly cropName: string;
  readonly category: Batch["category"];
  readonly title: string;
  readonly description: string;
  readonly image: string;
  readonly district: string;
  readonly harvestDate: Date;
  readonly totalKg: number;
  readonly availableKg: number;
  readonly pricePerKg: number;
  readonly minOrderKg: number;
  readonly deliveryCharge: number;
  readonly status: Batch["status"];
  readonly operatorName: string;
  readonly operatorEmail: string;
  readonly farmName: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface OperatorVerificationRecord {
  readonly email: string;
  readonly isVerified: boolean;
}

export interface BatchRouterDependencies {
  readonly batchModel?: typeof BatchModel;
  readonly userModel?: typeof UserModel;
}

interface BatchFilter {
  status: "open";
  category?: Batch["category"];
  district?: Batch["district"];
  $or?: Array<{ title: RegExp } | { cropName: RegExp }>;
}

function toQueryInput(query: unknown): Readonly<Record<string, unknown>> {
  return query as Readonly<Record<string, unknown>>;
}

function makeFilter(query: BatchListQuery): BatchFilter {
  const filter: BatchFilter = { status: "open" };
  if (query.category !== undefined) filter.category = query.category;
  if (query.district !== undefined) filter.district = query.district;
  if (query.search !== undefined) {
    const search = new RegExp(escapeSearchTerm(query.search), "i");
    filter.$or = [{ title: search }, { cropName: search }];
  }
  return filter;
}

function makeSort(query: BatchListQuery): Record<string, 1 | -1> {
  switch (query.sort) {
    case "price-asc":
      return { pricePerKg: 1, _id: 1 };
    case "price-desc":
      return { pricePerKg: -1, _id: -1 };
    case "harvest-asc":
      return { harvestDate: 1, _id: 1 };
  }
}

function publicBatch(
  batch: PublicBatchRecord,
  operatorVerified: boolean,
): Record<string, unknown> {
  return {
    _id: batch._id.toString(),
    batchRef: batch.batchRef,
    cropId: batch.cropId.toString(),
    cropName: batch.cropName,
    category: batch.category,
    title: batch.title,
    description: batch.description,
    image: batch.image,
    district: batch.district,
    harvestDate: batch.harvestDate,
    totalKg: batch.totalKg,
    availableKg: batch.availableKg,
    pricePerKg: batch.pricePerKg,
    minOrderKg: batch.minOrderKg,
    deliveryCharge: batch.deliveryCharge,
    status: batch.status,
    isSoldOut: batch.availableKg === 0,
    operatorName: batch.operatorName,
    farmName: batch.farmName,
    operatorVerified,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
  };
}

function invalidBatchId(): AppError {
  return new AppError(400, "Batch identifier is invalid.", true, {
    code: "INVALID_ID",
    details: [{ field: "id", issue: "Must be a MongoDB ObjectId or valid batchRef." }],
  });
}

function catalogReferencesUnavailable(): AppError {
  return new AppError(503, "Batch references are not initialized.", true, {
    code: "CATALOG_NOT_READY",
  });
}

export function createBatchRouter(dependencies: BatchRouterDependencies = {}): Router {
  const router = Router();
  const batchModel = dependencies.batchModel ?? BatchModel;
  const userModel = dependencies.userModel ?? UserModel;

  router.get("/", async (req, res, next) => {
    try {
      const query = parseBatchListQuery(toQueryInput(req.query));
      const filter = makeFilter(query);
      const batches = await batchModel
        .find(filter)
        .select(
          "_id batchRef cropId cropName category title description image district harvestDate totalKg availableKg pricePerKg minOrderKg deliveryCharge status operatorName operatorEmail farmName createdAt updatedAt",
        )
        .sort(makeSort(query))
        .skip(query.skip)
        .limit(query.limit)
        .lean<PublicBatchRecord[]>()
        .exec();
      const total = await batchModel.countDocuments(filter).exec();
      if (batches.some((batch) => batch.batchRef === undefined || batch.batchRef === "")) {
        throw catalogReferencesUnavailable();
      }
      const operatorEmails = [...new Set(batches.map((batch) => batch.operatorEmail.toLowerCase()))];
      const operators =
        operatorEmails.length === 0
          ? []
          : await userModel
              .find({ email: { $in: operatorEmails } })
              .select("email isVerified")
              .lean<OperatorVerificationRecord[]>()
              .exec();
      const verificationByEmail = new Map(
        operators.map((operator) => [operator.email.toLowerCase(), operator.isVerified]),
      );

      res.status(200).json({
        batches: batches.map((batch) =>
          publicBatch(
            batch,
            verificationByEmail.get(batch.operatorEmail.toLowerCase()) ?? false,
          ),
        ),
        total,
        page: query.page,
        limit: query.limit,
        totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
      });
    } catch (error) {
      forwardCatalogError(error, next);
    }
  });

  router.get("/:id", async (req, res, next) => {
    try {
      const identifier = req.params.id;
      const isObjectId = /^[a-f\d]{24}$/i.test(identifier);
      if (!isObjectId && !BATCH_REF_PATTERN.test(identifier)) {
        throw invalidBatchId();
      }

      const filter = isObjectId
        ? { _id: new Types.ObjectId(identifier), status: "open" as const }
        : { batchRef: identifier, status: "open" as const };
      const batch = await batchModel
        .findOne(filter)
        .select(
          "_id batchRef cropId cropName category title description image district harvestDate totalKg availableKg pricePerKg minOrderKg deliveryCharge status operatorName operatorEmail farmName createdAt updatedAt",
        )
        .lean<PublicBatchRecord | null>()
        .exec();

      if (batch === null) {
        throw new AppError(404, "Batch not found.", true, { code: "NOT_FOUND" });
      }
      if (batch.batchRef === undefined || batch.batchRef === "") {
        throw catalogReferencesUnavailable();
      }

      const operator = await userModel
        .findOne({ email: batch.operatorEmail.toLowerCase() })
        .select("isVerified")
        .lean<{ isVerified: boolean } | null>()
        .exec();

      res.status(200).json({
        success: true,
        data: publicBatch(batch, operator?.isVerified ?? false),
      });
    } catch (error) {
      forwardCatalogError(error, next);
    }
  });

  return router;
}
