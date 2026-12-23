import { createRemoteJWKSet } from "jose";
import { env } from "./env";

/**
 * Public JWKS verification settings for the Express server.
 *
 * Express never possesses BetterAuth's secret or signing keys. It fetches the
 * public JSON Web Key Set from the Next.js auth route and verifies Bearer JWTs
 * cryptographically with `jose`.
 *
 * Caching/rotation behavior (via jose's remote JWKS resolver):
 * - parsed keys are cached for up to 10 minutes (cacheMaxAge);
 * - an unknown `kid` triggers a refresh at most once per cooldown window
 *   (5 seconds here), which handles key rotation without fetching on every
 *   request;
 * - JWKS fetches time out after 5 seconds.
 */

export const AUTH_JWT_ALGORITHM = "EdDSA" as const;

export const AUTH_JWKS_URL = env.BETTER_AUTH_JWKS_URL;
export const AUTH_JWT_ISSUER = env.BETTER_AUTH_ISSUER;
export const AUTH_JWT_AUDIENCE = env.BETTER_AUTH_AUDIENCE;

export interface AuthJwksOptions {
  readonly timeoutDuration?: number;
  readonly cooldownDuration?: number;
  readonly cacheMaxAge?: number;
}

export const DEFAULT_AUTH_JWKS_OPTIONS: Required<AuthJwksOptions> = Object.freeze({
  timeoutDuration: 5_000,
  cooldownDuration: 5_000,
  cacheMaxAge: 600_000,
});

/**
 * Validates a JWKS URL without echoing its value in any error. Only public
 * http(s) URLs are accepted, so credentials can never be embedded/leaked.
 */
export function parseAuthJwksUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid JWKS URL configuration.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("JWKS URL must use http or https.");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
    throw new Error("JWKS URL must not contain credentials or a fragment.");
  }
  return parsed;
}

/** Creates an isolated remote JWKS resolver (also used by unit tests). */
export function createAuthRemoteJwks(
  url: string = AUTH_JWKS_URL,
  options: AuthJwksOptions = {},
): ReturnType<typeof createRemoteJWKSet> {
  return createRemoteJWKSet(parseAuthJwksUrl(url), {
    timeoutDuration: options.timeoutDuration ?? DEFAULT_AUTH_JWKS_OPTIONS.timeoutDuration,
    cooldownDuration: options.cooldownDuration ?? DEFAULT_AUTH_JWKS_OPTIONS.cooldownDuration,
    cacheMaxAge: options.cacheMaxAge ?? DEFAULT_AUTH_JWKS_OPTIONS.cacheMaxAge,
  });
}

/** Shared remote JWKS resolver for Express token verification. */
export const authRemoteJwks: ReturnType<typeof createRemoteJWKSet> = createAuthRemoteJwks();
