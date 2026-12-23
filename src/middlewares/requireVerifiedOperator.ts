import type { RequestHandler } from "express";
import { AppError } from "../utils/AppError";

/**
 * Middleware that requires an authenticated, verified Operator.
 *
 * - 401 when no authenticated user is present.
 * - 403 when the authenticated user is not an operator.
 * - 403 with `OPERATOR_NOT_VERIFIED` when the operator is not verified.
 * - Calls next() when the user is a verified operator.
 *
 * Verification status is always read from the database-backed identity;
 * client-supplied values are never trusted.
 */
export const requireVerifiedOperator: RequestHandler = (req, _res, next) => {
  const user = req.user;
  if (!user) {
    next(new AppError(401, "Authentication required."));
    return;
  }

  if (user.role !== "operator") {
    next(new AppError(403, "Insufficient privileges: operator role required."));
    return;
  }

  if (user.isVerified !== true) {
    next(new AppError(403, "Operator account is not verified (OPERATOR_NOT_VERIFIED)."));
    return;
  }

  next();
};
