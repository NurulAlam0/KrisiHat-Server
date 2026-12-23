import { Router, type RequestHandler } from "express";
import { Error as MongooseError, Types, type ClientSession } from "mongoose";
import { env } from "../../config/env";
import { verifyAdmin } from "../../middlewares/verifyAdmin";
import { verifyToken } from "../../middlewares/verifyToken";
import { BatchModel } from "../batches/batch.model";
import { forwardCatalogError } from "../../utils/catalog-errors";
import { AppError } from "../../utils/AppError";
import {
  escapeSearchTerm,
  parseCropListQuery,
  type CropListQuery,
} from "../../utils/catalog-query";
import { CropModel, type Crop } from "./crop.model";
import {
  parseCropCreateInput,
  parseCropPatchInput,
  type CropPatchInput,
  type CropWriteInput,
} from "./crop-input";

interface CropListRecord {
  readonly _id: Types.ObjectId;
  readonly name: Crop["name"];
  readonly category: Crop["category"];
  readonly image: Crop["image"];
  readonly season: Crop["season"];
  readonly description: Crop["description"];
  readonly isActive: Crop["isActive"];
  readonly createdAt: Crop["createdAt"];
  readonly updatedAt: Crop["updatedAt"];
}

export interface CropRouterDependencies {
  readonly cropModel?: typeof CropModel;
  readonly batchModel?: typeof BatchModel;
  readonly verifyToken?: RequestHandler;
  readonly verifyAdmin?: RequestHandler;
  readonly imageAllowedOrigins?: readonly string[];
  readonly startSession?: () => Promise<ClientSession>;
}

interface CropFilter {
  isActive?: boolean;
  category?: Crop["category"];
  name?: { $regex: RegExp };
}

type CropMutationRecord = Pick<
  Crop,
  "name" | "category" | "image" | "season" | "description" | "isActive" | "createdAt" | "updatedAt"
> & { readonly _id: Types.ObjectId };

function toQueryInput(query: unknown): Readonly<Record<string, unknown>> {
  return query as Readonly<Record<string, unknown>>;
}

function serializeCrop(crop: CropMutationRecord): Record<string, unknown> {
  return {
    _id: crop._id.toString(),
    name: crop.name,
    category: crop.category,
    image: crop.image,
    season: crop.season,
    description: crop.description,
    isActive: crop.isActive,
    createdAt: crop.createdAt,
    updatedAt: crop.updatedAt,
  };
}

function parseCropId(value: unknown): Types.ObjectId {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) {
    throw new AppError(400, "Crop identifier is invalid.", true, {
      code: "INVALID_ID",
      details: [{ field: "id", issue: "Must be a MongoDB ObjectId." }],
    });
  }
  return new Types.ObjectId(value);
}

function notFound(): AppError {
  return new AppError(404, "Crop not found.", true, { code: "NOT_FOUND" });
}

function duplicateCropName(): AppError {
  return new AppError(409, "A crop with this name already exists.", true, {
    code: "DUPLICATE_RESOURCE",
    details: [{ field: "name", issue: "Must be unique." }],
  });
}

function cropInUse(batchCount: number): AppError {
  return new AppError(
    409,
    "Crop is referenced by existing batches. Deactivate it instead of deleting it.",
    true,
    { code: "CROP_IN_USE", batchCount },
  );
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === 11000
  );
}

function forwardMutationError(error: unknown, next: Parameters<RequestHandler>[2]): void {
  if (error instanceof AppError) {
    next(error);
    return;
  }
  if (isDuplicateKeyError(error)) {
    next(duplicateCropName());
    return;
  }
  if (error instanceof MongooseError.ValidationError) {
    next(
      new AppError(400, "One or more crop fields are invalid.", true, {
        code: "VALIDATION_ERROR",
        details: Object.keys(error.errors).map((field) => ({
          field,
          issue: "Value failed schema validation.",
        })),
      }),
    );
    return;
  }

  forwardCatalogError(error, (catalogError) => {
    if (catalogError === error) {
      next(new AppError(500, "Crop operation failed.", false));
      return;
    }
    next(catalogError);
  });
}

function makeFilter(query: CropListQuery): CropFilter {
  const filter: CropFilter = {};
  if (!query.includeInactive) filter.isActive = true;
  if (query.category !== undefined) filter.category = query.category;
  if (query.search !== undefined) {
    filter.name = { $regex: new RegExp(escapeSearchTerm(query.search), "i") };
  }
  return filter;
}

export function createCropRouter(dependencies: CropRouterDependencies = {}): Router {
  const router = Router();
  const cropModel = dependencies.cropModel ?? CropModel;
  const batchModel = dependencies.batchModel ?? BatchModel;
  const verifyTokenMiddleware = dependencies.verifyToken ?? verifyToken;
  const verifyAdminMiddleware = dependencies.verifyAdmin ?? verifyAdmin;
  const imageAllowedOrigins =
    dependencies.imageAllowedOrigins ?? env.CROP_IMAGE_ALLOWED_ORIGINS;
  const startSession = dependencies.startSession ?? (() => cropModel.db.startSession());

  const authorizeInactiveCrops: RequestHandler = (req, res, next) => {
    if (req.query.includeInactive !== "true") {
      next();
      return;
    }

    verifyTokenMiddleware(req, res, (tokenError) => {
      if (tokenError) {
        next(tokenError);
        return;
      }
      verifyAdminMiddleware(req, res, next);
    });
  };

  router.get("/", authorizeInactiveCrops, async (req, res, next) => {
    try {
      const query = parseCropListQuery(toQueryInput(req.query));
      const filter = makeFilter(query);
      const sort: Record<string, 1 | -1> =
        query.sort === "name-asc" ? { name: 1, _id: 1 } : { name: -1, _id: -1 };

      const [items, total] = await Promise.all([
        cropModel
          .find(filter)
          .select("_id name category image season description isActive createdAt updatedAt")
          .sort(sort)
          .skip(query.skip)
          .limit(query.limit)
          .lean<CropListRecord[]>()
          .exec(),
        cropModel.countDocuments(filter).exec(),
      ]);

      res.status(200).json({
        success: true,
        data: {
          items: items.map((item) => ({ ...item, _id: item._id.toString() })),
          pagination: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
          },
        },
      });
    } catch (error) {
      forwardCatalogError(error, next);
    }
  });

  router.post("/", verifyTokenMiddleware, verifyAdminMiddleware, async (req, res, next) => {
    try {
      const input: CropWriteInput = parseCropCreateInput(req.body, imageAllowedOrigins);
      const crop = await cropModel.create(input);
      res.status(201).json({
        success: true,
        data: { crop: serializeCrop(crop) },
      });
    } catch (error) {
      forwardMutationError(error, next);
    }
  });

  router.patch(
    "/:id",
    verifyTokenMiddleware,
    verifyAdminMiddleware,
    async (req, res, next) => {
      try {
        const id = parseCropId(req.params.id);
        const patch: CropPatchInput = parseCropPatchInput(req.body, imageAllowedOrigins);
        const crop = await cropModel
          .findByIdAndUpdate(id, { $set: patch }, { new: true, runValidators: true })
          .lean<CropMutationRecord | null>()
          .exec();
        if (crop === null) throw notFound();

        res.status(200).json({
          success: true,
          data: { crop: serializeCrop(crop) },
        });
      } catch (error) {
        forwardMutationError(error, next);
      }
    },
  );

  router.delete(
    "/:id",
    verifyTokenMiddleware,
    verifyAdminMiddleware,
    async (req, res, next) => {
      let session: ClientSession | undefined;
      let failed = false;
      let failure: unknown;
      try {
        const id = parseCropId(req.params.id);
        const activeSession = await startSession();
        session = activeSession;
        let deletedCount = 0;
        await activeSession.withTransaction(async () => {
          // Batch creation must increment this same crop version in its transaction.
          const lock = await cropModel
            .updateOne({ _id: id }, { $inc: { __v: 1 } })
            .session(activeSession)
            .exec();
          if (lock.matchedCount === 0) return;

          const batchCount = await batchModel
            .countDocuments({ cropId: id })
            .session(activeSession)
            .exec();
          if (batchCount > 0) throw cropInUse(batchCount);

          const deletion = await cropModel.deleteOne({ _id: id }).session(activeSession).exec();
          deletedCount = deletion.deletedCount;
        });

        if (deletedCount === 0) throw notFound();
      } catch (error) {
        failed = true;
        failure = error;
      }

      if (session !== undefined) {
        try {
          await session.endSession();
        } catch (error) {
          if (!failed) {
            failed = true;
            failure = error;
          }
        }
      }

      if (failed) {
        forwardMutationError(failure, next);
        return;
      }

      res.status(204).end();
    },
  );

  return router;
}
