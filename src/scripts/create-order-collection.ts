import { connectDatabase, disconnectDatabase } from "../config/database";
import { OrderModel } from "../modules/orders/order.model";
import { PaymentModel } from "../modules/payments/payment.model";

async function main() {
  await connectDatabase();
  try {
    // Create orders collection by creating indexes (MongoDB auto-creates collection on index creation)
    console.log("Creating orders collection and indexes...");
    await OrderModel.createIndexes();
    console.log("Orders indexes created");

    console.log("Creating payments collection and indexes...");
    await PaymentModel.createIndexes();
    console.log("Payments indexes created");

    // Verify
    const orderIndexes = await OrderModel.collection.indexes();
    console.log(`\nOrders indexes: ${orderIndexes.length}`);
    for (const idx of orderIndexes) {
      console.log(`  - ${JSON.stringify(idx.key)} unique=${idx.unique}`);
    }

    const paymentIndexes = await PaymentModel.collection.indexes();
    console.log(`\nPayments indexes: ${paymentIndexes.length}`);
  } finally {
    await disconnectDatabase();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
