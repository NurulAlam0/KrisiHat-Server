import * as dotenv from "dotenv";
import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import { connectDatabase, disconnectDatabase } from "../config/database";
import { getMongoDatabaseNameFromUri } from "../config/mongo-uri";
import { UserModel } from "../modules/users/user.model";
import { CropModel } from "../modules/crops/crop.model";
import { BatchModel } from "../modules/batches/batch.model";

dotenv.config({ path: path.resolve(__dirname, "../../.env") });

/**
 * Development E2E account and demo-data provisioning for krishihat_dev.
 *
 * Safety:
 * - Aborts unless the configured database is exactly `krishihat_dev`.
 * - Idempotent: rerunning does not duplicate accounts or overwrite passwords.
 * - Uses BetterAuth sign-up API for account creation (proper password hashing).
 * - Admin promotion via direct, controlled DB update (not a public endpoint).
 * - No plaintext passwords are ever stored in the users collection.
 * - No fake payments, orders, or Stripe IDs are created.
 */

const SERVER_ROOT = path.resolve(__dirname, "../../");
const ENV_PATH = path.join(SERVER_ROOT, ".env");
const E2E_ENV_PATH = path.join(SERVER_ROOT, ".env.e2e.local");

function loadEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, "utf8");
  const env: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }
  return env;
}

function getEnv(key: string, fallback: string = ""): string {
  const serverEnv = { ...loadEnvFile(ENV_PATH), ...process.env };
  const e2eEnv = loadEnvFile(E2E_ENV_PATH);
  return e2eEnv[key] ?? serverEnv[key] ?? fallback;
}

// Exported types
export type ProvisionAccount = {
  readonly email: string;
  readonly password: string;
  readonly name: string;
  readonly role: "user" | "operator";
  readonly district: string;
  readonly phone: string;
  readonly farmName?: string;
  readonly promoteToAdmin?: boolean;
  readonly verifyOperator?: boolean;
};

export type ProvisionResult = {
  readonly users: number;
  readonly crops: number;
  readonly batches: number;
  readonly roleDistribution: Array<{ readonly _id: string; readonly count: number }>;
  readonly operatorVerification: Array<{ readonly _id: boolean | null; readonly count: number }>;
};

// Safety guard: returns true if provisioning should be blocked
export function isGuardBlocked(uri: string): boolean {
  return getMongoDatabaseNameFromUri(uri) !== "krishihat_dev";
}

// Parse CLI arguments
export function parseArgs(argv: string[]): { readonly dryRun: boolean } {
  let dryRun = false;
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--dry-run") dryRun = true;
  }
  return { dryRun };
}

const NEXTJS_BASE = "http://localhost:3000";
const EXPRESS_BASE = "http://localhost:5000";

function httpRequest(
  baseUrl: string,
  requestPath: string,
  method: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(requestPath, baseUrl);
    const opts: http.RequestOptions = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: { "Content-Type": "application/json", ...extraHeaders },
    };
    const req = http.request(opts, (res) => {
      let data = "";
      res.on("data", (chunk: string) => (data += chunk));
      res.on("end", () => {
        resolve({ status: res.statusCode || 0, headers: res.headers, body: data });
      });
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function extractSetCookie(headers: http.IncomingHttpHeaders): string[] {
  const sc = headers["set-cookie"];
  if (!sc) return [];
  return Array.isArray(sc) ? sc : [sc];
}

async function signUpAccount(account: ProvisionAccount): Promise<{ status: number; body: string }> {
  const body: Record<string, unknown> = {
    name: account.name,
    email: account.email,
    password: account.password,
    phone: account.phone,
    district: account.district,
    role: account.role,
  };
  if (account.role === "operator" && account.farmName) {
    body.farmName = account.farmName;
  }
  return httpRequest(NEXTJS_BASE, "/api/auth/sign-up/email", "POST", body);
}

async function signInAndGetJwt(email: string, password: string): Promise<{ token: string | null; status: number }> {
  const signInRes = await httpRequest(
    NEXTJS_BASE,
    "/api/auth/sign-in/email",
    "POST",
    { email, password },
  );
  if (signInRes.status !== 200) {
    return { token: null, status: signInRes.status };
  }
  const cookies = extractSetCookie(signInRes.headers);
  const cookieHeader = cookies.join("; ");
  const tokenRes = await httpRequest(
    NEXTJS_BASE,
    "/api/auth/token",
    "GET",
    null,
    { Cookie: cookieHeader, Origin: "http://localhost:3000" },
  );
  if (tokenRes.status !== 200) {
    return { token: null, status: tokenRes.status };
  }
  try {
    const parsed = JSON.parse(tokenRes.body);
    return { token: parsed.token ?? null, status: 200 };
  } catch {
    return { token: null, status: tokenRes.status };
  }
}

async function promoteAdmin(email: string): Promise<{ promoted: boolean; userId: string | null }> {
  const user = await UserModel.findOne({ email: email.toLowerCase() }).lean().exec();
  if (!user) {
    return { promoted: false, userId: null };
  }
  const userId = user._id.toString();
  if (user.role === "admin") {
    return { promoted: true, userId };
  }
  await UserModel.updateOne({ _id: user._id }, { $set: { role: "admin" } });
  return { promoted: true, userId };
}

async function listOperators(adminToken: string): Promise<Array<{ _id: string; email: string; isVerified: boolean }>> {
  const res = await httpRequest(
    EXPRESS_BASE,
    "/api/admin/users?role=operator",
    "GET",
    null,
    { Authorization: `Bearer ${adminToken}` },
  );
  if (res.status !== 200) {
    return [];
  }
  try {
    const parsed = JSON.parse(res.body);
    return (parsed.data?.items ?? []).map((u: Record<string, unknown>) => ({
      _id: String(u._id),
      email: String(u.email),
      isVerified: Boolean(u.isVerified),
    }));
  } catch {
    return [];
  }
}

async function verifyOperator(adminToken: string, userId: string): Promise<{ success: boolean; status: number }> {
  const res = await httpRequest(
    EXPRESS_BASE,
    `/api/admin/users/${userId}/verify`,
    "PATCH",
    { isVerified: true },
    { Authorization: `Bearer ${adminToken}` },
  );
  return { success: res.status === 200, status: res.status };
}

const ADDITIONAL_CROPS: Array<{
  readonly name: string;
  readonly category: string;
  readonly image: string;
  readonly season: string;
  readonly description: string;
}> = [
  {
    name: "Cauliflower",
    category: "Vegetable",
    image: "/images/batch-cauliflower.webp",
    season: "Winter",
    description: "Fresh white cauliflower from Bogura fields.",
  },
  {
    name: "Spinach",
    category: "Vegetable",
    image: "/images/batch-spinach.webp",
    season: "Year-round",
    description: "Leafy green spinach harvested daily.",
  },
];

const ADDITIONAL_BATCHES: Array<{
  readonly cropName: string;
  readonly title: string;
  readonly description: string;
  readonly image: string;
  readonly district: string;
  readonly harvestDate: string;
  readonly totalKg: number;
  readonly pricePerKg: number;
  readonly minOrderKg: number;
  readonly deliveryCharge: number;
  readonly status: "open" | "dispatched" | "delivered";
  readonly operatorEmail: string;
  readonly operatorName: string;
  readonly farmName: string;
  readonly availableKg?: number;
}> = [
  {
    cropName: "Himsagar Mango",
    title: "Early Himsagar Mangoes - Rajshahi",
    description: "Early-season Himsagar mangoes from Rajshahi orchards.",
    image: "/images/batch-himsagar-mango.webp",
    district: "Rajshahi",
    harvestDate: "2027-03-15T00:00:00.000Z",
    totalKg: 400,
    pricePerKg: 180,
    minOrderKg: 2,
    deliveryCharge: 60,
    status: "open",
    operatorEmail: "op-a@krishihat-dev.example",
    operatorName: "Operator A Verified",
    farmName: "Greenfield Dev Farm A",
  },
  {
    cropName: "Red Tomato",
    title: "Sold-Out Red Tomatoes - Dhaka",
    description: "Vine-ripened tomatoes fully sold out this cycle.",
    image: "/images/batch-red-tomato.webp",
    district: "Dhaka",
    harvestDate: "2026-11-20T00:00:00.000Z",
    totalKg: 150,
    pricePerKg: 40,
    minOrderKg: 5,
    deliveryCharge: 40,
    status: "dispatched",
    operatorEmail: "op-b@krishihat-dev.example",
    operatorName: "Operator B Verified",
    farmName: "River Delight Dev Farm B",
    availableKg: 0,
  },
  {
    cropName: "Green Chili",
    title: "Delivered Green Chilies - Chattogram",
    description: "Fresh green chilies delivered to buyers.",
    image: "/images/batch-green-chili.webp",
    district: "Chattogram",
    harvestDate: "2026-10-10T00:00:00.000Z",
    totalKg: 100,
    pricePerKg: 60,
    minOrderKg: 1,
    deliveryCharge: 30,
    status: "delivered",
    operatorEmail: "op-c@krishihat-dev.example",
    operatorName: "Operator C Unverified",
    farmName: "Unverified Dev Farm C",
    availableKg: 0,
  },
  {
    cropName: "Cauliflower",
    title: "Fresh Cauliflower - Bogura",
    description: "White cauliflower heads from Bogura fields.",
    image: "/images/batch-cauliflower.webp",
    district: "Bogura",
    harvestDate: "2027-01-20T00:00:00.000Z",
    totalKg: 300,
    pricePerKg: 35,
    minOrderKg: 2,
    deliveryCharge: 45,
    status: "open",
    operatorEmail: "op-a@krishihat-dev.example",
    operatorName: "Operator A Verified",
    farmName: "Greenfield Dev Farm A",
  },
];

export function getDefaultAccounts(): ProvisionAccount[] {
  const passwordKeys = [
    "PASSWORD_ADMIN",
    "PASSWORD_OPERATOR_A",
    "PASSWORD_OPERATOR_B",
    "PASSWORD_OPERATOR_C",
    "PASSWORD_BUYER_A",
    "PASSWORD_BUYER_B",
  ] as const;
  const missingPasswordKeys = passwordKeys.filter((key) => !getEnv(key).trim());
  if (missingPasswordKeys.length > 0) {
    throw new Error(
      `[provision] ABORT: Missing required environment variables: ${missingPasswordKeys.join(", ")}`,
    );
  }

  return [
    {
      email: getEnv("EMAIL_ADMIN", "admin@krishihat-dev.example"),
      password: getEnv("PASSWORD_ADMIN"),
      name: "KrishiHaat Dev Admin",
      role: "user",
      district: "Dhaka",
      phone: "01700000000",
      promoteToAdmin: true,
    },
    {
      email: getEnv("EMAIL_OPERATOR_A", "op-a@krishihat-dev.example"),
      password: getEnv("PASSWORD_OPERATOR_A"),
      name: "Operator A Verified",
      role: "operator",
      district: "Bogura",
      phone: "01711111111",
      farmName: "Greenfield Dev Farm A",
      verifyOperator: true,
    },
    {
      email: getEnv("EMAIL_OPERATOR_B", "op-b@krishihat-dev.example"),
      password: getEnv("PASSWORD_OPERATOR_B"),
      name: "Operator B Verified",
      role: "operator",
      district: "Rangpur",
      phone: "01722222222",
      farmName: "River Delight Dev Farm B",
      verifyOperator: true,
    },
    {
      email: getEnv("EMAIL_OPERATOR_C", "op-c@krishihat-dev.example"),
      password: getEnv("PASSWORD_OPERATOR_C"),
      name: "Operator C Unverified",
      role: "operator",
      district: "Chattogram",
      phone: "01733333333",
      farmName: "Unverified Dev Farm C",
    },
    {
      email: getEnv("EMAIL_BUYER_A", "buyer-a@krishihat-dev.example"),
      password: getEnv("PASSWORD_BUYER_A"),
      name: "Buyer A",
      role: "user",
      district: "Dhaka",
      phone: "01744444444",
    },
    {
      email: getEnv("EMAIL_BUYER_B", "buyer-b@krishihat-dev.example"),
      password: getEnv("PASSWORD_BUYER_B"),
      name: "Buyer B",
      role: "user",
      district: "Rajshahi",
      phone: "01755555555",
    },
  ];
}

export async function main(argv: string[] = process.argv): Promise<ProvisionResult | null> {
  const { dryRun } = parseArgs(argv);

  const mongoUri = getEnv("MONGODB_URI");
  if (isGuardBlocked(mongoUri)) {
    console.error(
      "[provision] ABORT: MONGODB_URI must target the krishihat_dev database.",
    );
    process.exitCode = 1;
    return null;
  }

  let accounts: ProvisionAccount[];
  try {
    accounts = getDefaultAccounts();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "[provision] ABORT: Missing required account passwords.");
    process.exitCode = 1;
    return null;
  }

  console.log("[provision] Starting dev E2E provisioning on krishihat_dev");
  await connectDatabase();
  console.log("[provision] Mongoose connected");

  try {
    // Step 1: Create all accounts via BetterAuth sign-up API
    console.log("\n[provision] Creating accounts via BetterAuth sign-up...");
    for (const account of accounts) {
      const result = await signUpAccount(account);
      const exists = result.status === 422 || result.body.includes("already exists");
      const created = result.status === 200 || result.status === 201;
      console.log(
        `  ${account.email}: status ${result.status} (${created || exists ? "created/exists" : "failed"})`,
      );
    }

    // Step 2: Sign in as admin to get JWT
    console.log("\n[provision] Signing in as admin for JWT...");
    const adminAccount = accounts.find((a) => a.promoteToAdmin)!;
    const adminAuth = await signInAndGetJwt(adminAccount.email, adminAccount.password);
    if (!adminAuth.token) {
      console.error(`[provision] FAILED to get admin JWT: status ${adminAuth.status}`);
      process.exitCode = 1;
      return null;
    }
    console.log("  Admin JWT obtained");

    // Step 3: Promote admin to admin role via direct DB update
    console.log("\n[provision] Promoting admin user...");
    const adminResult = await promoteAdmin(adminAccount.email);
    console.log(`  Admin promoted: ${adminResult.promoted}, userId: ${adminResult.userId}`);

    // Step 4: Verify operators A and B via Admin API
    console.log("\n[provision] Verifying operators via Admin API...");
    const operators = await listOperators(adminAuth.token);
    console.log(`  Found ${operators.length} operator(s) in system`);

    for (const op of operators) {
      const account = accounts.find((a) => a.email === op.email);
      if (!account || !account.verifyOperator) continue;
      if (op.isVerified) {
        console.log(`  ${op.email}: already verified`);
        continue;
      }
      const result = await verifyOperator(adminAuth.token, op._id);
      console.log(`  ${op.email}: verify status ${result.status} (${result.success ? "success" : "failed"})`);
    }

    // Step 5: Add demo data (crops)
    console.log("\n[provision] Adding demo crops...");
    for (const crop of ADDITIONAL_CROPS) {
      if (dryRun) {
        console.log(`  [dry-run] would create crop "${crop.name}"`);
        continue;
      }
      const existing = await CropModel.findOne({ name: crop.name }).lean().exec();
      if (existing) {
        console.log(`  Crop "${crop.name}" already exists, skipping`);
        continue;
      }
      await CropModel.insertMany([{
        name: crop.name,
        category: crop.category,
        image: crop.image,
        season: crop.season,
        description: crop.description,
        isActive: true,
      }]);
      console.log(`  Crop "${crop.name}" created`);
    }

    // Step 6: Add demo batches
    console.log("\n[provision] Adding demo batches...");
    const operatorEmails = [...new Set(ADDITIONAL_BATCHES.map((b) => b.operatorEmail))];
    const opUsers: Record<string, { _id: unknown; email: string; role: string }> = {};
    for (const email of operatorEmails) {
      const user = await UserModel.findOne({ email: email.toLowerCase() }).lean().exec();
      if (user) opUsers[email] = user;
    }

    for (const batch of ADDITIONAL_BATCHES) {
      if (dryRun) {
        console.log(`  [dry-run] would create batch "${batch.title}"`);
        continue;
      }
      const existing = await BatchModel.findOne({
        title: batch.title,
        operatorEmail: batch.operatorEmail,
      }).lean().exec();
      if (existing) {
        console.log(`  Batch "${batch.title}" already exists, skipping`);
        continue;
      }

      const opUser = opUsers[batch.operatorEmail];
      if (!opUser) {
        console.error(`  Operator user not found for ${batch.operatorEmail}, skipping batch "${batch.title}"`);
        continue;
      }

      const crop = await CropModel.findOne({ name: batch.cropName }).lean().exec();
      if (!crop) {
        console.error(`  Crop "${batch.cropName}" not found, skipping batch "${batch.title}"`);
        continue;
      }

      const createdBatch = await BatchModel.insertMany([{
        cropId: crop._id,
        cropName: batch.cropName,
        category: crop.category,
        title: batch.title,
        description: batch.description,
        image: batch.image,
        district: batch.district,
        harvestDate: new Date(batch.harvestDate),
        totalKg: batch.totalKg,
        availableKg: batch.totalKg,
        pricePerKg: batch.pricePerKg,
        minOrderKg: batch.minOrderKg,
        deliveryCharge: batch.deliveryCharge,
        status: batch.status,
        operatorName: batch.operatorName,
        operatorEmail: batch.operatorEmail,
        farmName: batch.farmName,
      }]);

      if (batch.availableKg !== undefined && batch.availableKg !== batch.totalKg) {
        await BatchModel.updateOne(
          { _id: createdBatch[0]?._id },
          { $set: { availableKg: batch.availableKg } },
        );
      }
      console.log(`  Batch "${batch.title}" created (${batch.status})`);
    }

    // Summary
    const userCount = await UserModel.countDocuments().exec();
    const cropCount = await CropModel.countDocuments().exec();
    const batchCount = await BatchModel.countDocuments().exec();

    const roleAgg = await UserModel.aggregate([
      { $group: { _id: "$role", count: { $sum: 1 } } },
    ]).exec();

    const verifiedAgg = await UserModel.aggregate([
      { $match: { role: "operator" } },
      { $group: { _id: "$isVerified", count: { $sum: 1 } } },
    ]).exec();

    console.log("\n[provision] Provisioning complete.");
    console.log(`  users: ${userCount}`);
    console.log(`  crops: ${cropCount}`);
    console.log(`  batches: ${batchCount}`);
    console.log("  Role distribution:", roleAgg.map((r: Record<string, unknown>) => `${r._id}:${r.count}`).join(", "));
    console.log("  Operator verification:", verifiedAgg.map((r: Record<string, unknown>) => `${r._id ? "verified" : "unverified"}:${r.count}`).join(", "));

    return {
      users: userCount,
      crops: cropCount,
      batches: batchCount,
      roleDistribution: roleAgg.map((r: Record<string, unknown>) => ({ _id: String(r._id), count: Number(r.count) })),
      operatorVerification: verifiedAgg.map((r: Record<string, unknown>) => ({ _id: Boolean(r._id), count: Number(r.count) })),
    };
  } finally {
    await disconnectDatabase();
  }
}

// Only run main when executed directly (not when imported for testing)
if (process.argv[1] && process.argv[1].includes("provision-dev-accounts")) {
  void main().catch((e) => {
    console.error("[provision] ERROR:", e.message);
    process.exit(1);
  });
}
