import { Schema, model, models, type HydratedDocument, type Model, type Types } from "mongoose";
import { COLLECTION_NAMES, MODEL_NAMES } from "../../types/database";
import {
  BATCH_STATUSES,
  CROP_CATEGORIES,
  type BatchStatus,
  type CropCategory,
} from "../../types/enums";
import {
  EMAIL_REGEX,
  isNonNegativeAmount,
  isNonNegativeWholeNumber,
  isPositiveAmount,
  isPositiveWholeNumber,
} from "../../utils/validation";
import { BATCH_REF_PATTERN, generateBatchRef } from "./batch-ref";

/** A harvest batch offered by a verified operator, stored in `batches`. */
export interface Batch {
  batchRef?: string;
  cropId: Types.ObjectId;
  cropName: string;
  category: CropCategory;
  title: string;
  description: string;
  image: string;
  district: string;
  harvestDate: Date;
  totalKg: number;
  availableKg: number;
  pricePerKg: number;
  minOrderKg: number;
  deliveryCharge: number;
  status: BatchStatus;
  operatorName: string;
  operatorEmail: string;
  farmName: string;
  createdAt: Date;
  updatedAt: Date;
}

export type BatchDocument = HydratedDocument<Batch>;

/** Computed "Sold Out" condition used for presentation. Sold Out is never a stored status. */
export function isBatchSoldOut(batch: Pick<Batch, "availableKg">): boolean {
  return batch.availableKg === 0;
}

const batchSchema = new Schema<Batch>(
  {
    batchRef: {
      type: String,
      immutable: true,
      match: [BATCH_REF_PATTERN, "Invalid batch reference"],
    },
    cropId: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.crop,
      required: [true, "cropId is required"],
    },
    cropName: { type: String, required: [true, "cropName is required"], trim: true },
    category: {
      type: String,
      required: [true, "category is required"],
      enum: { values: [...CROP_CATEGORIES], message: "Invalid crop category" },
    },
    title: { type: String, required: [true, "title is required"], trim: true },
    description: { type: String, required: [true, "description is required"], trim: true },
    image: { type: String, required: [true, "image is required"], trim: true },
    district: { type: String, required: [true, "district is required"], trim: true },
    harvestDate: { type: Date, required: [true, "harvestDate is required"] },
    totalKg: {
      type: Number,
      required: [true, "totalKg is required"],
      validate: {
        validator: isPositiveWholeNumber,
        message: "totalKg must be a positive whole number",
      },
    },
    // Set to totalKg on creation by the pre-validate hook below.
    availableKg: {
      type: Number,
      required: [true, "availableKg is required"],
      validate: {
        validator: isNonNegativeWholeNumber,
        message: "availableKg must be a non-negative whole number",
      },
    },
    pricePerKg: {
      type: Number,
      required: [true, "pricePerKg is required"],
      validate: {
        validator: isPositiveAmount,
        message: "pricePerKg must be a positive amount",
      },
    },
    minOrderKg: {
      type: Number,
      required: [true, "minOrderKg is required"],
      validate: {
        validator: isPositiveWholeNumber,
        message: "minOrderKg must be a positive whole number",
      },
    },
    deliveryCharge: {
      type: Number,
      required: [true, "deliveryCharge is required"],
      validate: {
        validator: isNonNegativeAmount,
        message: "deliveryCharge cannot be negative",
      },
    },
    status: {
      type: String,
      enum: { values: [...BATCH_STATUSES], message: "Invalid batch status" },
      default: "open",
    },
    operatorName: { type: String, required: [true, "operatorName is required"], trim: true },
    operatorEmail: {
      type: String,
      required: [true, "operatorEmail is required"],
      lowercase: true,
      trim: true,
      match: [EMAIL_REGEX, "Invalid operator email address"],
    },
    farmName: { type: String, required: [true, "farmName is required"], trim: true },
  },
  {
    collection: COLLECTION_NAMES.batches,
    timestamps: true,
  },
);

// Keep legacy documents valid while guaranteeing references on new documents.
batchSchema.pre("validate", function () {
  if (this.isNew) {
    this.batchRef = generateBatchRef();
  }
});

// A new batch starts fully available, and availability can never exceed the total.
batchSchema.pre("validate", function () {
  if (this.isNew) {
    if (this.availableKg === undefined || this.availableKg === null) {
      this.availableKg = this.totalKg;
    } else if (
      isPositiveWholeNumber(this.totalKg) &&
      isNonNegativeWholeNumber(this.availableKg) &&
      this.availableKg !== this.totalKg
    ) {
      this.invalidate(
        "availableKg",
        "availableKg must equal totalKg when a batch is created",
        this.availableKg,
      );
    }
  }

  if (
    isNonNegativeWholeNumber(this.availableKg) &&
    isNonNegativeWholeNumber(this.totalKg) &&
    this.availableKg > this.totalKg
  ) {
    this.invalidate(
      "availableKg",
      "availableKg cannot exceed totalKg",
      this.availableKg,
    );
  }
});

/**
 * Computed virtual exposed as `isSoldOut` (true only when no kilograms remain).
 * It is derived from availableKg on the document and is never stored as a status.
 */
batchSchema.virtual("isSoldOut").get(function () {
  return this.availableKg === 0;
});

// Indexes: crop lookup, status + harvest, category + district, price sorting,
// operator history and availability.
batchSchema.index({ cropId: 1 });
batchSchema.index({ status: 1, harvestDate: 1 });
batchSchema.index({ category: 1, district: 1 });
batchSchema.index({ pricePerKg: 1 });
batchSchema.index({ operatorEmail: 1, createdAt: -1 });
batchSchema.index({ availableKg: 1 });
batchSchema.index(
  { batchRef: 1 },
  {
    unique: true,
    partialFilterExpression: { batchRef: { $type: "string", $gt: "" } },
  },
);

const existingBatchModel = models[MODEL_NAMES.batch] as Model<Batch> | undefined;

export const BatchModel: Model<Batch> =
  existingBatchModel ?? model<Batch>(MODEL_NAMES.batch, batchSchema);
