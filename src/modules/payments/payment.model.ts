import { Schema, model, models, type HydratedDocument, type Model, type Types } from "mongoose";
import { COLLECTION_NAMES, MODEL_NAMES } from "../../types/database";
import { PAYMENT_STATUSES, type PaymentStatus } from "../../types/enums";
import {
  CURRENCY_CODE_REGEX,
  EMAIL_REGEX,
  isOptionalNonEmptyString,
  isPositiveAmount,
  isPositiveWholeNumber,
  isUniqueNonEmptyStringArray,
} from "../../utils/validation";
import { generatePaymentRef, PAYMENT_REF_PATTERN } from "./payment-ref";

export const CHECKOUT_CREATION_STATES = [
  "prepared",
  "creating",
  "unknown",
  "created",
  "failed",
  "expired",
] as const;
export type CheckoutCreationState = (typeof CHECKOUT_CREATION_STATES)[number];

export const PAYMENT_REFUND_REASONS = [
  "stock_unavailable",
  "order_cancelled",
  "duplicate_capture",
] as const;
export type PaymentRefundReason = (typeof PAYMENT_REFUND_REASONS)[number];

export const PAYMENT_CAPTURE_DISPOSITIONS = ["canonical", "duplicate_capture"] as const;
export type PaymentCaptureDisposition = (typeof PAYMENT_CAPTURE_DISPOSITIONS)[number];

/**
 * The initial Stripe payment attempt for an order, stored in `payments`.
 * B5 permits one attempt per order until a separate retry policy is approved.
 *
 * `orderAmountBdt` is the trusted BDT order total. `amount` is the Stripe
 * charge amount as an integer in the configured currency's minor units.
 */
export interface Payment {
  paymentRef?: string;
  orderId: Types.ObjectId;
  batchId: Types.ObjectId;
  orderIdempotencyKeyHash?: string;
  stripeCheckoutIdempotencyKey?: string;
  checkoutCreationState?: CheckoutCreationState;
  checkoutCreationStartedAt?: Date;
  checkoutIdempotencyExpiresAt?: Date;
  stripeCheckoutSessionId?: string;
  stripeCheckoutUrl?: string;
  stripeCheckoutExpiresAt?: Date;
  stripePaymentIntentId?: string;
  stripeCustomerId?: string;
  orderAmountBdt: number;
  amount: number;
  currency: string;
  status: PaymentStatus;
  captureDisposition?: PaymentCaptureDisposition;
  duplicateCaptureOfPaymentId?: Types.ObjectId;
  refundReason?: PaymentRefundReason;
  stripePaymentStatus?: string;
  paymentMethodType?: string;
  processedStripeEventIds: string[];
  stripeRefundId?: string;
  buyerEmail: string;
  operatorEmail: string;
  cropName: string;
  createdAt: Date;
  updatedAt: Date;
}

export type PaymentDocument = HydratedDocument<Payment>;

const paymentSchema = new Schema<Payment>(
  {
    paymentRef: {
      type: String,
      immutable: true,
      match: [PAYMENT_REF_PATTERN, "Invalid payment reference"],
    },
    orderId: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.order,
      required: [true, "orderId is required"],
    },
    batchId: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.batch,
      required: [true, "batchId is required"],
    },
    orderIdempotencyKeyHash: {
      type: String,
      immutable: true,
      match: [/^[a-f\d]{64}$/, "Invalid order idempotency key digest"],
    },
    stripeCheckoutIdempotencyKey: {
      type: String,
      immutable: true,
      trim: true,
      validate: {
        validator: isOptionalNonEmptyString,
        message: "stripeCheckoutIdempotencyKey cannot be blank when present",
      },
    },
    checkoutCreationState: {
      type: String,
      enum: { values: [...CHECKOUT_CREATION_STATES], message: "Invalid Checkout creation state" },
      default: "prepared",
    },
    checkoutCreationStartedAt: Date,
    checkoutIdempotencyExpiresAt: Date,
    stripeCheckoutSessionId: {
      type: String,
      trim: true,
      validate: {
        validator: isOptionalNonEmptyString,
        message: "stripeCheckoutSessionId cannot be blank when present",
      },
    },
    stripeCheckoutUrl: {
      type: String,
      trim: true,
      validate: {
        validator: isOptionalNonEmptyString,
        message: "stripeCheckoutUrl cannot be blank when present",
      },
    },
    stripeCheckoutExpiresAt: Date,
    stripePaymentIntentId: {
      type: String,
      trim: true,
      validate: {
        validator: isOptionalNonEmptyString,
        message: "stripePaymentIntentId cannot be blank when present",
      },
    },
    stripeCustomerId: {
      type: String,
      trim: true,
      validate: {
        validator: isOptionalNonEmptyString,
        message: "stripeCustomerId cannot be blank when present",
      },
    },
    // Original trusted order total in BDT (business reporting source of truth).
    orderAmountBdt: {
      type: Number,
      required: [true, "orderAmountBdt is required"],
      validate: {
        validator: isPositiveAmount,
        message: "orderAmountBdt must be a positive amount",
      },
    },
    // Stripe charge amount in integer minor units of `currency`.
    amount: {
      type: Number,
      required: [true, "amount is required"],
      validate: {
        validator: isPositiveWholeNumber,
        message: "amount must be a positive whole number in the currency's minor units",
      },
    },
    currency: {
      type: String,
      required: [true, "currency is required"],
      lowercase: true,
      trim: true,
      match: [CURRENCY_CODE_REGEX, "currency must be a 3-letter lowercase ISO code"],
    },
    status: {
      type: String,
      enum: { values: [...PAYMENT_STATUSES], message: "Invalid payment status" },
      default: "pending",
    },
    captureDisposition: {
      type: String,
      enum: { values: [...PAYMENT_CAPTURE_DISPOSITIONS], message: "Invalid capture disposition" },
    },
    duplicateCaptureOfPaymentId: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.payment,
    },
    refundReason: {
      type: String,
      enum: { values: [...PAYMENT_REFUND_REASONS], message: "Invalid payment refund reason" },
    },
    stripePaymentStatus: {
      type: String,
      trim: true,
      validate: {
        validator: isOptionalNonEmptyString,
        message: "stripePaymentStatus cannot be blank when present",
      },
    },
    paymentMethodType: {
      type: String,
      trim: true,
      validate: {
        validator: isOptionalNonEmptyString,
        message: "paymentMethodType cannot be blank when present",
      },
    },
    // Webhook event IDs already applied to this payment attempt, for idempotency.
    processedStripeEventIds: {
      type: [{ type: String, trim: true }],
      default: () => [],
      validate: {
        validator: isUniqueNonEmptyStringArray,
        message: "processedStripeEventIds must contain unique non-empty Stripe event IDs",
      },
    },
    stripeRefundId: {
      type: String,
      trim: true,
      validate: {
        validator: isOptionalNonEmptyString,
        message: "stripeRefundId cannot be blank when present",
      },
    },
    buyerEmail: {
      type: String,
      required: [true, "buyerEmail is required"],
      lowercase: true,
      trim: true,
      match: [EMAIL_REGEX, "Invalid buyer email address"],
    },
    operatorEmail: {
      type: String,
      required: [true, "operatorEmail is required"],
      lowercase: true,
      trim: true,
      match: [EMAIL_REGEX, "Invalid operator email address"],
    },
    cropName: { type: String, required: [true, "cropName is required"], trim: true },
  },
  {
    collection: COLLECTION_NAMES.payments,
    timestamps: true,
  },
);

// Partial unique indexes only index documents where the identifier is a string,
// so any number of pending attempts without a Stripe ID (missing or null) coexist.
paymentSchema.index(
  { stripeCheckoutSessionId: 1 },
  {
    unique: true,
    partialFilterExpression: { stripeCheckoutSessionId: { $type: "string" } },
  },
);

paymentSchema.pre("validate", function () {
  if (this.isNew && this.paymentRef === undefined) {
    this.paymentRef = generatePaymentRef();
  }
});

paymentSchema.index(
  { paymentRef: 1 },
  {
    unique: true,
    partialFilterExpression: { paymentRef: { $type: "string", $gt: "" } },
  },
);
paymentSchema.index({ orderId: 1 }, { unique: true });
paymentSchema.index(
  { buyerEmail: 1, orderIdempotencyKeyHash: 1 },
  {
    unique: true,
    partialFilterExpression: {
      orderIdempotencyKeyHash: { $type: "string", $gt: "" },
    },
  },
);
paymentSchema.index(
  { stripeCheckoutIdempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { stripeCheckoutIdempotencyKey: { $type: "string", $gt: "" } },
  },
);
paymentSchema.index(
  { stripePaymentIntentId: 1 },
  {
    unique: true,
    partialFilterExpression: { stripePaymentIntentId: { $type: "string" } },
  },
);

paymentSchema.index({ buyerEmail: 1, createdAt: -1 });
paymentSchema.index({ operatorEmail: 1, createdAt: -1 });
paymentSchema.index({ status: 1, createdAt: -1 });
// One initial payment attempt is allowed per order until retry policy is approved.
paymentSchema.index({ orderId: 1, createdAt: -1 });
paymentSchema.index(
  { processedStripeEventIds: 1 },
  {
    unique: true,
    partialFilterExpression: { processedStripeEventIds: { $type: "string" } },
  },
);

const existingPaymentModel = models[MODEL_NAMES.payment] as Model<Payment> | undefined;

export const PaymentModel: Model<Payment> =
  existingPaymentModel ?? model<Payment>(MODEL_NAMES.payment, paymentSchema);
