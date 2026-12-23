import { connectDatabase, disconnectDatabase } from "../config/database";
import { env } from "../config/env";
import { BatchModel } from "../modules/batches/batch.model";
import { CropModel } from "../modules/crops/crop.model";
import { OrderModel } from "../modules/orders/order.model";
import { PaymentModel } from "../modules/payments/payment.model";
import {
  hasOrderReferenceBlockers,
  inspectOrderReferences,
} from "../modules/orders/order-ref-migration";
import {
  hasOrderIdempotencyBlockers,
  inspectOrderIdempotency,
} from "../modules/orders/order-idempotency-migration";
import {
  hasPaymentIndexBlockers,
  inspectPaymentIndexes,
} from "../modules/payments/payment-index-migration";
import { UserModel } from "../modules/users/user.model";
import {
  hasBatchReferenceBlockers,
  inspectBatchReferences,
} from "../modules/batches/batch-ref-migration";

/**
 * Explicit, non-destructive index initialization.
 *
 * Uses Model.createIndexes(), which builds the indexes declared on each schema
 * if they are missing. It never drops collections, deletes documents, or
 * removes/replaces existing indexes (do not switch this to syncIndexes()).
 *
 * Run with: npm run db:indexes
 */
const INDEXED_MODELS = [UserModel, CropModel, BatchModel, OrderModel, PaymentModel] as const;

function safeLabel(error: unknown): string {
  const raw = error instanceof Error ? error.name : "UnknownError";
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);
  return cleaned.length > 0 ? cleaned : "UnknownError";
}

async function main(): Promise<void> {
  if (!env.MONGODB_URI) {
    console.error(
      "[db:indexes] MONGODB_URI is not configured. No database operations were performed.",
    );
    process.exitCode = 1;
    return;
  }

  try {
    await connectDatabase();
    console.log("[db:indexes] Connected to the database configured in MONGODB_URI.");

    const batchRefPreflight = await inspectBatchReferences();
    if (hasBatchReferenceBlockers(batchRefPreflight)) {
      console.error(
        "[db:indexes] Batch references contain duplicates or malformed values; resolve them before building indexes.",
      );
      process.exitCode = 1;
      return;
    }

    const orderRefPreflight = await inspectOrderReferences();
    if (hasOrderReferenceBlockers(orderRefPreflight)) {
      console.error(
        "[db:indexes] Order references contain duplicates, malformed values, or invalid settled-payment links; resolve them before building indexes.",
      );
      process.exitCode = 1;
      return;
    }

    const orderIdempotencyPreflight = await inspectOrderIdempotency();
    if (hasOrderIdempotencyBlockers(orderIdempotencyPreflight)) {
      console.error(
        "[db:indexes] Order idempotency keys contain duplicates or malformed values; resolve them before building indexes.",
      );
      process.exitCode = 1;
      return;
    }

    const paymentPreflight = await inspectPaymentIndexes();
    if (hasPaymentIndexBlockers(paymentPreflight)) {
      console.error(
        "[db:indexes] Payment references, attempts, idempotency keys, or webhook events contain duplicates or malformed values; resolve them before building indexes.",
      );
      process.exitCode = 1;
      return;
    }

    for (const IndexedModel of INDEXED_MODELS) {
      const collectionName = IndexedModel.collection.collectionName;
      const declaredIndexCount = IndexedModel.schema.indexes().length;
      await IndexedModel.createIndexes();
      console.log(
        `[db:indexes] Ensured indexes for "${collectionName}" (${declaredIndexCount} declared).`,
      );
    }

    console.log("[db:indexes] Index initialization complete. Existing indexes were not dropped.");
  } catch (error) {
    console.error(`[db:indexes] Index initialization failed (${safeLabel(error)}).`);
    process.exitCode = 1;
  } finally {
    try {
      await disconnectDatabase();
    } catch (error) {
      console.error(`[db:indexes] Failed to close the database connection (${safeLabel(error)}).`);
      process.exitCode = 1;
    }
  }
}

void main();
