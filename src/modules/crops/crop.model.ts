import { Schema, model, models, type HydratedDocument, type Model } from "mongoose";
import { COLLECTION_NAMES, MODEL_NAMES } from "../../types/database";
import { CROP_CATEGORIES, type CropCategory } from "../../types/enums";

/** Crop master data stored in the `crops` collection. Managed by Admins. */
export interface Crop {
  name: string;
  category: CropCategory;
  image: string;
  season: string;
  description: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type CropDocument = HydratedDocument<Crop>;

const cropSchema = new Schema<Crop>(
  {
    name: { type: String, required: [true, "Name is required"], trim: true },
    category: {
      type: String,
      required: [true, "Category is required"],
      enum: [...CROP_CATEGORIES],
    },
    image: { type: String, required: [true, "Image is required"], trim: true },
    season: { type: String, required: [true, "Season is required"], trim: true },
    description: { type: String, required: [true, "Description is required"], trim: true },
    isActive: { type: Boolean, default: true },
  },
  {
    collection: COLLECTION_NAMES.crops,
    timestamps: true,
  },
);

cropSchema.index({ name: 1 }, { unique: true });
cropSchema.index({ category: 1, isActive: 1 });

const existingCropModel = models[MODEL_NAMES.crop] as Model<Crop> | undefined;

export const CropModel: Model<Crop> =
  existingCropModel ?? model<Crop>(MODEL_NAMES.crop, cropSchema);
