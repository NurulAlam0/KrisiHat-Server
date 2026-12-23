import path from "node:path";
import dotenv from "dotenv";

import { isAllowedImageProtocol } from "../utils/origin-policy";
import { getMongoDatabaseNameFromUri } from "./mongo-uri";

// Load server/.env regardless of the directory the process was started from.
// In development this file runs from src/config; in production from dist/config.
dotenv.config({ path: path.resolve(__dirname, "../../.env"), quiet: true });

export const NODE_ENVIRONMENTS = ["development", "production", "test"] as const;
export type NodeEnv = (typeof NODE_ENVIRONMENTS)[number];

/** Default BetterAuth app origin; Express only needs it to locate JWKS/issuer/audience. */
export const DEFAULT_BETTER_AUTH_URL = "http://localhost:3000";
export const DEFAULT_BETTER_AUTH_JWKS_PATH = "/api/auth/jwks";

export interface BetterAuthVerificationEnv {
  readonly BETTER_AUTH_URL: string;
  readonly BETTER_AUTH_JWKS_URL: string;
  readonly BETTER_AUTH_ISSUER: string;
  readonly BETTER_AUTH_AUDIENCE: string;
}

export interface BetterAuthVerificationParseResult {
  readonly config: BetterAuthVerificationEnv;
  readonly errors: readonly string[];
}

type EnvSource = Readonly<Record<string, string | undefined>>;

function readFrom(source: EnvSource, key: string): string {
  return (source[key] ?? "").trim();
}

/**
 * Normalizes a canonical http(s) URL without credentials, query or fragment.
 * Returns null when invalid. Values are never embedded in error messages.
 */
function canonicalHttpUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username !== "" || url.password !== "") return null;
    if (url.search !== "" || url.hash !== "") return null;
    return raw.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Parses BetterAuth JWT verification settings for the Express server.
 *
 * Defaults keep the server aligned with the client defaults:
 * - BETTER_AUTH_URL defaults to http://localhost:3000
 * - BETTER_AUTH_JWKS_URL defaults to ${BETTER_AUTH_URL}/api/auth/jwks
 * - BETTER_AUTH_ISSUER and BETTER_AUTH_AUDIENCE default to BETTER_AUTH_URL
 *
 * Express only needs public verification settings; it never receives the
 * BetterAuth secret. Errors list offending key names without values.
 */
export function parseBetterAuthVerificationEnv(
  source: EnvSource,
): BetterAuthVerificationParseResult {
  const parsedErrors: string[] = [];

  const rawBaseUrl = readFrom(source, "BETTER_AUTH_URL");
  let baseUrl = DEFAULT_BETTER_AUTH_URL;
  if (rawBaseUrl !== "") {
    const normalized = canonicalHttpUrl(rawBaseUrl);
    if (normalized === null) {
      parsedErrors.push(
        "BETTER_AUTH_URL must be an http(s) URL without credentials, query or fragment",
      );
    } else {
      baseUrl = normalized;
    }
  }

  const parseUrl = (key: string, fallback: string): string => {
    const raw = readFrom(source, key);
    if (raw === "") return fallback;
    const normalized = canonicalHttpUrl(raw);
    if (normalized === null) {
      parsedErrors.push(
        `${key} must be an http(s) URL without credentials, query or fragment`,
      );
      return fallback;
    }
    return normalized;
  };

  return {
    errors: parsedErrors,
    config: {
      BETTER_AUTH_URL: baseUrl,
      BETTER_AUTH_JWKS_URL: parseUrl(
        "BETTER_AUTH_JWKS_URL",
        `${baseUrl}${DEFAULT_BETTER_AUTH_JWKS_PATH}`,
      ),
      BETTER_AUTH_ISSUER: parseUrl("BETTER_AUTH_ISSUER", baseUrl),
      BETTER_AUTH_AUDIENCE: parseUrl("BETTER_AUTH_AUDIENCE", baseUrl),
    },
  };
}

export interface ServerEnv extends BetterAuthVerificationEnv {
  readonly NODE_ENV: NodeEnv;
  readonly PORT: number;
  readonly CLIENT_URL: string;
  readonly CROP_IMAGE_ALLOWED_ORIGINS: readonly string[];
  readonly BATCH_IMAGE_ALLOWED_ORIGINS: readonly string[];
  readonly MONGODB_URI: string | undefined;
  readonly BETTER_AUTH_SECRET: string | undefined;
  readonly JWT_SECRET: string | undefined;
  readonly STRIPE_SECRET_KEY: string | undefined;
  readonly STRIPE_WEBHOOK_SECRET: string | undefined;
  readonly STRIPE_CURRENCY: string | undefined;
  readonly STRIPE_TEST_ACCOUNT_ID: string | undefined;
  readonly GEMINI_API_KEY: string | undefined;
  readonly GEMINI_MODEL: string;
}

const errors: string[] = [];
const source = process.env;

function read(key: string): string {
  return (source[key] ?? "").trim();
}

function parseNodeEnv(): NodeEnv {
  const raw = read("NODE_ENV");
  if (raw === "") return "development";
  if ((NODE_ENVIRONMENTS as readonly string[]).includes(raw)) {
    return raw as NodeEnv;
  }
  errors.push(
    `NODE_ENV must be one of: ${NODE_ENVIRONMENTS.join(", ")} (received "${raw}")`,
  );
  return "development";
}

function parsePort(): number {
  const raw = read("PORT");
  if (raw === "") return 5000;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push(`PORT must be an integer between 1 and 65535 (received "${raw}")`);
    return 5000;
  }
  return port;
}

function parseUrl(key: string, fallback: string): string {
  const raw = read(key);
  const candidate = raw === "" ? fallback : raw;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      errors.push(`${key} must use http or https (received "${candidate}")`);
      return fallback;
    }
    return candidate.replace(/\/+$/, "");
  } catch {
    errors.push(`${key} must be a valid URL (received "${candidate}")`);
    return fallback;
  }
}

function optional(key: string): string | undefined {
  const value = read(key);
  return value === "" ? undefined : value;
}

function parseOptionalMongoUri(key: string): string | undefined {
  const value = optional(key);
  if (value !== undefined && getMongoDatabaseNameFromUri(value) === undefined) {
    errors.push(
      `${key} must be a MongoDB URI with a valid database name in its path`,
    );
    return undefined;
  }
  return value;
}

function parseOptionalSecret(key: string, minLength = 32): string | undefined {
  const value = optional(key);
  if (value !== undefined && value.length < minLength) {
    errors.push(`${key} must be at least ${minLength} characters when set`);
    return undefined;
  }
  return value;
}

function parseOptionalStripeSecretKey(key: string): string | undefined {
  const value = optional(key);
  if (value !== undefined && !isTestStripeSecretKey(value)) {
    errors.push(`${key} must be an explicitly configured Stripe test secret key (sk_test_...)`);
    return undefined;
  }
  return value;
}

export function isTestStripeSecretKey(value: string): boolean {
  return /^sk_test_[A-Za-z0-9_]{8,}$/.test(value);
}

function parseOptionalStripeTestAccountId(key: string): string | undefined {
  const value = optional(key);
  if (value !== undefined && !/^acct_[A-Za-z0-9]{8,}$/.test(value)) {
    errors.push(`${key} must be a Stripe account ID (acct_...)`);
    return undefined;
  }
  return value;
}

function parseOptionalStripeWebhookSecret(key: string): string | undefined {
  const value = optional(key);
  if (value !== undefined && !/^whsec_[A-Za-z0-9_]+$/.test(value)) {
    errors.push(`${key} must be a Stripe webhook signing secret (whsec_...)`);
    return undefined;
  }
  return value;
}

function parseOptionalCurrency(key: string): string | undefined {
  const value = optional(key);
  if (value === undefined) return undefined;
  const normalized = value.toLowerCase();
  if (!/^[a-z]{3}$/.test(normalized)) {
    errors.push(`${key} must be a 3-letter ISO currency code such as "bdt"`);
    return undefined;
  }
  return normalized;
}

/**
 * Parses a comma-separated image origin allowlist. HTTPS is required except
 * for loopback hosts (http://localhost:5000) so local development can serve
 * uploaded images from the API origin itself.
 */
function parseOptionalHttpsOrigins(key: string): readonly string[] {
  const raw = read(key);
  if (raw === "") return [];

  const origins: string[] = [];
  for (const entry of raw.split(",").map((part) => part.trim())) {
    try {
      const url = new URL(entry);
      if (
        entry === "" ||
        !isAllowedImageProtocol(url) ||
        url.username !== "" ||
        url.password !== "" ||
        url.pathname !== "/" ||
        url.search !== "" ||
        url.hash !== ""
      ) {
        throw new Error("invalid origin");
      }
      origins.push(url.origin);
    } catch {
      errors.push(
        `${key} must contain only comma-separated HTTPS origins (loopback HTTP allowed for development) without paths or credentials`,
      );
      return [];
    }
  }
  return [...new Set(origins)];
}

function parseOptionalGeminiKey(key: string): string | undefined {
  const value = optional(key);
  if (value !== undefined && /\s/.test(value)) {
    errors.push(`${key} must not contain whitespace`);
    return undefined;
  }
  return value;
}

function parseGeminiModel(): string {
  const raw = read("GEMINI_MODEL");
  const model = raw === "" ? "gemini-2.5-flash" : raw;
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(model)) {
    errors.push("GEMINI_MODEL must contain 1-128 supported model-name characters");
    return "gemini-2.5-flash";
  }
  return model;
}

const authVerification = parseBetterAuthVerificationEnv(source);
if (authVerification.errors.length > 0) errors.push(...authVerification.errors);

const parsedEnv: ServerEnv = {
  NODE_ENV: parseNodeEnv(),
  PORT: parsePort(),
  CLIENT_URL: parseUrl("CLIENT_URL", "http://localhost:3000"),
  CROP_IMAGE_ALLOWED_ORIGINS: parseOptionalHttpsOrigins("CROP_IMAGE_ALLOWED_ORIGINS"),
  BATCH_IMAGE_ALLOWED_ORIGINS: parseOptionalHttpsOrigins("BATCH_IMAGE_ALLOWED_ORIGINS"),
  MONGODB_URI: parseOptionalMongoUri("MONGODB_URI"),
  ...authVerification.config,
  BETTER_AUTH_SECRET: parseOptionalSecret("BETTER_AUTH_SECRET"),
  JWT_SECRET: parseOptionalSecret("JWT_SECRET"),
  STRIPE_SECRET_KEY: parseOptionalStripeSecretKey("STRIPE_SECRET_KEY"),
  STRIPE_WEBHOOK_SECRET: parseOptionalStripeWebhookSecret("STRIPE_WEBHOOK_SECRET"),
  STRIPE_CURRENCY: parseOptionalCurrency("STRIPE_CURRENCY"),
  STRIPE_TEST_ACCOUNT_ID: parseOptionalStripeTestAccountId("STRIPE_TEST_ACCOUNT_ID"),
  GEMINI_API_KEY: parseOptionalGeminiKey("GEMINI_API_KEY"),
  GEMINI_MODEL: parseGeminiModel(),
};

if (errors.length > 0) {
  throw new Error(`Invalid environment configuration:\n - ${errors.join("\n - ")}`);
}

export const env: ServerEnv = Object.freeze(parsedEnv);
