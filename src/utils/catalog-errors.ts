import type { NextFunction } from "express";
import { Error as MongooseError } from "mongoose";
import { isDatabaseConnected } from "../config/database";
import { AppError } from "./AppError";

const DATABASE_DEPENDENCY_ERROR_NAMES = new Set([
  "MongoNetworkError",
  "MongoNetworkTimeoutError",
  "MongoNotConnectedError",
  "MongoOperationTimeoutError",
  "MongoServerSelectionError",
  "MongooseServerSelectionError",
  "MongoTopologyClosedError",
]);

function isDatabaseDependencyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (DATABASE_DEPENDENCY_ERROR_NAMES.has(error.name)) return true;
  return !isDatabaseConnected() && error instanceof MongooseError;
}

/** Forward expected catalog errors while keeping database/provider details private. */
export function forwardCatalogError(error: unknown, next: NextFunction): void {
  if (error instanceof AppError) {
    next(error);
    return;
  }
  if (isDatabaseDependencyError(error)) {
    next(
      new AppError(503, "Catalog data is temporarily unavailable.", true, {
        code: "DEPENDENCY_UNAVAILABLE",
      }),
    );
    return;
  }
  next(error);
}
