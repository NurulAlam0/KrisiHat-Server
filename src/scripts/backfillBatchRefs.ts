import { connectDatabase, disconnectDatabase } from "../config/database";
import { env } from "../config/env";
import {
  backfillMissingBatchRefs,
  hasBatchReferenceBlockers,
  inspectBatchReferences,
} from "../modules/batches/batch-ref-migration";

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
    console.error("[db:backfill-batch-refs] Usage: npm run db:backfill-batch-refs [-- --apply]");
    process.exitCode = 2;
    return;
  }
  if (!env.MONGODB_URI) {
    console.error("[db:backfill-batch-refs] MONGODB_URI is not configured. No database operations were performed.");
    process.exitCode = 1;
    return;
  }

  try {
    await connectDatabase();
    const preflight = await inspectBatchReferences();
    if (preflight.duplicateRefs.length > 0) {
      const refs = preflight.duplicateRefs.map(({ _id }) => _id).join(", ");
      console.error(`[db:backfill-batch-refs] Duplicate references must be resolved first: ${refs}`);
      process.exitCode = 1;
      return;
    }
    if (preflight.invalidRefs.length > 0) {
      const refs = preflight.invalidRefs
        .map(({ _id, batchRef }) => `${_id.toString()}:${batchRef}`)
        .join(", ");
      console.error(`[db:backfill-batch-refs] Malformed references must be reviewed first: ${refs}`);
      process.exitCode = 1;
      return;
    }

    console.log(
      `[db:backfill-batch-refs] Preflight passed; ${preflight.missingCount} batch references are missing.`,
    );
    if (!apply) {
      console.log("[db:backfill-batch-refs] Dry run only. Re-run with -- --apply to backfill.");
      return;
    }

    const updatedCount = await backfillMissingBatchRefs();
    const completed = await inspectBatchReferences();
    if (hasBatchReferenceBlockers(completed) || completed.missingCount > 0) {
      console.error("[db:backfill-batch-refs] Verification failed; remaining records need review.");
      process.exitCode = 1;
      return;
    }
    console.log(
      `[db:backfill-batch-refs] Backfill complete. Added ${updatedCount} references; no missing or duplicate references remain.`,
    );
  } catch (error) {
    console.error(`[db:backfill-batch-refs] Failed (${safeLabel(error)}).`);
    process.exitCode = 1;
  } finally {
    try {
      await disconnectDatabase();
    } catch (error) {
      console.error(`[db:backfill-batch-refs] Failed to close the database connection (${safeLabel(error)}).`);
      process.exitCode = 1;
    }
  }
}

void main();
