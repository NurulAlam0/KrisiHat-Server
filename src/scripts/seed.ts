import { connectDatabase, disconnectDatabase } from "../config/database";
import { env } from "../config/env";
import { UserModel } from "../modules/users/user.model";
import { CropModel } from "../modules/crops/crop.model";
import { BatchModel } from "../modules/batches/batch.model";
import { USER_ROLES, CROP_CATEGORIES, BATCH_STATUSES } from "../types/enums";

export type SeedUser = {
  readonly name: string;
  readonly email: string;
  readonly role: (typeof USER_ROLES)[number];
  readonly isVerified: boolean;
  readonly phone?: string;
  readonly district?: string;
  readonly address?: string;
  readonly farmName?: string;
};

export type SeedCrop = {
  readonly name: string;
  readonly category: (typeof CROP_CATEGORIES)[number];
  readonly image: string;
  readonly season: string;
  readonly description: string;
};

export type SeedBatch = {
  readonly cropName: string;
  readonly category: (typeof CROP_CATEGORIES)[number];
  readonly title: string;
  readonly description: string;
  readonly image: string;
  readonly district: string;
  readonly harvestDate: Date;
  readonly totalKg: number;
  readonly pricePerKg: number;
  readonly minOrderKg: number;
  readonly deliveryCharge: number;
  readonly status: (typeof BATCH_STATUSES)[number];
  readonly operatorEmail: string;
  readonly operatorName: string;
  readonly farmName: string;
};

const ADMIN: SeedUser = {
  name: "KrishiHaat Admin",
  email: "admin@krishihat.example",
  role: "admin",
  isVerified: true,
  phone: "01700000000",
  district: "Dhaka",
  address: "House 1, Road 1, Gulshan, Dhaka",
};

const OPERATORS: readonly SeedUser[] = [
  {
    name: "Rahim Uddin",
    email: "rahim@greenfield.example",
    role: "operator",
    isVerified: true,
    phone: "01711111111",
    district: "Bogura",
    address: "Village Shibganj, Bogura",
    farmName: "Greenfield Farms",
  },
  {
    name: "Joya Akter",
    email: "joya@riverdelight.example",
    role: "operator",
    isVerified: true,
    phone: "01722222222",
    district: "Rangpur",
    address: "Village Pirgachha, Rangpur",
    farmName: "River Delight Fishery",
  },
];

const CROPS: readonly SeedCrop[] = [
  {
    name: "Himsagar Mango",
    category: "Fruit",
    image: "/images/batch-himsagar-mango.webp",
    season: "Summer",
    description: "Aromatic, fibreless mango variety from Rajshahi and Chapainawabganj.",
  },
  {
    name: "Red Tomato",
    category: "Vegetable",
    image: "/images/batch-red-tomato.webp",
    season: "Winter",
    description: "Plump, vine-ripened tomatoes grown in Bogura field beds.",
  },
  {
    name: "Green Chili",
    category: "Vegetable",
    image: "/images/batch-green-chili.webp",
    season: "Year-round",
    description: "Fresh, pungent green chilies harvested daily from Bogura farms.",
  },
  {
    name: "Lychee",
    category: "Fruit",
    image: "/images/batch-lychee.webp",
    season: "Summer",
    description: "Juicy, translucent lychee with floral sweetness from Dinajpur orchards.",
  },
  {
    name: "Potato",
    category: "Vegetable",
    image: "/images/batch-potato.webp",
    season: "Winter",
    description: "Fine-grained potatoes from the highlands of Rangpur.",
  },
  {
    name: "Pumpkin",
    category: "Vegetable",
    image: "/images/batch-pumpkin.webp",
    season: "Autumn",
    description: "Sweet, orange-fleshed pumpkin grown in Rangpur river basins.",
  },
  {
    name: "Hilsa Fish",
    category: "Fish",
    image: "/images/about-farmer-crops.webp",
    season: "Monsoon",
    description: "Silver hilsa from the Padma-Meghna confluence, a national treasure.",
  },
  {
    name: "Mustard Honey",
    category: "Honey & Dairy",
    image: "/images/story-farmer-field.avif",
    season: "Spring",
    description: "Raw, unfiltered mustard honey from Rajshahi beekeepers.",
  },
];

const BATCHES: readonly SeedBatch[] = [
  {
    cropName: "Himsagar Mango",
    category: "Fruit",
    title: "Premium Himsagar Mangoes - Bogura",
    description: "First flush Himsagar mangoes from Greenfield Farms, naturally ripened and fibreless.",
    image: "/images/batch-himsagar-mango.webp",
    district: "Bogura",
    harvestDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    totalKg: 500,
    pricePerKg: 180,
    minOrderKg: 2,
    deliveryCharge: 60,
    status: "open",
    operatorEmail: OPERATORS[0]!.email,
    operatorName: OPERATORS[0]!.name,
    farmName: OPERATORS[0]!.farmName!,
  },
  {
    cropName: "Red Tomato",
    category: "Vegetable",
    title: "Fresh Red Tomatoes - Bogura",
    description: "Vine-ripened red tomatoes harvested at peak flavor from Greenfield Farms.",
    image: "/images/batch-red-tomato.webp",
    district: "Bogura",
    harvestDate: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
    totalKg: 300,
    pricePerKg: 40,
    minOrderKg: 5,
    deliveryCharge: 40,
    status: "open",
    operatorEmail: OPERATORS[0]!.email,
    operatorName: OPERATORS[0]!.name,
    farmName: OPERATORS[0]!.farmName!,
  },
  {
    cropName: "Green Chili",
    category: "Vegetable",
    title: "Fresh Green Chilies - Bogura",
    description: "Pungent green chilies picked daily, ideal for daily cooking.",
    image: "/images/batch-green-chili.webp",
    district: "Bogura",
    harvestDate: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
    totalKg: 150,
    pricePerKg: 60,
    minOrderKg: 1,
    deliveryCharge: 30,
    status: "open",
    operatorEmail: OPERATORS[0]!.email,
    operatorName: OPERATORS[0]!.name,
    farmName: OPERATORS[0]!.farmName!,
  },
  {
    cropName: "Lychee",
    category: "Fruit",
    title: "Juicy Lychees - Rangpur",
    description: "Floral, translucent lychees from River Delight Fishery orchards.",
    image: "/images/batch-lychee.webp",
    district: "Rangpur",
    harvestDate: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
    totalKg: 250,
    pricePerKg: 200,
    minOrderKg: 3,
    deliveryCharge: 50,
    status: "open",
    operatorEmail: OPERATORS[1]!.email,
    operatorName: OPERATORS[1]!.name,
    farmName: OPERATORS[1]!.farmName!,
  },
  {
    cropName: "Potato",
    category: "Vegetable",
    title: "Fine Potatoes - Rangpur",
    description: "Fine-grained potatoes from Rangpur highlands, great for all cooking.",
    image: "/images/batch-potato.webp",
    district: "Rangpur",
    harvestDate: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
    totalKg: 800,
    pricePerKg: 25,
    minOrderKg: 10,
    deliveryCharge: 50,
    status: "open",
    operatorEmail: OPERATORS[1]!.email,
    operatorName: OPERATORS[1]!.name,
    farmName: OPERATORS[1]!.farmName!,
  },
  {
    cropName: "Pumpkin",
    category: "Vegetable",
    title: "Sweet Pumpkins - Rangpur",
    description: "Orange-fleshed pumpkins from Rangpur river basins, perfect for curries.",
    image: "/images/batch-pumpkin.webp",
    district: "Rangpur",
    harvestDate: new Date(Date.now() + 21 * 24 * 60 * 60 * 1000),
    totalKg: 400,
    pricePerKg: 35,
    minOrderKg: 2,
    deliveryCharge: 45,
    status: "open",
    operatorEmail: OPERATORS[1]!.email,
    operatorName: OPERATORS[1]!.name,
    farmName: OPERATORS[1]!.farmName!,
  },
  {
    cropName: "Himsagar Mango",
    category: "Fruit",
    title: "Late-Season Himsagar Mangoes - Bogura",
    description: "Late-harvest Himsagar mangoes with extended sweetness from Greenfield Farms.",
    image: "/images/batch-himsagar-mango.webp",
    district: "Bogura",
    harvestDate: new Date(Date.now() + 28 * 24 * 60 * 60 * 1000),
    totalKg: 350,
    pricePerKg: 190,
    minOrderKg: 2,
    deliveryCharge: 60,
    status: "open",
    operatorEmail: OPERATORS[0]!.email,
    operatorName: OPERATORS[0]!.name,
    farmName: OPERATORS[0]!.farmName!,
  },
  {
    cropName: "Hilsa Fish",
    category: "Fish",
    title: "Fresh Hilsa - Padma-Meghna",
    description: "Silver hilsa from the Padma-Meghna confluence, caught in monsoon season.",
    image: "/images/about-farmer-crops.webp",
    district: "Rajshahi",
    harvestDate: new Date(Date.now() + 4 * 24 * 60 * 60 * 1000),
    totalKg: 120,
    pricePerKg: 700,
    minOrderKg: 1,
    deliveryCharge: 80,
    status: "open",
    operatorEmail: OPERATORS[1]!.email,
    operatorName: OPERATORS[1]!.name,
    farmName: OPERATORS[1]!.farmName!,
  },
  {
    cropName: "Red Tomato",
    category: "Vegetable",
    title: "Sold-Out Red Tomatoes - Bogura",
    description: "Vine-ripened tomatoes that have fully sold out this cycle.",
    image: "/images/batch-red-tomato.webp",
    district: "Bogura",
    harvestDate: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
    totalKg: 200,
    pricePerKg: 40,
    minOrderKg: 5,
    deliveryCharge: 40,
    status: "dispatched",
    operatorEmail: OPERATORS[0]!.email,
    operatorName: OPERATORS[0]!.name,
    farmName: OPERATORS[0]!.farmName!,
  },
  {
    cropName: "Mustard Honey",
    category: "Honey & Dairy",
    title: "Raw Mustard Honey - Rajshahi",
    description: "Unfiltered raw mustard honey from Rajshahi beekeepers.",
    image: "/images/story-farmer-field.avif",
    district: "Rajshahi",
    harvestDate: new Date(Date.now() + 45 * 24 * 60 * 60 * 1000),
    totalKg: 60,
    pricePerKg: 350,
    minOrderKg: 1,
    deliveryCharge: 50,
    status: "open",
    operatorEmail: OPERATORS[1]!.email,
    operatorName: OPERATORS[1]!.name,
    farmName: OPERATORS[1]!.farmName!,
  },
];

export function parseArgs(argv: readonly string[]): {
  readonly dryRun: boolean;
} {
  let dryRun = false;
  for (const arg of argv.slice(2)) {
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: npx tsx src/scripts/seed-cli.ts [--dry-run]");
      console.log("  --dry-run   Report what would change without writing to the database.");
      process.exit(0);
    }
  }
  return { dryRun };
}

export function isProductionBlocked(nodeEnv: string): boolean {
  return nodeEnv === "production";
}

function safeLabel(error: unknown): string {
  const raw = error instanceof Error ? error.name : "UnknownError";
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);
  return cleaned.length > 0 ? cleaned : "UnknownError";
}

async function seedUsers({ dryRun }: { readonly dryRun: boolean }): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  if (!dryRun) {
    const admin = await UserModel.findOneAndUpdate(
      { email: ADMIN.email },
      {
        $set: {
          name: ADMIN.name,
          role: ADMIN.role,
          isVerified: ADMIN.isVerified,
          phone: ADMIN.phone,
          district: ADMIN.district,
          address: ADMIN.address,
          emailVerified: true,
        },
      },
      { upsert: true, new: true },
    );
    ids[ADMIN.email] = admin._id.toString();
    console.log(`  user: upserted admin ${ADMIN.email} (${admin._id})`);

    for (const op of OPERATORS) {
      const user = await UserModel.findOneAndUpdate(
        { email: op.email },
        {
          $set: {
            name: op.name,
            role: op.role,
            isVerified: op.isVerified,
            phone: op.phone,
            district: op.district,
            address: op.address,
            farmName: op.farmName,
            emailVerified: true,
          },
        },
        { upsert: true, new: true },
      );
      ids[op.email] = user._id.toString();
      console.log(`  user: upserted operator ${op.email} (${user._id})`);
    }
  } else {
    ids[ADMIN.email] = "dry-run:admin";
    for (const op of OPERATORS) ids[op.email] = `dry-run:${op.email}`;
    console.log("  [dry-run] would upsert admin and 2 operators");
  }
  return ids;
}

async function seedCrops({ dryRun }: { readonly dryRun: boolean }): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  if (!dryRun) {
    for (const crop of CROPS) {
      const doc = await CropModel.findOneAndUpdate(
        { name: crop.name },
        {
          $set: {
            category: crop.category,
            image: crop.image,
            season: crop.season,
            description: crop.description,
            isActive: true,
          },
        },
        { upsert: true, new: true },
      );
      ids[crop.name] = doc._id.toString();
      console.log(`  crop: upserted ${crop.name} (${doc._id})`);
    }
  } else {
    for (const crop of CROPS) ids[crop.name] = `dry-run:${crop.name}`;
    console.log(`  [dry-run] would upsert ${CROPS.length} crops`);
  }
  return ids;
}

async function seedBatches({
  dryRun,
  cropIds,
}: {
  readonly dryRun: boolean;
  readonly cropIds: Record<string, string>;
}): Promise<void> {
  if (!dryRun) {
    for (const batch of BATCHES) {
      const cropId = cropIds[batch.cropName];
      if (!cropId) {
        console.error(`  batch: skipped "${batch.title}" — crop "${batch.cropName}" not seeded`);
        continue;
      }
      await BatchModel.findOneAndUpdate(
        { title: batch.title, operatorEmail: batch.operatorEmail },
        {
          $set: {
            cropId,
            cropName: batch.cropName,
            category: batch.category,
            description: batch.description,
            image: batch.image,
            district: batch.district,
            harvestDate: batch.harvestDate,
            totalKg: batch.totalKg,
            availableKg: batch.totalKg,
            pricePerKg: batch.pricePerKg,
            minOrderKg: batch.minOrderKg,
            deliveryCharge: batch.deliveryCharge,
            status: batch.status,
            operatorName: batch.operatorName,
            farmName: batch.farmName,
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      );
      console.log(`  batch: upserted "${batch.title}"`);
    }
  } else {
    for (const batch of BATCHES) {
      console.log(`  [dry-run] would upsert batch "${batch.title}" (${batch.cropName})`);
    }
  }
}

async function main(): Promise<void> {
  const { dryRun } = parseArgs(process.argv);

  if (isProductionBlocked(env.NODE_ENV)) {
    console.error(
      "[db:seed] Refusing to seed a production database. No command-line flag can override this protection.",
    );
    process.exitCode = 1;
    return;
  }

  if (!env.MONGODB_URI) {
    console.error(
      "[db:seed] MONGODB_URI is not configured. No database operations were performed.",
    );
    process.exitCode = 1;
    return;
  }

  try {
    await connectDatabase();

    await seedUsers({ dryRun });
    const cropIds = await seedCrops({ dryRun });
    await seedBatches({ dryRun, cropIds });

    if (dryRun) {
      console.log("\n[db:seed] Dry-run complete. No documents were modified.");
    } else {
      const userCount = await UserModel.countDocuments();
      const cropCount = await CropModel.countDocuments();
      const batchCount = await BatchModel.countDocuments();
      console.log(
        `\n[db:seed] Seeding complete. users=${userCount} crops=${cropCount} batches=${batchCount}`,
      );
      console.log("[db:seed] No payments were fabricated.");
    }
  } catch (error) {
    console.error(`[db:seed] Seeding failed (${safeLabel(error)}).`);
    process.exitCode = 1;
  } finally {
    try {
      await disconnectDatabase();
    } catch (error) {
      console.error(
        `[db:seed] Failed to close the database connection (${safeLabel(error)}).`,
      );
      process.exitCode = 1;
    }
  }
}

export { main };
