import { Schema, model, models, type HydratedDocument, type Model, type Types } from "mongoose";
import { COLLECTION_NAMES, MODEL_NAMES } from "../../types/database";
import {
  ORDER_PAYMENT_STATUSES,
  ORDER_STATUSES,
  type OrderPaymentStatus,
  type OrderStatus,
} from "../../types/enums";
import {
  EMAIL_REGEX,
  isNonNegativeAmount,
  isPositiveAmount,
  isPositiveWholeNumber,
} from "../../utils/validation";
import { generateOrderRef, ORDER_REF_PATTERN } from "./order-ref";

/**
 * Buyer pre-order stored in `orders`.
 * Batch title, crop, image, harvest date, operator, farm, price and delivery
 * charge are snapshots taken at order time so later batch edits never rewrite history.
 */
export interface Order {
  orderRef?: string;
  batchRef?: string;
  settledPaymentId?: Types.ObjectId;
  idempotencyKey?: string;
  idempotencyRequestHash?: string;
  batchId: Types.ObjectId;
  batchTitle: string;
  cropName: string;
  image: string;
  harvestDate: Date;
  operatorEmail: string;
  farmName: string;
  buyerName: string;
  buyerEmail: string;
  buyerPhone: string;
  deliveryAddress: string;
  deliveryDistrict: string;
  quantityKg: number;
  pricePerKg: number;
  deliveryCharge: number;
  totalAmount: number;
  status: OrderStatus;
  paymentStatus: OrderPaymentStatus;
  createdAt: Date;
  updatedAt: Date;
}

export type OrderDocument = HydratedDocument<Order>;

const orderSchema = new Schema<Order>(
  {
    orderRef: {
      type: String,
      immutable: true,
      match: [ORDER_REF_PATTERN, "Invalid order reference"],
    },
    batchRef: { type: String, immutable: true, trim: true },
    idempotencyKey: {
      type: String,
      immutable: true,
      match: [/^[a-f\d]{64}$/, "Invalid idempotency key digest"],
    },
    idempotencyRequestHash: {
      type: String,
      immutable: true,
      match: [/^[a-f\d]{64}$/, "Invalid idempotency request hash"],
    },
    settledPaymentId: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.payment,
    },
    batchId: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.batch,
      required: [true, "batchId is required"],
    },
    batchTitle: { type: String, required: [true, "batchTitle is required"], trim: true },
    cropName: { type: String, required: [true, "cropName is required"], trim: true },
    image: { type: String, required: [true, "image is required"], trim: true },
    harvestDate: { type: Date, required: [true, "harvestDate is required"] },
    operatorEmail: {
      type: String,
      required: [true, "operatorEmail is required"],
      lowercase: true,
      trim: true,
      match: [EMAIL_REGEX, "Invalid operator email address"],
    },
    farmName: { type: String, required: [true, "farmName is required"], trim: true },
    buyerName: { type: String, required: [true, "buyerName is required"], trim: true },
    buyerEmail: {
      type: String,
      required: [true, "buyerEmail is required"],
      lowercase: true,
      trim: true,
      match: [EMAIL_REGEX, "Invalid buyer email address"],
    },
    buyerPhone: { type: String, required: [true, "buyerPhone is required"], trim: true },
    deliveryAddress: {
      type: String,
      required: [true, "deliveryAddress is required"],
      trim: true,
    },
    deliveryDistrict: {
      type: String,
      required: [true, "deliveryDistrict is required"],
      trim: true,
    },
    quantityKg: {
      type: Number,
      required: [true, "quantityKg is required"],
      validate: {
        validator: isPositiveWholeNumber,
        message: "quantityKg must be a positive whole number",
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
    deliveryCharge: {
      type: Number,
      required: [true, "deliveryCharge is required"],
      validate: {
        validator: isNonNegativeAmount,
        message: "deliveryCharge cannot be negative",
      },
    },
    totalAmount: {
      type: Number,
      required: [true, "totalAmount is required"],
      validate: {
        validator: isPositiveAmount,
        message: "totalAmount must be a positive amount",
      },
    },
    status: {
      type: String,
      enum: { values: [...ORDER_STATUSES], message: "Invalid order status" },
      default: "pending",
    },
    paymentStatus: {
      type: String,
      enum: { values: [...ORDER_PAYMENT_STATUSES], message: "Invalid order payment status" },
      default: "unpaid",
    },
  },
  {
    collection: COLLECTION_NAMES.orders,
    timestamps: true,
  },
);

// The server is the only source of truth for the order total. Any supplied
// totalAmount is overwritten with quantityKg * pricePerKg + deliveryCharge
// before validation, so a browser-provided total can never be persisted.
orderSchema.pre("validate", function () {
  if (this.isNew) {
    this.orderRef = generateOrderRef();
  }
  if (
    isPositiveWholeNumber(this.quantityKg) &&
    isPositiveAmount(this.pricePerKg) &&
    isNonNegativeAmount(this.deliveryCharge)
  ) {
    this.totalAmount = this.quantityKg * this.pricePerKg + this.deliveryCharge;
  }
});

orderSchema.index(
  { orderRef: 1 },
  {
    unique: true,
    partialFilterExpression: { orderRef: { $type: "string", $gt: "" } },
  },
);
orderSchema.index(
  { settledPaymentId: 1 },
  {
    unique: true,
    partialFilterExpression: { settledPaymentId: { $type: "objectId" } },
  },
);
orderSchema.index(
  { buyerEmail: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string", $gt: "" } },
  },
);
orderSchema.index({ buyerEmail: 1, createdAt: -1 });
orderSchema.index({ batchId: 1, status: 1 });
orderSchema.index({ batchId: 1, createdAt: -1 });
orderSchema.index({ operatorEmail: 1 });
orderSchema.index({ paymentStatus: 1 });

const existingOrderModel = models[MODEL_NAMES.order] as Model<Order> | undefined;

export const OrderModel: Model<Order> =
  existingOrderModel ?? model<Order>(MODEL_NAMES.order, orderSchema);
