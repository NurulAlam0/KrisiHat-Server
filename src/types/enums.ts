/** Roles supported by the platform. */
export const USER_ROLES = ["user", "operator", "admin"] as const;
export type UserRole = (typeof USER_ROLES)[number];

/**
 * Roles the public registration flow may ever create.
 * Admin accounts must be provisioned through a controlled, non-public process.
 */
export const PUBLIC_REGISTRATION_ROLES = ["user", "operator"] as const;

export const CROP_CATEGORIES = [
  "Fruit",
  "Vegetable",
  "Rice & Grain",
  "Fish",
  "Honey & Dairy",
  "Spice",
] as const;
export type CropCategory = (typeof CROP_CATEGORIES)[number];

/** Persisted batch statuses. "Sold Out" is computed from availableKg === 0, never stored here. */
export const BATCH_STATUSES = ["open", "dispatched", "delivered", "cancelled"] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];

export const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "dispatched",
  "delivered",
  "failed",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_PAYMENT_STATUSES = ["unpaid", "paid", "refund_pending"] as const;
export type OrderPaymentStatus = (typeof ORDER_PAYMENT_STATUSES)[number];

export const PAYMENT_STATUSES = [
  "pending",
  "succeeded",
  "failed",
  "cancelled",
  "refund_pending",
  "refunded",
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
