import type { RequestHandler } from "express";
import { Types } from "mongoose";
import {
  AuthTokenError,
  extractBearerToken,
  verifyAuthToken,
  type AuthenticatedIdentity,
} from "../utils/verify-auth-token";
import { UserModel } from "../modules/users/user.model";
import { AppError } from "../utils/AppError";

interface VerifyTokenDeps {
  readonly verifyAuthTokenFn?: typeof verifyAuthToken;
  readonly userModel?: typeof UserModel;
}

function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof AuthTokenError) {
    return new AppError(error.statusCode, error.message);
  }
  console.error("[auth] Unexpected failure while verifying an access token.", {
    errorType: error instanceof Error ? error.name : "UnknownError",
  });
  return new AppError(500, "Authentication failed.", false);
}

/**
 * Express middleware that verifies the `Authorization: Bearer <token>` header
 * against BetterAuth's public JWKS, then loads the current user from the
 * Mongoose User model and attaches it to `req.user`.
 *
 * Database-backed identity: the JWT's `sub` claim identifies the user, but
 * role and isVerified are always read from the database, never trusted from
 * the token. The user is loaded by email (unique, indexed) because BetterAuth's
 * user id may not match the Mongoose `_id` type (ObjectId vs string). The
 * token email is cross-checked against the database email.
 */
export function createVerifyToken(deps: VerifyTokenDeps = {}): RequestHandler {
  const { verifyAuthTokenFn = verifyAuthToken, userModel = UserModel } = deps;

  return async (req, _res, next) => {
    try {
      const token = extractBearerToken(req.headers.authorization);

      const identity: AuthenticatedIdentity = await verifyAuthTokenFn(token);

      const user = await userModel
        .findOne({ email: identity.email })
        .lean<{
          _id: unknown;
          email: string;
          name: string;
          role: string;
          isVerified: boolean;
        }>();

      if (!user) {
        throw new AppError(401, "Account not found.");
      }

      if (user.email.toLowerCase() !== identity.email.toLowerCase()) {
        throw new AppError(401, "Token email mismatch.");
      }

      req.user = {
        _id: user._id as Types.ObjectId | string,
        email: user.email,
        name: user.name,
        role: user.role as import("../types/enums").UserRole,
        isVerified: user.isVerified,
      };

      next();
    } catch (error) {
      next(toAppError(error));
    }
  };
}

export const verifyToken = createVerifyToken();
