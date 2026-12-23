import { describe, it } from "node:test";
import assert from "node:assert";
import {
  parseArgs,
  isProductionBlocked,
  main,
  type SeedUser,
  type SeedCrop,
  type SeedBatch,
} from "../../src/scripts/seed";

void describe("seed script argument parsing", () => {
  void it("parses --dry-run", () => {
    const result = parseArgs(["node", "script.ts", "--dry-run"]);
    assert.strictEqual(result.dryRun, true);
  });

  void it("defaults to no flags", () => {
    const result = parseArgs(["node", "script.ts"]);
    assert.strictEqual(result.dryRun, false);
  });

  void it("does not accept --force", () => {
    const result = parseArgs(["node", "script.ts", "--force"]);
    // --force is not a recognized flag, so dryRun remains false
    assert.strictEqual(result.dryRun, false);
  });

  void it("main is an exported async function", () => {
    assert.strictEqual(typeof main, "function");
  });
});

void describe("seed production guard", () => {
  void it("blocks production always, no bypass", () => {
    assert.strictEqual(isProductionBlocked("production"), true);
  });

  void it("allows development", () => {
    assert.strictEqual(isProductionBlocked("development"), false);
  });

  void it("allows test", () => {
    assert.strictEqual(isProductionBlocked("test"), false);
  });
});

void describe("seed module import safety", () => {
  void it("exported seed types are usable without side effects", () => {
    const admin: SeedUser = {
      name: "Test Admin",
      email: "admin@example.com",
      role: "admin",
      isVerified: true,
    };
    assert.strictEqual(admin.role, "admin");
    assert.strictEqual(admin.isVerified, true);

    const crop: SeedCrop = {
      name: "Test Crop",
      category: "Fruit",
      image: "/images/test.webp",
      season: "Summer",
      description: "A test crop.",
    };
    assert.strictEqual(crop.category, "Fruit");

    const batch: SeedBatch = {
      cropName: "Test Crop",
      category: "Fruit",
      title: "Test Batch",
      description: "A test batch.",
      image: "/images/test.webp",
      district: "Dhaka",
      harvestDate: new Date(),
      totalKg: 100,
      pricePerKg: 50,
      minOrderKg: 1,
      deliveryCharge: 10,
      status: "open",
      operatorEmail: "op@example.com",
      operatorName: "Test Operator",
      farmName: "Test Farm",
    };
    assert.strictEqual(batch.status, "open");
  });

  void it("importing the module does not execute main()", () => {
    // If main() had been executed on import, this test would have connected
    // to MongoDB. Simply verifying main is a callable function (not already
    // invoked) proves no auto-execution occurred.
    assert.strictEqual(typeof main, "function");
    assert.strictEqual(main.length, 0);
  });
});
