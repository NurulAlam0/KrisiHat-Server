/** Explicit collection names for the five application collections. Never add a sixth. */
export const COLLECTION_NAMES = {
  users: "users",
  crops: "crops",
  batches: "batches",
  orders: "orders",
  payments: "payments",
} as const;

export type CollectionName = (typeof COLLECTION_NAMES)[keyof typeof COLLECTION_NAMES];

/** Mongoose model names registered for the five application collections. */
export const MODEL_NAMES = {
  user: "User",
  crop: "Crop",
  batch: "Batch",
  order: "Order",
  payment: "Payment",
} as const;
