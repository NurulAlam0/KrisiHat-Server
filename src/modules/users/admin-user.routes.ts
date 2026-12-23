import { Router, type RequestHandler } from "express";
import { Error as MongooseError, Types } from "mongoose";
import { verifyAdmin } from "../../middlewares/verifyAdmin";
import { verifyToken } from "../../middlewares/verifyToken";
import { AppError } from "../../utils/AppError";
import { forwardCatalogError } from "../../utils/catalog-errors";
import { USER_ROLES } from "../../types/enums";
import { BANGLADESH_DISTRICTS } from "../../types/districts";
import { UserModel, type User } from "./user.model";

interface AdminUserRecord
  extends Pick<User, "name" | "email" | "role" | "isVerified" | "createdAt"> {
  readonly _id: Types.ObjectId;
  readonly phone?: string;
  readonly district?: string;
  readonly farmName?: string;
}

interface AdminUserRouterDependencies {
  readonly userModel?: typeof UserModel;
  readonly verifyToken?: RequestHandler;
  readonly verifyAdmin?: RequestHandler;
}

function validationError(field: string, issue: string): AppError {
  return new AppError(400, "One or more user request values are invalid.", true, {
    code: "VALIDATION_ERROR",
    details: [{ field, issue }],
  });
}

function queryString(query: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = query[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw validationError(key, "Must be provided once as a string.");
  return value;
}

function parsePage(query: Readonly<Record<string, unknown>>): { page: number; limit: number; skip: number } {
  const read = (key: "page" | "limit", fallback: number, max: number): number => {
    const raw = queryString(query, key);
    if (raw === undefined) return fallback;
    if (!/^[1-9]\d*$/.test(raw)) throw validationError(key, "Must be a positive whole number.");
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value > max) {
      throw validationError(key, `Must be between 1 and ${max}.`);
    }
    return value;
  };
  const page = read("page", 1, Number.MAX_SAFE_INTEGER);
  const limit = read("limit", 9, 100);
  const skip = (page - 1) * limit;
  if (!Number.isSafeInteger(skip)) throw validationError("page", "Results offset is too large.");
  return { page, limit, skip };
}

function parseUserListQuery(query: Readonly<Record<string, unknown>>) {
  const allowed = ["search", "role", "verification", "district", "sort", "page", "limit"];
  const unsupported = Object.keys(query).find((key) => !allowed.includes(key));
  if (unsupported !== undefined) throw validationError(unsupported, "Unknown query parameter.");
  const pagination = parsePage(query);
  const rawSearch = queryString(query, "search");
  const search = rawSearch?.trim();
  if (search !== undefined && (search.length === 0 || search.length > 100)) {
    throw validationError("search", "Must contain 1 to 100 characters.");
  }
  const role = queryString(query, "role");
  if (role !== undefined && !(USER_ROLES as readonly string[]).includes(role)) {
    throw validationError("role", "Must be user, operator, or admin.");
  }
  const verification = queryString(query, "verification");
  if (
    verification !== undefined &&
    verification !== "pending" &&
    verification !== "verified" &&
    verification !== "not-applicable"
  ) {
    throw validationError("verification", "Must be pending, verified, or not-applicable.");
  }
  if (
    (verification === "pending" || verification === "verified") &&
    role !== undefined &&
    role !== "operator"
  ) {
    throw validationError("verification", "Pending and verified filters apply only to operators.");
  }
  if (verification === "not-applicable" && role === "operator") {
    throw validationError("verification", "not-applicable applies only to buyers and admins.");
  }
  const district = queryString(query, "district");
  if (
    district !== undefined &&
    !(BANGLADESH_DISTRICTS as readonly string[]).includes(district)
  ) {
    throw validationError("district", "Must be one of the 64 Bangladesh districts.");
  }
  const sort = queryString(query, "sort") ?? "created-desc";
  if (!["created-desc", "created-asc", "name-asc"].includes(sort)) {
    throw validationError("sort", "Must be created-desc, created-asc, or name-asc.");
  }
  return {
    ...pagination,
    ...(search === undefined ? {} : { search }),
    ...(role === undefined ? {} : { role }),
    ...(verification === undefined ? {} : { verification }),
    ...(district === undefined ? {} : { district }),
    sort,
  };
}

function makeFilter(query: ReturnType<typeof parseUserListQuery>): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  if (query.role !== undefined) filter.role = query.role;
  if (query.district !== undefined) filter.district = query.district;
  if (query.search !== undefined) {
    const escaped = new RegExp(query.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ name: escaped }, { email: escaped }];
  }
  if (query.verification === "pending") {
    filter.role = "operator";
    filter.isVerified = false;
  } else if (query.verification === "verified") {
    filter.role = "operator";
    filter.isVerified = true;
  } else if (query.verification === "not-applicable") {
    filter.role = { $in: ["user", "admin"] };
  }
  return filter;
}

function parseUserId(value: unknown): Types.ObjectId {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) {
    throw new AppError(400, "User identifier is invalid.", true, {
      code: "INVALID_ID",
      details: [{ field: "id", issue: "Must be a MongoDB ObjectId." }],
    });
  }
  return new Types.ObjectId(value);
}

function parseVerificationBody(input: unknown): boolean {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    Object.keys(input).length !== 1 ||
    !("isVerified" in input) ||
    typeof input.isVerified !== "boolean"
  ) {
    throw validationError("isVerified", "Provide only a boolean isVerified value.");
  }
  return input.isVerified;
}

function forwardUserError(error: unknown, next: Parameters<RequestHandler>[2]): void {
  if (error instanceof AppError) {
    next(error);
    return;
  }
  if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
    next(new AppError(409, "User update conflicts with an existing record.", true, { code: "CONFLICT" }));
    return;
  }
  if (error instanceof MongooseError.ValidationError) {
    next(validationError("user", "User data failed schema validation."));
    return;
  }
  forwardCatalogError(error, (forwarded) => {
    next(
      forwarded === error
        ? new AppError(500, "Admin user operation failed.", false)
        : forwarded,
    );
  });
}

export function createAdminUserRouter(
  dependencies: AdminUserRouterDependencies = {},
): Router {
  const router = Router();
  const userModel = dependencies.userModel ?? UserModel;
  const tokenMiddleware = dependencies.verifyToken ?? verifyToken;
  const adminMiddleware = dependencies.verifyAdmin ?? verifyAdmin;

  router.get("/", tokenMiddleware, adminMiddleware, async (req, res, next) => {
    try {
      const query = parseUserListQuery(req.query as Readonly<Record<string, unknown>>);
      const filter = makeFilter(query);
      const sort: Record<string, 1 | -1> =
        query.sort === "created-asc"
          ? { createdAt: 1 as const, _id: 1 as const }
          : query.sort === "name-asc"
            ? { name: 1 as const, _id: 1 as const }
            : { createdAt: -1 as const, _id: -1 as const };
      const [items, total, counts] = await Promise.all([
        userModel
          .find(filter)
          .select("_id name email role phone district farmName isVerified createdAt")
          .sort(sort)
          .skip(query.skip)
          .limit(query.limit)
          .lean<AdminUserRecord[]>()
          .exec(),
        userModel.countDocuments(filter).exec(),
        userModel
          .aggregate<{
            readonly role: string;
            readonly isVerified: boolean;
            readonly count: number;
          }>([
            { $match: { role: { $in: ["user", "operator", "admin"] } } },
            { $group: { _id: { role: "$role", isVerified: "$isVerified" }, count: { $sum: 1 } } },
            { $project: { _id: 0, role: "$_id.role", isVerified: "$_id.isVerified", count: 1 } },
          ])
          .exec(),
      ]);
      const summary = { buyers: 0, operators: 0, pendingOperators: 0, verifiedOperators: 0 };
      for (const entry of counts) {
        if (entry.role === "user") summary.buyers += entry.count;
        if (entry.role === "operator") {
          summary.operators += entry.count;
          if (entry.isVerified) summary.verifiedOperators += entry.count;
          else summary.pendingOperators += entry.count;
        }
      }
      res.status(200).json({
        success: true,
        data: {
          summary,
          items: items.map((user) => ({
            _id: user._id.toString(),
            name: user.name,
            email: user.email,
            role: user.role,
            ...(user.phone === undefined ? {} : { phone: user.phone }),
            ...(user.district === undefined ? {} : { district: user.district }),
            ...(user.farmName === undefined ? {} : { farmName: user.farmName }),
            isVerified: user.isVerified,
            createdAt: user.createdAt,
          })),
          pagination: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
          },
        },
      });
    } catch (error) {
      forwardUserError(error, next);
    }
  });

  router.patch("/:id/verify", tokenMiddleware, adminMiddleware, async (req, res, next) => {
    try {
      const id = parseUserId(req.params.id);
      const isVerified = parseVerificationBody(req.body as unknown);
      const existing = await userModel
        .findById(id)
        .select("_id role isVerified")
        .lean<Pick<AdminUserRecord, "_id" | "role" | "isVerified"> | null>()
        .exec();
      if (existing === null) {
        throw new AppError(404, "User not found.", true, { code: "NOT_FOUND" });
      }
      if (existing.role !== "operator") {
        throw new AppError(400, "Only operator accounts can be verified.", true, {
          code: "INVALID_TARGET_ROLE",
        });
      }
      const user = await userModel
        .findOneAndUpdate(
          { _id: id, role: "operator" },
          { $set: { isVerified } },
          { new: true, runValidators: true },
        )
        .select("_id role isVerified updatedAt")
        .lean<Pick<AdminUserRecord, "_id" | "role" | "isVerified"> & { updatedAt: Date } | null>()
        .exec();
      if (user === null) {
        throw new AppError(409, "Operator changed during verification.", true, {
          code: "CONFLICT",
        });
      }
      res.status(200).json({
        success: true,
        data: {
          user: {
            _id: user._id.toString(),
            role: user.role,
            isVerified: user.isVerified,
            updatedAt: user.updatedAt,
          },
        },
      });
    } catch (error) {
      forwardUserError(error, next);
    }
  });

  return router;
}
