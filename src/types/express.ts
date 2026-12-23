/* eslint-disable @typescript-eslint/no-namespace */
import { Types } from "mongoose";
import type { UserRole } from "./enums";

/**
 * Express Request type augmentation.
 *
 * Authenticated identity is attached to `req.user` by `verifyToken` after
 * verifying the Bearer JWT against BetterAuth's JWKS and loading the current
 * user from the Mongoose User model. Password hashes and other sensitive
 * fields are intentionally excluded.
 */
declare global {
  namespace Express {
    interface Request {
      user?: {
        readonly _id: Types.ObjectId | string;
        readonly email: string;
        readonly name: string;
        readonly role: UserRole;
        readonly isVerified: boolean;
      };
    }
  }
}
/* eslint-enable @typescript-eslint/no-namespace */
