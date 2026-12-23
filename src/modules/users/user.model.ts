import { Schema, model, models, type HydratedDocument, type Model } from "mongoose";
import { COLLECTION_NAMES, MODEL_NAMES } from "../../types/database";
import { USER_ROLES, type UserRole } from "../../types/enums";
import { EMAIL_REGEX } from "../../utils/validation";

/**
 * Application user document stored in the single `users` collection.
 *
 * This collection is intended to be shared with BetterAuth's MongoDB adapter
 * (see docs/database-design.md). BetterAuth base fields (name, email,
 * emailVerified, image, createdAt, updatedAt) are included so BetterAuth can
 * use this same collection through its configurable user model mapping.
 *
 * The `role` enum permits `admin` for provisioning, but public registration
 * must only ever assign `user` or `operator` (see PUBLIC_REGISTRATION_ROLES).
 */
export interface User {
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string;
  role: UserRole;
  phone?: string;
  district?: string;
  address?: string;
  farmName?: string;
  isVerified: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type UserDocument = HydratedDocument<User>;

const userSchema = new Schema<User>(
  {
    name: { type: String, required: [true, "Name is required"], trim: true },
    email: {
      type: String,
      required: [true, "Email is required"],
      lowercase: true,
      trim: true,
      match: [EMAIL_REGEX, "Invalid email address"],
    },
    emailVerified: { type: Boolean, default: false },
    image: { type: String, trim: true },
    // `admin` is valid for provisioned accounts; registration must restrict input to PUBLIC_REGISTRATION_ROLES.
    role: { type: String, enum: [...USER_ROLES], default: "user" },
    phone: { type: String, trim: true },
    district: { type: String, trim: true },
    address: { type: String, trim: true },
    farmName: { type: String, trim: true },
    // New operators start unverified and are activated by an Admin.
    isVerified: { type: Boolean, default: false },
  },
  {
    collection: COLLECTION_NAMES.users,
    timestamps: true,
  },
);

userSchema.index({ email: 1 }, { unique: true });
userSchema.index({ role: 1, isVerified: 1 });

const existingUserModel = models[MODEL_NAMES.user] as Model<User> | undefined;

export const UserModel: Model<User> =
  existingUserModel ?? model<User>(MODEL_NAMES.user, userSchema);
