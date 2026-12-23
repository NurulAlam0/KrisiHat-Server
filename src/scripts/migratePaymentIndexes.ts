import { connectDatabase, disconnectDatabase } from "../config/database";
import { env } from "../config/env";
import { PaymentModel } from "../modules/payments/payment.model";
import {
  hasPaymentIndexBlockers,
  inspectPaymentIndexes,
} from "../modules/payments/payment-index-migration";

function safeLabel(error: unknown): string {
  const raw = error instanceof Error ? error.name : "UnknownError";
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);
  return cleaned.length > 0 ? cleaned : "UnknownError";
}

async function main(): Promise<void> {
  if (!env.MONGODB_URI) {
    console.error(
      "[db:migrate:payments] MONGODB_URI is not configured. No database operations were performed.",
    );
    process.exitCode = 1;
    return;
  }

  try {
    await connectDatabase();
    const preflight = await inspectPaymentIndexes();
    if (hasPaymentIndexBlockers(preflight)) {
      console.error(
        "[db:migrate:payments] Payment index preflight found duplicate or malformed data; no indexes were changed.",
      );
      process.exitCode = 1;
      return;
    }

    const existing = await PaymentModel.collection.indexes();
    const eventIndexes = existing.filter(
      (index) => index.key.processedStripeEventIds === 1,
    );
    const correctUniqueIndex = eventIndexes.some(
      (index) =>
        index.unique === true &&
        (index.partialFilterExpression as
          | { readonly processedStripeEventIds?: { readonly $type?: unknown } }
          | undefined)?.processedStripeEventIds?.$type === "string",
    );
    if (!correctUniqueIndex) {
      const legacyIndexes = eventIndexes.filter((index) => index.unique !== true);
      if (legacyIndexes.some((index) => index.name !== "processedStripeEventIds_1")) {
        console.error(
          "[db:migrate:payments] An unrecognized webhook event index exists; review it manually before migration.",
        );
        process.exitCode = 1;
        return;
      }
      for (const index of legacyIndexes) {
        if (index.name !== undefined) {
          await PaymentModel.collection.dropIndex(index.name);
        }
      }
    }

    await PaymentModel.createIndexes();
    console.log(
      "[db:migrate:payments] Payment indexes are initialized. No documents were modified.",
    );
  } catch (error) {
    console.error(`[db:migrate:payments] Payment index migration failed (${safeLabel(error)}).`);
    process.exitCode = 1;
  } finally {
    try {
      await disconnectDatabase();
    } catch (error) {
      console.error(
        `[db:migrate:payments] Failed to close the database connection (${safeLabel(error)}).`,
      );
      process.exitCode = 1;
    }
  }
}

void main();
