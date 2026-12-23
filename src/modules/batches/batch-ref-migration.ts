import { Types } from "mongoose";
import { BatchModel } from "./batch.model";
import { BATCH_REF_PATTERN, generateBatchRef } from "./batch-ref";

const BATCH_REF_INDEX_OPTIONS = {
  unique: true,
  name: "batchRef_1",
  partialFilterExpression: { batchRef: { $type: "string", $gt: "" } },
} as const;

const MISSING_BATCH_REF = {
  $or: [
    { batchRef: { $exists: false } },
    { batchRef: null },
    { batchRef: "" },
  ],
};

interface DuplicateBatchRef {
  readonly _id: string;
  readonly count: number;
}

interface InvalidBatchRef {
  readonly _id: Types.ObjectId;
  readonly batchRef: string;
}

export interface BatchRefPreflight {
  readonly duplicateRefs: readonly DuplicateBatchRef[];
  readonly invalidRefs: readonly InvalidBatchRef[];
  readonly missingCount: number;
}

export async function inspectBatchReferences(): Promise<BatchRefPreflight> {
  const [duplicateRefs, invalidRefs, missingCount] = await Promise.all([
    BatchModel.aggregate<DuplicateBatchRef>([
      { $match: { batchRef: { $type: "string", $gt: "" } } },
      { $group: { _id: "$batchRef", count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $sort: { _id: 1 } },
      { $limit: 100 },
    ]).exec(),
    BatchModel.find({
      batchRef: { $type: "string", $gt: "", $not: BATCH_REF_PATTERN },
    })
      .select("_id batchRef")
      .sort({ _id: 1 })
      .limit(100)
      .lean<InvalidBatchRef[]>()
      .exec(),
    BatchModel.countDocuments(MISSING_BATCH_REF).exec(),
  ]);

  return { duplicateRefs, invalidRefs, missingCount };
}

export function hasBatchReferenceBlockers(preflight: BatchRefPreflight): boolean {
  return preflight.duplicateRefs.length > 0 || preflight.invalidRefs.length > 0;
}

export async function backfillMissingBatchRefs(batchSize = 200): Promise<number> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1_000) {
    throw new RangeError("Batch reference backfill size must be between 1 and 1000.");
  }

  const preflight = await inspectBatchReferences();
  if (hasBatchReferenceBlockers(preflight)) {
    throw new Error("Batch reference preflight found duplicate or malformed references.");
  }

  await BatchModel.collection.createIndex({ batchRef: 1 }, BATCH_REF_INDEX_OPTIONS);

  let updatedCount = 0;
  while (true) {
    const missing = await BatchModel.find(MISSING_BATCH_REF)
      .select("_id")
      .sort({ _id: 1 })
      .limit(batchSize)
      .lean<{ _id: Types.ObjectId }[]>()
      .exec();
    if (missing.length === 0) return updatedCount;

    for (const record of missing) {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          const result = await BatchModel.collection.updateOne(
            { $and: [{ _id: record._id }, MISSING_BATCH_REF] },
            { $set: { batchRef: generateBatchRef() } },
          );
          updatedCount += result.modifiedCount;
          break;
        } catch (error) {
          if (!isDuplicateKeyError(error) || attempt === 9) throw error;
        }
      }
    }
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === 11000
  );
}
