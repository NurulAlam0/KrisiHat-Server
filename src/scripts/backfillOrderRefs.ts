import { connectDatabase, disconnectDatabase } from "../config/database";
import { env } from "../config/env";
import {
  backfillOrderReferences,
  hasOrderReferenceBlockers,
  inspectOrderReferences,
} from "../modules/orders/order-ref-migration";

const args = process.argv.slice(2);
const apply = args.length === 1 && args[0] === "--apply";
const validArgs = args.length === 0 || apply;

function safeLabel(error: unknown): string {
  const raw = error instanceof Error ? error.name : "UnknownError";
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);
  return cleaned.length > 0 ? cleaned : "UnknownError";
}

async function main(): Promise<void> {
  if (!validArgs) {
    console.error("[db:backfill-order-refs] Usage: npm run db:backfill-order-refs [-- --apply]");
    process.exitCode = 2;
    return;
  }
  if (!env.MONGODB_URI) {
    console.error("[db:backfill-order-refs] MONGODB_URI is not configured. No database operations were performed.");
    process.exitCode = 1;
    return;
  }

  try {
    await connectDatabase();
    const preflight = await inspectOrderReferences();
    if (hasOrderReferenceBlockers(preflight)) {
      console.error(
        `[db:backfill-order-refs] Preflight blocked: duplicate refs=${preflight.duplicateRefs.length}, malformed refs=${preflight.invalidRefs.length}, duplicate settled payments=${preflight.duplicateSettledPaymentIds.length}, invalid payment links=${preflight.invalidSettledPaymentLinks.length}.`,
      );
      process.exitCode = 1;
      return;
    }

    console.log(
      `[db:backfill-order-refs] Preflight passed; ${preflight.missingCount} order references are missing.`,
    );
    if (!apply) {
      console.log(
        "[db:backfill-order-refs] Dry run only. Back up the database and review duplicate successful attempts before applying.",
      );
      return;
    }

    const result = await backfillOrderReferences();
    const completed = await inspectOrderReferences();
    if (hasOrderReferenceBlockers(completed) || completed.missingCount > 0) {
      console.error("[db:backfill-order-refs] Verification failed; remaining records need review.");
      process.exitCode = 1;
      return;
    }
    console.log(
      `[db:backfill-order-refs] Complete: refs=${result.orderRefsUpdated}, canonical links=${result.settledPaymentsLinked}, unresolved settlements=${result.unresolvedSettlements}.`,
    );
    if (result.unresolvedOrderIds.length > 0) {
      console.warn(
        `[db:backfill-order-refs] Reconcile these order IDs manually before financial summaries are enabled: ${result.unresolvedOrderIds.join(", ")}`,
      );
    }
  } catch (error) {
    console.error(`[db:backfill-order-refs] Failed (${safeLabel(error)}).`);
    process.exitCode = 1;
  } finally {
    try {
      await disconnectDatabase();
    } catch (error) {
      console.error(`[db:backfill-order-refs] Failed to close the database connection (${safeLabel(error)}).`);
      process.exitCode = 1;
    }
  }
}

void main();
