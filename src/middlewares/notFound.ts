import type { RequestHandler } from "express";
import { AppError } from "../utils/AppError";

/**
 * Forwards every unmatched request to the central error handler as a 404.
 */
export const notFound: RequestHandler = (req, _res, next) => {
  next(new AppError(404, `Route not found: ${req.method} ${req.originalUrl}`));
};
