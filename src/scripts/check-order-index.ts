import { connectDatabase, disconnectDatabase } from "../config/database";
import { OrderModel } from "../modules/orders/order.model";

async function main() {
  await connectDatabase();
  try {
    const indexes = await OrderModel.collection.indexes();
    console.log("Existing indexes on orders:");
    for (const idx of indexes) {
      console.log(`  - ${JSON.stringify(idx.key)} unique=${idx.unique} partial=${JSON.stringify(idx.partialFilterExpression)}`);
    }
    
    // Try to find duplicates that would block the unique index
    const duplicates = await OrderModel.aggregate([
      { $match: { idempotencyKey: { $type: "string", $gt: "" } } },
      { $group: { _id: { buyerEmail: "$buyerEmail", idempotencyKey: "$idempotencyKey" }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ]).exec();
    console.log(`\nDuplicate idempotency keys: ${duplicates.length}`);
    for (const d of duplicates) {
      console.log(`  ${JSON.stringify(d)}`);
    }
    
    // Try creating the index directly to see the error
    try {
      await OrderModel.createIndexes();
      console.log("\nIndexes created successfully");
    } catch (e) {
      const err = e as { code?: number; keyPattern?: Record<string, unknown>; name?: string; message?: string };
      console.log(`\ncreateIndexes error: ${err.name} - ${err.message}`);
      console.log(`  code: ${err.code}`);
      console.log(`  keyPattern: ${JSON.stringify(err.keyPattern)}`);
    }
  } finally {
    await disconnectDatabase();
  }
}

main().catch(e => { console.error(e); process.exit(1); });
