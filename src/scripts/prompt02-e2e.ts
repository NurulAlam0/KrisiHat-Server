import * as fs from "fs";
import * as path from "path";
import * as http from "http";

// Load credentials from existing ignored .env.e2e.local (never print values)
const E2E_ENV_PATH = path.resolve(
  "C:/Users/Lenovo/Desktop/PH Project/Krisihat Project/KrishiHaat/server/.env.e2e.local",
);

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

const e2eEnv = loadEnvFile(E2E_ENV_PATH);

const NEXTJS_BASE = "http://localhost:3000";
const EXPRESS_BASE = "http://localhost:5000";

// Stable idempotency key for cross-buyer test (same key on reruns)
const IDEMPOTENCY_KEY = "e2e-cross-buyer-2026-12-21-a";

interface TestResult {
  name: string;
  status: "Passed" | "Failed" | "Blocked" | "Not Tested";
  detail?: string;
  error?: unknown;
}

const results: TestResult[] = [];

function record(name: string, status: TestResult["status"], detail?: string, error?: unknown) {
  results.push({ name, status, detail, error });
  const statusEmoji = status === "Passed" ? "PASS" : status === "Failed" ? "FAIL" : status === "Blocked" ? "BLOCK" : "SKIP";
  console.log(`[${statusEmoji}] ${name}${detail ? ` — ${detail}` : ""}`);
}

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

async function signInAndGetJwt(
  email: string,
  password: string,
): Promise<{ token: string | null; status: number; body: string }> {
  const signInRes = await httpRequest(
    NEXTJS_BASE,
    "/api/auth/sign-in/email",
    "POST",
    { email, password },
  );

  if (signInRes.status !== 200) {
    return { token: null, status: signInRes.status, body: signInRes.body };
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
    return { token: null, status: tokenRes.status, body: tokenRes.body };
  }

  try {
    const parsed = JSON.parse(tokenRes.body);
    return { token: parsed.token ?? null, status: 200, body: tokenRes.body };
  } catch {
    return { token: null, status: tokenRes.status, body: tokenRes.body };
  }
}

async function main() {
  console.log("=== Prompt 02: Verified Operator & Cross-Buyer E2E ===\n");
  console.log("Using krishihat_dev only. Never printing passwords or JWTs.\n");

  // ---------- Step 1: Verify runtime database identity ----------
  console.log("--- Environment Verification ---");
  const healthRes = await httpRequest(EXPRESS_BASE, "/health/ready", "GET", null);
  console.log(`Express /health/ready: ${healthRes.status} ${healthRes.body}`);
  if (healthRes.status !== 200) {
    record("Environment verification", "Blocked", "Express /health/ready not ready");
    process.exit(1);
  }

  const tokenRes = await httpRequest(NEXTJS_BASE, "/api/auth/token", "GET", null);
  console.log(`BetterAuth /api/auth/token (no session): ${tokenRes.status} ${tokenRes.body}`);

  // ---------- Step 2: Sign in Operator A and Operator B ----------
  console.log("\n--- Operator Authentication ---");

  const operatorAEmail = e2eEnv.EMAIL_OPERATOR_A || "op-a@krishihat-dev.example";
  const operatorAPassword = e2eEnv.PASSWORD_OPERATOR_A || "";
  const operatorBEmail = e2eEnv.EMAIL_OPERATOR_B || "op-b@krishihat-dev.example";
  const operatorBPassword = e2eEnv.PASSWORD_OPERATOR_B || "";

  if (!operatorAPassword || !operatorBPassword) {
    record("Operator credentials", "Blocked", "Missing passwords in .env.e2e.local");
    process.exit(1);
  }

  const opAAuth = await signInAndGetJwt(operatorAEmail, operatorAPassword);
  console.log(`Operator A sign-in: status ${opAAuth.status} (token: ${!!opAAuth.token})`);
  record(
    "Operator A sign-in + JWT",
    opAAuth.token ? "Passed" : "Failed",
    `status ${opAAuth.status}`,
  );

  const opBAuth = await signInAndGetJwt(operatorBEmail, operatorBPassword);
  console.log(`Operator B sign-in: status ${opBAuth.status} (token: ${!!opBAuth.token})`);
  record(
    "Operator B sign-in + JWT",
    opBAuth.token ? "Passed" : "Failed",
    `status ${opBAuth.status}`,
  );

  if (!opAAuth.token || !opBAuth.token) {
    record("Operator authentication", "Blocked", "Cannot proceed without JWTs");
    printSummary();
    process.exit(1);
  }

  // ---------- Step 3: Verify Operator A and B batches ----------
  console.log("\n--- Verified Operator Batch Listing ---");

  const opABatches = await httpRequest(
    EXPRESS_BASE,
    "/api/operator/batches",
    "GET",
    null,
    { Authorization: `Bearer ${opAAuth.token}` },
  );
  console.log(`Operator A GET /api/operator/batches: ${opABatches.status}`);
  record(
    "Operator A batch listing",
    opABatches.status === 200 ? "Passed" : "Failed",
    `status ${opABatches.status}`,
  );

  let opABatchItems: Array<{ _id: string; title: string; operatorEmail?: string }>;
  if (opABatches.status === 200) {
    try {
      const parsed = JSON.parse(opABatches.body);
      opABatchItems = ((parsed.data?.items ?? []) as Array<{ _id: string; title: string; operatorEmail?: string }>).map((b) => ({
        _id: b._id,
        title: b.title,
        operatorEmail: b.operatorEmail,
      }));
      console.log(`  Operator A has ${opABatchItems.length} batch(es)`);
      for (const b of opABatchItems) {
        console.log(`    - ${b.title} (${b._id}) operatorEmail exposed: ${!!b.operatorEmail}`);
      }
    } catch {
      record("Operator A batch listing parse", "Failed", "Could not parse response");
    }
  }

  const opBBatches = await httpRequest(
    EXPRESS_BASE,
    "/api/operator/batches",
    "GET",
    null,
    { Authorization: `Bearer ${opBAuth.token}` },
  );
  console.log(`Operator B GET /api/operator/batches: ${opBBatches.status}`);
  record(
    "Operator B batch listing",
    opBBatches.status === 200 ? "Passed" : "Failed",
    `status ${opBBatches.status}`,
  );

  let opBBatchItems: Array<{ _id: string; title: string }>;
  if (opBBatches.status === 200) {
    try {
      const parsed = JSON.parse(opBBatches.body);
      opBBatchItems = ((parsed.data?.items ?? []) as Array<{ _id: string; title: string }>).map((b) => ({
        _id: b._id,
        title: b.title,
      }));
      console.log(`  Operator B has ${opBBatchItems.length} batch(es)`);
    } catch {
      record("Operator B batch listing parse", "Failed", "Could not parse response");
    }
  }

  // ---------- Step 4: Operator A batch creation and edit ----------
  console.log("\n--- Operator A: Batch Creation and Edit ---");

  // Inspect active crops
  const cropsRes = await httpRequest(EXPRESS_BASE, "/api/crops", "GET", null);
  let activeCrops: Array<{ _id: string; name: string; isActive: boolean }> = [];
  if (cropsRes.status === 200) {
    try {
      const parsed = JSON.parse(cropsRes.body);
      activeCrops = ((parsed.data?.items ?? []) as Array<{ _id: string; name: string; isActive: boolean }>)
        .filter((c) => c.isActive !== false)
        .map((c) => ({ _id: c._id, name: c.name, isActive: c.isActive }));
      console.log(`Active crops: ${activeCrops.length}`);
      for (const c of activeCrops) {
        console.log(`  - ${c.name} (${c._id}) active=${c.isActive}`);
      }
    } catch {
      record("Crop inspection", "Failed", "Could not parse crops response");
    }
  }

  if (activeCrops.length === 0) {
    record("Batch creation prerequisites", "Blocked", "No active crops found");
    printSummary();
    process.exit(1);
  }

  // Use the first active crop for batch creation
  const testCrop = activeCrops[0];
  if (!testCrop) {
    printSummary();
    process.exit(1);
  }
  const harvestDate = new Date(Date.now() + 86_400_000 * 30).toISOString(); // 30 days future

  const createBatchBody = {
    cropId: testCrop._id,
    title: `E2E Test Batch - Operator A - ${new Date().toISOString().slice(0, 10)}`,
    description: "E2E verification batch created by Operator A for Prompt 02",
    image: "https://example.com/batch-e2e-test.webp",
    district: "Dhaka",
    harvestDate,
    totalKg: 100,
    pricePerKg: 50,
    minOrderKg: 1,
    deliveryCharge: 20,
  };

  // Note: image origin may not be in allowed origins - we may get 400 or 503
  const createBatchRes = await httpRequest(
    EXPRESS_BASE,
    "/api/batches",
    "POST",
    createBatchBody,
    { Authorization: `Bearer ${opAAuth.token}` },
  );
  console.log(`Operator A POST /api/batches: ${createBatchRes.status}`);
  record(
    "Operator A batch creation",
    createBatchRes.status === 201 ? "Passed" : "Failed",
    `status ${createBatchRes.status}`,
  );

  let createdBatchId: string | null = null;
  let createdBatchUpdatedAt: string | null = null;
  if (createBatchRes.status === 201) {
    try {
      const parsed = JSON.parse(createBatchRes.body);
      createdBatchId = parsed.data?.batch?._id ?? null;
      createdBatchUpdatedAt = parsed.data?.batch?.updatedAt ?? null;
      console.log(`  Created batch: ${createdBatchId}, updatedAt: ${createdBatchUpdatedAt}`);
      record(
        "Operator A created batch returned",
        "Passed",
        `batch ID ${createdBatchId}`,
      );
    } catch {
      record("Operator A created batch parse", "Failed", "Could not parse creation response");
    }
  } else {
    console.log(`  Response body: ${createBatchRes.body.slice(0, 500)}`);
  }

  // Edit the newly created batch
  if (createdBatchId && createdBatchUpdatedAt) {
    const editBody = {
      title: `E2E Test Batch - Operator A - EDITED - ${new Date().toISOString().slice(0, 10)}`,
      description: "E2E verification batch edited by Operator A",
      pricePerKg: 55,
    };

    const editBatchRes = await httpRequest(
      EXPRESS_BASE,
      `/api/batches/${createdBatchId}`,
      "PATCH",
      editBody,
      {
        Authorization: `Bearer ${opAAuth.token}`,
        "If-Match": `"${createdBatchUpdatedAt}"`,
      },
    );
    console.log(`Operator A PATCH /api/batches/${createdBatchId}: ${editBatchRes.status}`);
    record(
      "Operator A batch edit",
      editBatchRes.status === 200 ? "Passed" : "Failed",
      `status ${editBatchRes.status}`,
    );

    if (editBatchRes.status === 200) {
      try {
        const parsed = JSON.parse(editBatchRes.body);
        const updatedBatch = parsed.data?.batch ?? {};
        console.log(`  Updated title: ${updatedBatch.title}`);
        console.log(`  Updated pricePerKg: ${updatedBatch.pricePerKg}`);
        const titleMatches = updatedBatch.title === editBody.title;
        const priceMatches = updatedBatch.pricePerKg === editBody.pricePerKg;
        record(
          "Operator A batch edit verified",
          titleMatches && priceMatches ? "Passed" : "Failed",
          `title match: ${titleMatches}, price match: ${priceMatches}`,
        );
      } catch {
        record("Operator A batch edit parse", "Failed", "Could not parse edit response");
      }
    }
  } else {
    record("Operator A batch edit", "Blocked", "No batch created to edit");
  }

  // ---------- Step 5: Operator B ownership denial ----------
  console.log("\n--- Operator B: Ownership Denial ---");

  if (createdBatchId) {
    // Operator B tries to edit Operator A's batch
    const opBEditRes = await httpRequest(
      EXPRESS_BASE,
      `/api/batches/${createdBatchId}`,
      "PATCH",
      { title: "Unauthorized edit by Operator B" },
      {
        Authorization: `Bearer ${opBAuth.token}`,
        "If-Match": `"${createdBatchUpdatedAt}"`,
      },
    );
    console.log(`Operator B PATCH /api/batches/${createdBatchId}: ${opBEditRes.status}`);
    record(
      "Operator B edits Operator A's batch (denied)",
      opBEditRes.status === 403 || opBEditRes.status === 404 ? "Passed" : "Failed",
      `status ${opBEditRes.status} (expected 403 or 404)`,
    );

    // Operator B tries to delete Operator A's batch
    const opBDeleteRes = await httpRequest(
      EXPRESS_BASE,
      `/api/batches/${createdBatchId}`,
      "DELETE",
      null,
      { Authorization: `Bearer ${opBAuth.token}` },
    );
    console.log(`Operator B DELETE /api/batches/${createdBatchId}: ${opBDeleteRes.status}`);
    record(
      "Operator B deletes Operator A's batch (denied)",
      opBDeleteRes.status === 403 || opBDeleteRes.status === 404 ? "Passed" : "Failed",
      `status ${opBDeleteRes.status} (expected 403 or 404)`,
    );

    // Operator B tries to access Operator A's batch orders (private order list path)
    const opBOrdersRes = await httpRequest(
      EXPRESS_BASE,
      `/api/batches/${createdBatchId}/orders`,
      "GET",
      null,
      { Authorization: `Bearer ${opBAuth.token}` },
    );
    console.log(`Operator B GET /api/batches/${createdBatchId}/orders: ${opBOrdersRes.status}`);
    record(
      "Operator B reads Operator A's batch orders (denied)",
      opBOrdersRes.status === 403 || opBOrdersRes.status === 404 ? "Passed" : "Failed",
      `status ${opBOrdersRes.status} (expected 403 or 404)`,
    );
  } else {
    record("Operator B ownership denial tests", "Blocked", "No batch created by Operator A");
  }

  // ---------- Step 6: Operator C unverified restrictions ----------
  console.log("\n--- Operator C: Unverified Restrictions ---");

  const operatorCEmail = e2eEnv.EMAIL_OPERATOR_C || "op-c@krishihat-dev.example";
  const operatorCPassword = e2eEnv.PASSWORD_OPERATOR_C || "";

  if (!operatorCPassword) {
    record("Operator C credentials", "Blocked", "Missing password in .env.e2e.local");
  } else {
    const opCAuth = await signInAndGetJwt(operatorCEmail, operatorCPassword);
    console.log(`Operator C sign-in: status ${opCAuth.status} (token: ${!!opCAuth.token})`);
    record(
      "Operator C sign-in + JWT",
      opCAuth.token ? "Passed" : "Failed",
      `status ${opCAuth.status}`,
    );

    if (opCAuth.token) {
      // Verify role=operator, isVerified=false via batch listing (which returns user context indirectly)
      // We can check by trying batch creation (should be 403 due to requireVerifiedOperator)
      const opCCreateRes = await httpRequest(
        EXPRESS_BASE,
        "/api/batches",
        "POST",
        createBatchBody,
        { Authorization: `Bearer ${opCAuth.token}` },
      );
      console.log(`Operator C POST /api/batches: ${opCCreateRes.status}`);
      record(
        "Operator C batch creation (403)",
        opCCreateRes.status === 403 ? "Passed" : "Failed",
        `status ${opCCreateRes.status} (expected 403)`,
      );

      // Operator C tries to edit any batch (use Operator A's batch if exists, or a non-existent ID)
      const editTargetId = createdBatchId || "000000000000000000000000";
      const opCEditRes = await httpRequest(
        EXPRESS_BASE,
        `/api/batches/${editTargetId}`,
        "PATCH",
        { title: "Unauthorized edit by Operator C" },
        {
          Authorization: `Bearer ${opCAuth.token}`,
          "If-Match": `"${createdBatchUpdatedAt || "000000000000000000000000T00:00:00.000Z"}"`,
        },
      );
      console.log(`Operator C PATCH /api/batches/${editTargetId}: ${opCEditRes.status}`);
      record(
        "Operator C batch modification (403)",
        opCEditRes.status === 403 || opCEditRes.status === 404 ? "Passed" : "Failed",
        `status ${opCEditRes.status} (expected 403 or 404)`,
      );
    }
  }

  // ---------- Step 7: Cross-Buyer privacy E2E ----------
  console.log("\n--- Cross-Buyer Privacy E2E ---");

  const buyerAEmail = e2eEnv.EMAIL_BUYER_A || "buyer-a@krishihat-dev.example";
  const buyerAPassword = e2eEnv.PASSWORD_BUYER_A || "";
  const buyerBEmail = e2eEnv.EMAIL_BUYER_B || "buyer-b@krishihat-dev.example";
  const buyerBPassword = e2eEnv.PASSWORD_BUYER_B || "";

  if (!buyerAPassword || !buyerBPassword) {
    record("Buyer credentials", "Blocked", "Missing passwords in .env.e2e.local");
  } else {
    const buyerAAuth = await signInAndGetJwt(buyerAEmail, buyerAPassword);
    console.log(`Buyer A sign-in: status ${buyerAAuth.status} (token: ${!!buyerAAuth.token})`);
    record(
      "Buyer A sign-in + JWT",
      buyerAAuth.token ? "Passed" : "Failed",
      `status ${buyerAAuth.status}`,
    );

    const buyerBAuth = await signInAndGetJwt(buyerBEmail, buyerBPassword);
    console.log(`Buyer B sign-in: status ${buyerBAuth.status} (token: ${!!buyerBAuth.token})`);
    record(
      "Buyer B sign-in + JWT",
      buyerBAuth.token ? "Passed" : "Failed",
      `status ${buyerBAuth.status}`,
    );

    if (buyerAAuth.token && buyerBAuth.token) {
      // Check if orders can be listed first (DB accessibility check)
      const buyerAListCheck = await httpRequest(
        EXPRESS_BASE,
        "/api/orders/my",
        "GET",
        null,
        { Authorization: `Bearer ${buyerAAuth.token}` },
      );
      console.log(`Buyer A GET /api/orders/my: ${buyerAListCheck.status}`);
      if (buyerAListCheck.status !== 200) {
        console.log(`  Response body: ${buyerAListCheck.body.slice(0, 500)}`);
      }
      // Find an open batch with sufficient stock (catalog always returns status=open)
      const catalogRes = await httpRequest(EXPRESS_BASE, "/api/batches?limit=20", "GET", null);
      let openBatches: Array<{ _id: string; title: string; availableKg: number; minOrderKg: number }> = [];
      if (catalogRes.status === 200) {
        try {
          const parsed = JSON.parse(catalogRes.body);
          const catalogBatches = (parsed.batches ?? []) as Array<{ _id: string; title: string; availableKg: number; minOrderKg: number }>;
          openBatches = catalogBatches
            .filter((b) => b.availableKg > 0)
            .map((b) => ({
              _id: b._id,
              title: b.title,
              availableKg: b.availableKg,
              minOrderKg: b.minOrderKg,
            }));
          console.log(`Open batches with stock: ${openBatches.length}`);
        } catch {
          record("Batch catalog inspection", "Failed", "Could not parse catalog response");
        }
      }

      // Find Operator A's E2E test batch if it exists and is open
      let targetBatch: { _id: string; title: string; availableKg: number; minOrderKg: number } | null = null;
      if (createdBatchId && openBatches.length > 0) {
        const opABatch = openBatches.find((b) => b._id === createdBatchId);
        if (opABatch) targetBatch = opABatch;
      }
      if (!targetBatch && openBatches.length > 0) {
        targetBatch = openBatches[0] ?? null;
      }

      if (targetBatch) {
        console.log(`Selected batch: ${targetBatch.title} (${targetBatch._id}), availableKg: ${targetBatch.availableKg}, minOrderKg: ${targetBatch.minOrderKg}`);

        const orderQty = Math.max(1, targetBatch.minOrderKg);
        const createOrderBody = {
          batchId: targetBatch._id,
          quantityKg: orderQty,
          buyerPhone: "01700000000",
          deliveryAddress: "House 1, Road 1, Gulshan, Dhaka",
          deliveryDistrict: "Dhaka",
        };

        // Buyer A creates order with stable idempotency key
        const buyerACreateRes = await httpRequest(
          EXPRESS_BASE,
          "/api/orders",
          "POST",
          createOrderBody,
          {
            Authorization: `Bearer ${buyerAAuth.token}`,
            "Idempotency-Key": IDEMPOTENCY_KEY,
          },
        );
        console.log(`Buyer A POST /api/orders: ${buyerACreateRes.status}`);
        console.log(`  Response body: ${buyerACreateRes.body.slice(0, 500)}`);
        record(
          "Buyer A order creation",
          buyerACreateRes.status === 201 ? "Passed" : "Failed",
          `status ${buyerACreateRes.status} (expected 201)`,
        );

        let buyerAOrderId: string | null = null;
        if (buyerACreateRes.status === 201) {
          try {
            const parsed = JSON.parse(buyerACreateRes.body);
            buyerAOrderId = parsed.data?.order?._id ?? null;
            console.log(`  Created order: ${buyerAOrderId}`);
            record(
              "Buyer A order returned",
              "Passed",
              `order ID ${buyerAOrderId}`,
            );
          } catch {
            record("Buyer A order parse", "Failed", "Could not parse order creation response");
          }
        }

        // Test 1: Buyer A reads own order (200)
        if (buyerAOrderId) {
          const buyerAReadRes = await httpRequest(
            EXPRESS_BASE,
            `/api/orders/${buyerAOrderId}`,
            "GET",
            null,
            { Authorization: `Bearer ${buyerAAuth.token}` },
          );
          console.log(`Buyer A GET /api/orders/${buyerAOrderId}: ${buyerAReadRes.status}`);
          record(
            "Buyer A reads own order (200)",
            buyerAReadRes.status === 200 ? "Passed" : "Failed",
            `status ${buyerAReadRes.status}`,
          );

          // Test 2: Buyer B reads Buyer A's order (403 or 404)
          const buyerBReadRes = await httpRequest(
            EXPRESS_BASE,
            `/api/orders/${buyerAOrderId}`,
            "GET",
            null,
            { Authorization: `Bearer ${buyerBAuth.token}` },
          );
          console.log(`Buyer B GET /api/orders/${buyerAOrderId}: ${buyerBReadRes.status}`);
          record(
            "Buyer B reads Buyer A's order (403/404)",
            buyerBReadRes.status === 403 || buyerBReadRes.status === 404 ? "Passed" : "Failed",
            `status ${buyerBReadRes.status} (expected 403 or 404)`,
          );

          // Test 3: Buyer B lists own orders - must not include Buyer A's order
          const buyerBListRes = await httpRequest(
            EXPRESS_BASE,
            "/api/orders/my",
            "GET",
            null,
            { Authorization: `Bearer ${buyerBAuth.token}` },
          );
          console.log(`Buyer B GET /api/orders/my: ${buyerBListRes.status}`);
          let buyerBAOrderFound = false;
          if (buyerBListRes.status === 200) {
            try {
              const parsed = JSON.parse(buyerBListRes.body);
              const items = (parsed.data?.items ?? []) as Array<{ _id: string }>;
              buyerBAOrderFound = items.some((o) => o._id === buyerAOrderId);
              console.log(`  Buyer B has ${items.length} order(s), Buyer A's order present: ${buyerBAOrderFound}`);
            } catch {
              record("Buyer B order list parse", "Failed", "Could not parse order list response");
            }
          }
          record(
            "Buyer B list excludes Buyer A's order",
            buyerBListRes.status === 200 && !buyerBAOrderFound ? "Passed" : "Failed",
            `status ${buyerBListRes.status}, A's order present: ${buyerBAOrderFound}`,
          );

          // Test 4: Idempotency replay - same key, same body -> 200 with original order
          const buyerAReplayRes = await httpRequest(
            EXPRESS_BASE,
            "/api/orders",
            "POST",
            createOrderBody,
            {
              Authorization: `Bearer ${buyerAAuth.token}`,
              "Idempotency-Key": IDEMPOTENCY_KEY,
            },
          );
          console.log(`Buyer A idempotency replay: ${buyerAReplayRes.status}`);
          record(
            "Idempotency replay same key+body (200)",
            buyerAReplayRes.status === 200 ? "Passed" : "Failed",
            `status ${buyerAReplayRes.status} (expected 200)`,
          );

          // Test 5: Same key, different body -> 409
          const conflictBody = { ...createOrderBody, quantityKg: orderQty + 1 };
          const buyerAConflictRes = await httpRequest(
            EXPRESS_BASE,
            "/api/orders",
            "POST",
            conflictBody,
            {
              Authorization: `Bearer ${buyerAAuth.token}`,
              "Idempotency-Key": IDEMPOTENCY_KEY,
            },
          );
          console.log(`Buyer A idempotency conflict: ${buyerAConflictRes.status}`);
          record(
            "Idempotency same key diff body (409)",
            buyerAConflictRes.status === 409 ? "Passed" : "Failed",
            `status ${buyerAConflictRes.status} (expected 409)`,
          );
        } else {
          record("Buyer A order creation", "Blocked", "No order ID returned");
        }
      } else {
        record("Cross-buyer privacy", "Blocked", "No open batch with stock available");
      }
    }
  }

  printSummary();
}

function printSummary() {
  console.log("\n=== Prompt 02 Test Summary ===");
  let passed = 0, failed = 0, blocked = 0, notTested = 0;
  for (const r of results) {
    if (r.status === "Passed") passed++;
    else if (r.status === "Failed") failed++;
    else if (r.status === "Blocked") blocked++;
    else notTested++;
    console.log(`  [${r.status}] ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  console.log(`\nTotal: ${results.length} | Passed: ${passed} | Failed: ${failed} | Blocked: ${blocked} | Not Tested: ${notTested}`);
}

main().catch((e) => {
  console.error("FATAL:", e.message);
  process.exit(1);
});
