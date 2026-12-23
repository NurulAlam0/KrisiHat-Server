import type { RequestHandler } from "express";
import { AppError } from "../utils/AppError";
import type { UserRole } from "../types/enums";

/**
 * Role middleware factory. Returns an Express handler that requires the
 * authenticated user to have exactly the given role.
 *
 * - 401 when no authenticated user is present (verifyToken not run or failed).
 * - 403 when the authenticated user's database-backed role does not match.
 * - Calls next() when the role matches.
 */
export function createRoleMiddleware(allowedRole: UserRole): RequestHandler {
  return (req, _res, next) => {
    const user = req.user;
    if (!user) {
      next(new AppError(401, "Authentication required."));
      return;
    }

    if (user.role !== allowedRole) {
      next(new AppError(403, `Insufficient privileges: ${allowedRole} role required.`));
      return;
    }

    next();
  };
}

/**
 * Allows only authenticated `user` role.
 */
export const verifyUser = createRoleMiddleware("user");

export const verifyAiAccess: RequestHandler = (req, _res, next) => {
  if (!req.user) {
    next(new AppError(401, "Authentication required."));
    return;
  }

  next();
};

/**
 * Allows only authenticated `operator` role.
 */
export const verifyOperator = createRoleMiddleware("operator");

/**
 * Allows only authenticated `admin` role.
 */
export const verifyAdmin = createRoleMiddleware("admin");
