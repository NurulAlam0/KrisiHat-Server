import { errors as joseErrors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import {
  AUTH_JWT_ALGORITHM,
  AUTH_JWT_AUDIENCE,
  AUTH_JWT_ISSUER,
  authRemoteJwks,
} from "../config/auth-jwks";
import { USER_ROLES, type UserRole } from "../types/enums";
import { EMAIL_REGEX } from "./validation";

/**
 * Express-side Bearer JWT verification using the public BetterAuth JWKS.
 *
 * Security properties:
 * - only EdDSA (Ed25519) tokens signed by a key in the remote JWKS are accepted;
 * - issuer, audience, expiration, subject and typed custom claims are checked;
 * - the BetterAuth secret is never used or required here;
 * - tokens, signatures and raw claim sets are never logged or attached to
 *   thrown errors.
 *
 * No Express middleware is implemented in this module; a later prompt can call
 * `verifyAuthorizationHeader` from role/auth middleware.
 */

export type AuthTokenErrorCode =
  | "MISSING_BEARER_TOKEN"
  | "MALFORMED_AUTHORIZATION_HEADER"
  | "INVALID_TOKEN"
  | "INVALID_SIGNATURE"
  | "TOKEN_EXPIRED"
  | "INVALID_ISSUER"
  | "INVALID_AUDIENCE"
  | "MISSING_REQUIRED_CLAIM"
  | "INVALID_TOKEN_CLAIMS"
  | "UNSUPPORTED_TOKEN_ALGORITHM"
  | "SIGNING_KEY_NOT_FOUND"
  | "JWKS_UNAVAILABLE";

export class AuthTokenError extends Error {
  readonly code: AuthTokenErrorCode;
  /** Suggested HTTP status for a later middleware/error handler. */
  readonly statusCode: number;

  constructor(code: AuthTokenErrorCode, message: string) {
    super(message);
    this.name = "AuthTokenError";
    this.code = code;
    this.statusCode = code === "JWKS_UNAVAILABLE" ? 503 : 401;
  }
}

export interface AuthenticatedIdentity {
  /** Stable BetterAuth user id (equal to the JWT subject). */
  readonly id: string;
  readonly subject: string;
  readonly email: string;
  readonly role: UserRole;
  readonly isVerified: boolean;
  readonly issuer: string;
  readonly audience: string;
  /** Seconds since the Unix epoch (JWT `iat`). */
  readonly issuedAt: number;
  /** Seconds since the Unix epoch (JWT `exp`). */
  readonly expiresAt: number;
}

export interface VerifyAuthTokenOptions {
  /** Override for tests; defaults to the shared remote JWKS resolver. */
  readonly jwks?: JWTVerifyGetKey;
  readonly issuer?: string;
  readonly audience?: string;
}

export const REQUIRED_AUTH_TOKEN_CLAIMS = [
  "sub",
  "email",
  "role",
  "isVerified",
  "iat",
  "exp",
  "iss",
  "aud",
] as const;

const MAX_TOKEN_LENGTH = 16_384;
const COMPACT_JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function isCompactJwt(value: string): boolean {
  return value.length > 0 && value.length <= MAX_TOKEN_LENGTH && COMPACT_JWT_PATTERN.test(value);
}

/**
 * Extracts exactly one Bearer JWT from an Authorization header value.
 * Missing headers, duplicated headers and malformed schemes/tokens are
 * rejected with typed errors that never contain the supplied value.
 */
export function extractBearerToken(
  authorization: string | readonly string[] | undefined | null,
): string {
  let value: string;
  if (typeof authorization === "string") {
    value = authorization;
  } else if (
    Array.isArray(authorization) &&
    authorization.length === 1 &&
    typeof authorization[0] === "string"
  ) {
    value = authorization[0];
  } else if (authorization === undefined || authorization === null) {
    throw new AuthTokenError("MISSING_BEARER_TOKEN", "Authorization header is required.");
  } else {
    throw new AuthTokenError(
      "MALFORMED_AUTHORIZATION_HEADER",
      "Authorization header must contain a single Bearer token.",
    );
  }

  const trimmed = value.trim();
  if (trimmed === "") {
    throw new AuthTokenError("MISSING_BEARER_TOKEN", "Authorization header is required.");
  }

  const match = /^Bearer[ \t]+(\S+)$/i.exec(trimmed);
  const token = match?.[1];
  if (token === undefined || !isCompactJwt(token)) {
    throw new AuthTokenError(
      "MALFORMED_AUTHORIZATION_HEADER",
      "Authorization header must use the Bearer scheme with a valid JWT.",
    );
  }
  return token;
}

function mapJoseError(error: unknown): AuthTokenError {
  if (error instanceof AuthTokenError) return error;

  if (error instanceof joseErrors.JWTExpired) {
    return new AuthTokenError("TOKEN_EXPIRED", "Access token has expired.");
  }

  if (error instanceof joseErrors.JWTClaimValidationFailed) {
    const { claim, reason } = error;
    if (claim === "iss") {
      return new AuthTokenError("INVALID_ISSUER", "Token issuer is not recognized.");
    }
    if (claim === "aud") {
      return new AuthTokenError("INVALID_AUDIENCE", "Token audience is not recognized.");
    }
    if (reason === "missing") {
      return new AuthTokenError(
        "MISSING_REQUIRED_CLAIM",
        `Access token is missing the required "${claim}" claim.`,
      );
    }
    return new AuthTokenError("INVALID_TOKEN_CLAIMS", "Access token claims are invalid.");
  }

  if (
    error instanceof joseErrors.JOSEAlgNotAllowed ||
    error instanceof joseErrors.JOSENotSupported
  ) {
    return new AuthTokenError(
      "UNSUPPORTED_TOKEN_ALGORITHM",
      "Access token uses an unsupported signing algorithm.",
    );
  }

  if (error instanceof joseErrors.JWSSignatureVerificationFailed) {
    return new AuthTokenError("INVALID_SIGNATURE", "Access token signature is invalid.");
  }

  if (
    error instanceof joseErrors.JWKSNoMatchingKey ||
    error instanceof joseErrors.JWKSMultipleMatchingKeys
  ) {
    return new AuthTokenError("SIGNING_KEY_NOT_FOUND", "Token signing key is not recognized.");
  }

  if (
    error instanceof joseErrors.JWKSTimeout ||
    error instanceof joseErrors.JWKSInvalid ||
    error instanceof joseErrors.JWKInvalid
  ) {
    return new AuthTokenError("JWKS_UNAVAILABLE", "Signing keys are temporarily unavailable.");
  }

  if (
    error instanceof joseErrors.JWSInvalid ||
    error instanceof joseErrors.JWTInvalid ||
    error instanceof joseErrors.JWEInvalid
  ) {
    return new AuthTokenError("INVALID_TOKEN", "Access token is malformed.");
  }

  if (error instanceof joseErrors.JOSEError) {
    // Network failures from the remote JWKS fetch can surface as a generic
    // JOSE error (e.g. non-200 response); treat those as key retrieval outages.
    if (
      error.code === "ERR_JOSE_GENERIC" ||
      error.code === "ERR_JWKS_INVALID" ||
      error.code === "ERR_JWKS_TIMEOUT"
    ) {
      return new AuthTokenError("JWKS_UNAVAILABLE", "Signing keys are temporarily unavailable.");
    }
    return new AuthTokenError("INVALID_TOKEN", "Access token is invalid.");
  }

  if (error instanceof TypeError) {
    // fetch() rejects with TypeError when the JWKS host is unreachable.
    return new AuthTokenError("JWKS_UNAVAILABLE", "Signing keys are temporarily unavailable.");
  }

  return new AuthTokenError("INVALID_TOKEN", "Access token is invalid.");
}

function validateIdentityClaims(
  payload: JWTPayload,
  expected: { issuer: string; audience: string },
): AuthenticatedIdentity {
  const subject = payload.sub;
  if (
    typeof subject !== "string" ||
    subject.length === 0 ||
    subject.length > 256 ||
    subject.trim() !== subject
  ) {
    throw new AuthTokenError("INVALID_TOKEN_CLAIMS", "Access token subject is invalid.");
  }

  // Tokens issued by our BetterAuth config carry `id` as a convenience copy of
  // the subject. If present it must match the authoritative `sub` claim.
  if (Object.prototype.hasOwnProperty.call(payload, "id")) {
    if (payload.id !== subject) {
      throw new AuthTokenError("INVALID_TOKEN_CLAIMS", "Access token identity claims do not match.");
    }
  }

  if (
    typeof payload.email !== "string" ||
    payload.email.length > 254 ||
    !EMAIL_REGEX.test(payload.email.trim())
  ) {
    throw new AuthTokenError("INVALID_TOKEN_CLAIMS", "Access token email is invalid.");
  }
  const email = payload.email.trim().toLowerCase();

  if (
    typeof payload.role !== "string" ||
    !(USER_ROLES as readonly string[]).includes(payload.role)
  ) {
    throw new AuthTokenError("INVALID_TOKEN_CLAIMS", "Access token role is invalid.");
  }
  const role = payload.role as UserRole;

  if (typeof payload.isVerified !== "boolean") {
    throw new AuthTokenError("INVALID_TOKEN_CLAIMS", "Access token verification status is invalid.");
  }
  const isVerified = payload.isVerified;

  const issuedAt = payload.iat;
  const expiresAt = payload.exp;
  if (
    typeof issuedAt !== "number" ||
    !Number.isInteger(issuedAt) ||
    issuedAt < 0 ||
    typeof expiresAt !== "number" ||
    !Number.isInteger(expiresAt) ||
    expiresAt <= issuedAt
  ) {
    throw new AuthTokenError("INVALID_TOKEN_CLAIMS", "Access token timestamps are invalid.");
  }

  return Object.freeze({
    id: subject,
    subject,
    email,
    role,
    isVerified,
    issuer: expected.issuer,
    audience: expected.audience,
    issuedAt,
    expiresAt,
  });
}

/**
 * Verifies a compact BetterAuth JWT and returns a minimal typed identity.
 * Throws AuthTokenError for malformed, expired, wrongly signed/issued/audienced
 * tokens, missing claims, unknown signing keys and JWKS outages.
 */
export async function verifyAuthToken(
  token: string,
  options: VerifyAuthTokenOptions = {},
): Promise<AuthenticatedIdentity> {
  if (typeof token !== "string" || !isCompactJwt(token)) {
    throw new AuthTokenError("INVALID_TOKEN", "Access token is malformed.");
  }

  const issuer = options.issuer ?? AUTH_JWT_ISSUER;
  const audience = options.audience ?? AUTH_JWT_AUDIENCE;
  const keyResolver = options.jwks ?? authRemoteJwks;

  let payload: JWTPayload;
  try {
    const result = await jwtVerify(token, keyResolver, {
      issuer,
      audience,
      algorithms: [AUTH_JWT_ALGORITHM],
      requiredClaims: [...REQUIRED_AUTH_TOKEN_CLAIMS],
    });
    payload = result.payload;
  } catch (error) {
    throw mapJoseError(error);
  }

  return validateIdentityClaims(payload, { issuer, audience });
}

/**
 * Convenience entry for Express handlers: extracts the Bearer token from an
 * Authorization header and verifies it against the BetterAuth JWKS.
 */
export async function verifyAuthorizationHeader(
  authorization: string | readonly string[] | undefined | null,
  options: VerifyAuthTokenOptions = {},
): Promise<AuthenticatedIdentity> {
  return verifyAuthToken(extractBearerToken(authorization), options);
}
