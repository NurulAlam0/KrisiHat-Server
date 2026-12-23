import * as dotenv from "dotenv";
import * as path from "path";
import * as http from "http";
import * as fs from "fs";

dotenv.config({ path: path.resolve("C:/Users/Lenovo/Desktop/PH Project/Krisihat Project/KrishiHaat/server/.env") });
const E2E_PATH = "C:/Users/Lenovo/Desktop/PH Project/Krisihat Project/KrishiHaat/server/.env.e2e.local";

function loadEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, "utf8");
  const env: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

const e2eEnv = loadEnvFile(E2E_PATH);
const NEXTJS_BASE = "http://localhost:3000";

function httpRequest(
  baseUrl: string,
  p: string,
  method: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(p, baseUrl);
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
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: data }));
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

async function main() {
  const accounts = [
    { email: e2eEnv.EMAIL_ADMIN, password: e2eEnv.PASSWORD_ADMIN, label: "Admin" },
    { email: e2eEnv.EMAIL_OPERATOR_A, password: e2eEnv.PASSWORD_OPERATOR_A, label: "Operator A" },
    { email: e2eEnv.EMAIL_OPERATOR_B, password: e2eEnv.PASSWORD_OPERATOR_B, label: "Operator B" },
    { email: e2eEnv.EMAIL_OPERATOR_C, password: e2eEnv.PASSWORD_OPERATOR_C, label: "Operator C" },
    { email: e2eEnv.EMAIL_BUYER_A, password: e2eEnv.PASSWORD_BUYER_A, label: "Buyer A" },
    { email: e2eEnv.EMAIL_BUYER_B, password: e2eEnv.PASSWORD_BUYER_B, label: "Buyer B" },
  ];

  let allOk = true;
  for (const acc of accounts) {
    const signInRes = await httpRequest(NEXTJS_BASE, "/api/auth/sign-in/email", "POST", { email: acc.email, password: acc.password });
    if (signInRes.status !== 200) {
      console.log(`  ${acc.label} (${acc.email}): SIGN-IN FAILED status ${signInRes.status}`);
      allOk = false;
      continue;
    }
    const cookies = extractSetCookie(signInRes.headers);
    const cookieHeader = cookies.join("; ");
    const tokenRes = await httpRequest(NEXTJS_BASE, "/api/auth/token", "GET", null, { Cookie: cookieHeader, Origin: "http://localhost:3000" });
    if (tokenRes.status !== 200) {
      console.log(`  ${acc.label} (${acc.email}): TOKEN FAILED status ${tokenRes.status}`);
      allOk = false;
      continue;
    }
    try {
      const parsed = JSON.parse(tokenRes.body);
      const hasToken = !!parsed.token;
      console.log(`  ${acc.label} (${acc.email}): OK (token: ${hasToken ? "yes" : "no"})`);
      if (!hasToken) allOk = false;
    } catch {
      console.log(`  ${acc.label} (${acc.email}): TOKEN PARSE FAILED`);
      allOk = false;
    }
  }

  console.log(`\n${allOk ? "ALL LOGINS OK" : "SOME LOGINS FAILED"}`);
  process.exit(allOk ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
