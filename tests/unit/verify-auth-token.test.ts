import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  SignJWT,
  exportJWK,
  generateKeyPair,
  type JWK,
} from "jose";
import {
  createAuthRemoteJwks,
  parseAuthJwksUrl,
} from "../../src/config/auth-jwks";
import {
  parseBetterAuthVerificationEnv,
  DEFAULT_BETTER_AUTH_URL,
  DEFAULT_BETTER_AUTH_JWKS_PATH,
} from "../../src/config/env";
import {
  AuthTokenError,
  extractBearerToken,
  verifyAuthToken,
  verifyAuthorizationHeader,
  type AuthTokenErrorCode,
} from "../../src/utils/verify-auth-token";

const ISSUER = "http://localhost:3000";
const AUDIENCE = "http://localhost:3000";
const USER_ID = "507f1f77bcf86cd799439011";
const USER_EMAIL = "farmer@example.com";
const NOW_SECONDS = Math.floor(Date.now() / 1000);

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

interface TestKey {
  readonly kid: string;
  readonly privateKey: SigningKey;
  readonly publicJwk: JWK;
}

async function createTestKey(kid: string): Promise<TestKey> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", {
    crv: "Ed25519",
    extractable: true,
  });
  const publicJwk = await exportJWK(publicKey);
  return {
    kid,
    privateKey,
    publicJwk: { ...publicJwk, kid, alg: "EdDSA", use: "sig" },
  };
}

type OmittableClaim = "sub" | "email" | "role" | "isVerified" | "id" | "iat" | "exp" | "iss" | "aud";

interface TokenOptions {
  readonly kid?: string;
  readonly omit?: readonly OmittableClaim[];
  readonly sub?: string;
  readonly email?: string;
  readonly role?: unknown;
  readonly isVerified?: unknown;
  readonly id?: unknown;
  readonly iat?: number;
  readonly exp?: number;
  readonly iss?: string;
  readonly aud?: string;
  readonly extraClaims?: Readonly<Record<string, unknown>>;
}

async function signAccessToken(key: TestKey, options: TokenOptions = {}): Promise<string> {
  const omitted = new Set<OmittableClaim>(options.omit ?? []);
  const payload: Record<string, unknown> = {};

  if (!omitted.has("email")) payload.email = options.email ?? USER_EMAIL;
  if (!omitted.has("role")) payload.role = options.role ?? "user";
  if (!omitted.has("isVerified")) payload.isVerified = options.isVerified ?? false;
  if (!omitted.has("id")) payload.id = options.id ?? USER_ID;
  if (options.extraClaims) Object.assign(payload, options.extraClaims);

  const jwt = new SignJWT(payload).setProtectedHeader({
    alg: "EdDSA",
    kid: options.kid ?? key.kid,
    typ: "JWT",
  });

  if (!omitted.has("iss")) jwt.setIssuer(options.iss ?? ISSUER);
  if (!omitted.has("aud")) jwt.setAudience(options.aud ?? AUDIENCE);
  if (!omitted.has("sub")) jwt.setSubject(options.sub ?? USER_ID);
  if (!omitted.has("iat")) jwt.setIssuedAt(options.iat ?? NOW_SECONDS);
  if (!omitted.has("exp")) jwt.setExpirationTime(options.exp ?? NOW_SECONDS + 900);

  return jwt.sign(key.privateKey);
}

interface JwksServer {
  readonly url: string;
  readonly requestCount: () => number;
  readonly close: () => Promise<void>;
}

async function startJwksServer(initialKeys: readonly JWK[]): Promise<{
  server: JwksServer;
  setKeys: (keys: readonly JWK[]) => void;
}> {
  let keys: readonly JWK[] = initialKeys;
  const statusCode = 200;
  let requests = 0;

  const httpServer: Server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(statusCode, { "content-type": "application/json" });
    response.end(JSON.stringify({ keys }));
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const address = httpServer.address() as AddressInfo;

  return {
    setKeys: (nextKeys) => {
      keys = nextKeys;
    },
    server: {
      url: `http://127.0.0.1:${address.port}/api/auth/jwks`,
      requestCount: () => requests,
      close: () =>
        new Promise<void>((resolve, reject) => {
          httpServer.close((error) => (error ? reject(error) : resolve()));
        }),
    },
  };
}

async function startFailingJwksServer(): Promise<JwksServer> {
  let requests = 0;
  const httpServer = createServer((_request, response) => {
    requests += 1;
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "internal" }));
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const address = httpServer.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/api/auth/jwks`,
    requestCount: () => requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function expectAuthError(
  action: Promise<unknown> | (() => unknown),
  code: AuthTokenErrorCode,
  statusCode = 401,
): Promise<AuthTokenError> {
  let caught: unknown;
  try {
    await (typeof action === "function" ? action() : action);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AuthTokenError, `expected AuthTokenError ${code}`);
  assert.equal(caught.code, code);
  assert.equal(caught.statusCode, statusCode);
  return caught;
}

test("parseBetterAuthVerificationEnv derives defaults from BETTER_AUTH_URL", () => {
  const defaults = parseBetterAuthVerificationEnv({});
  assert.deepEqual(defaults.errors, []);
  assert.equal(defaults.config.BETTER_AUTH_URL, DEFAULT_BETTER_AUTH_URL);
  assert.equal(
    defaults.config.BETTER_AUTH_JWKS_URL,
    `${DEFAULT_BETTER_AUTH_URL}${DEFAULT_BETTER_AUTH_JWKS_PATH}`,
  );
  assert.equal(defaults.config.BETTER_AUTH_ISSUER, DEFAULT_BETTER_AUTH_URL);
  assert.equal(defaults.config.BETTER_AUTH_AUDIENCE, DEFAULT_BETTER_AUTH_URL);

  const derived = parseBetterAuthVerificationEnv({
    BETTER_AUTH_URL: "https://krishihaat.example.com/",
  });
  assert.deepEqual(derived.errors, []);
  assert.equal(derived.config.BETTER_AUTH_URL, "https://krishihaat.example.com");
  assert.equal(
    derived.config.BETTER_AUTH_JWKS_URL,
    "https://krishihaat.example.com/api/auth/jwks",
  );
  assert.equal(derived.config.BETTER_AUTH_ISSUER, "https://krishihaat.example.com");
  assert.equal(derived.config.BETTER_AUTH_AUDIENCE, "https://krishihaat.example.com");
});

test("parseBetterAuthVerificationEnv honors explicit verification overrides", () => {
  const parsed = parseBetterAuthVerificationEnv({
    BETTER_AUTH_URL: "https://app.example.com",
    BETTER_AUTH_JWKS_URL: "https://keys.example.com/.well-known/jwks.json",
    BETTER_AUTH_ISSUER: "https://app.example.com/",
    BETTER_AUTH_AUDIENCE: "https://api.example.com",
  });
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.config.BETTER_AUTH_JWKS_URL, "https://keys.example.com/.well-known/jwks.json");
  assert.equal(parsed.config.BETTER_AUTH_ISSUER, "https://app.example.com");
  assert.equal(parsed.config.BETTER_AUTH_AUDIENCE, "https://api.example.com");
});

test("parseBetterAuthVerificationEnv rejects unsafe URLs without echoing values", () => {
  const parsed = parseBetterAuthVerificationEnv({
    BETTER_AUTH_URL: "ftp://user:super-secret@example.com",
    BETTER_AUTH_JWKS_URL: "http://user:jwks-secret@example.com/jwks",
    BETTER_AUTH_ISSUER: "https://example.com/?token=issuer-secret",
    BETTER_AUTH_AUDIENCE: "not-a-url",
  });
  assert.equal(parsed.errors.length, 4);
  const joined = parsed.errors.join("\n");
  for (const key of [
    "BETTER_AUTH_URL",
    "BETTER_AUTH_JWKS_URL",
    "BETTER_AUTH_ISSUER",
    "BETTER_AUTH_AUDIENCE",
  ]) {
    assert.match(joined, new RegExp(key));
  }
  assert.equal(joined.includes("super-secret"), false);
  assert.equal(joined.includes("jwks-secret"), false);
  assert.equal(joined.includes("issuer-secret"), false);
  assert.equal(parsed.config.BETTER_AUTH_URL, DEFAULT_BETTER_AUTH_URL);
});

test("parseAuthJwksUrl rejects invalid URLs with safe messages", () => {
  assert.throws(() => parseAuthJwksUrl("not a url"), /Invalid JWKS URL/);
  assert.throws(() => parseAuthJwksUrl("ftp://example.com/jwks"), /http or https/);
  assert.throws(
    () => parseAuthJwksUrl("https://user:secret@example.com/jwks"),
    /must not contain credentials/,
  );
  try {
    parseAuthJwksUrl("https://user:top-secret@example.com/jwks");
  } catch (error) {
    assert.ok(error instanceof Error);
    assert.equal(error.message.includes("top-secret"), false);
  }
});

test("extractBearerToken accepts only a single well-formed Bearer JWT", async () => {
  const token = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl";
  assert.equal(extractBearerToken(`Bearer ${token}`), token);
  assert.equal(extractBearerToken(`bearer   ${token}`), token);
  assert.equal(extractBearerToken(`  Bearer\t${token}  `), token);
  assert.equal(extractBearerToken([`Bearer ${token}`]), token);

  await expectAuthError(() => extractBearerToken(undefined), "MISSING_BEARER_TOKEN");
  await expectAuthError(() => extractBearerToken(null), "MISSING_BEARER_TOKEN");
  await expectAuthError(() => extractBearerToken("   "), "MISSING_BEARER_TOKEN");

  for (const header of [
    "Basic dXNlcjpwYXNz",
    "Bearer",
    "Bearer not-a-jwt",
    "Bearer a.b",
    "Bearer a.b.c.d",
    `Bearer ${token}, Bearer ${token}`,
    [`Bearer ${token}`, `Bearer ${token}`],
  ]) {
    await expectAuthError(() => extractBearerToken(header), "MALFORMED_AUTHORIZATION_HEADER");
  }

  try {
    extractBearerToken(`Bearer ${token}.extra`);
  } catch (error) {
    assert.ok(error instanceof AuthTokenError);
    assert.equal(error.message.includes(token), false);
  }
});

test("verifyAuthToken returns the typed identity for a valid EdDSA token", async (t) => {
  const keyA = await createTestKey("key-a");
  const jwks = await startJwksServer([keyA.publicJwk]);
  t.after(() => jwks.server.close());

  const resolver = createAuthRemoteJwks(jwks.server.url, { cooldownDuration: 0 });
  const token = await signAccessToken(keyA, { role: "operator", isVerified: false });
  const identity = await verifyAuthToken(token, {
    jwks: resolver,
    issuer: ISSUER,
    audience: AUDIENCE,
  });

  assert.deepEqual(identity, {
    id: USER_ID,
    subject: USER_ID,
    email: USER_EMAIL,
    role: "operator",
    isVerified: false,
    issuer: ISSUER,
    audience: AUDIENCE,
    issuedAt: NOW_SECONDS,
    expiresAt: NOW_SECONDS + 900,
  });
  assert.equal(Object.isFrozen(identity), true);
  assert.equal(jwks.server.requestCount(), 1);

  const viaHeader = await verifyAuthorizationHeader(`Bearer ${token}`, {
    jwks: resolver,
    issuer: ISSUER,
    audience: AUDIENCE,
  });
  assert.deepEqual(viaHeader, identity);
});

test("remote JWKS resolver caches keys across requests", async (t) => {
  const keyA = await createTestKey("key-cache");
  const jwks = await startJwksServer([keyA.publicJwk]);
  t.after(() => jwks.server.close());

  const resolver = createAuthRemoteJwks(jwks.server.url, { cooldownDuration: 0 });
  const token = await signAccessToken(keyA);

  await verifyAuthToken(token, { jwks: resolver, issuer: ISSUER, audience: AUDIENCE });
  await verifyAuthToken(token, { jwks: resolver, issuer: ISSUER, audience: AUDIENCE });
  await verifyAuthToken(token, { jwks: resolver, issuer: ISSUER, audience: AUDIENCE });

  assert.equal(jwks.server.requestCount(), 1);
});

test("verifyAuthToken rejects a token signed by a different key", async (t) => {
  const trusted = await createTestKey("shared-kid");
  const attacker = await createTestKey("shared-kid");
  const jwks = await startJwksServer([trusted.publicJwk]);
  t.after(() => jwks.server.close());

  const resolver = createAuthRemoteJwks(jwks.server.url, { cooldownDuration: 0 });
  const forged = await signAccessToken(attacker);
  const error = await expectAuthError(
    verifyAuthToken(forged, { jwks: resolver, issuer: ISSUER, audience: AUDIENCE }),
    "INVALID_SIGNATURE",
  );
  assert.equal(error.message.includes(forged), false);
});

test("verifyAuthToken rejects expired tokens", async (t) => {
  const key = await createTestKey("key-exp");
  const jwks = await startJwksServer([key.publicJwk]);
  t.after(() => jwks.server.close());

  const resolver = createAuthRemoteJwks(jwks.server.url, { cooldownDuration: 0 });
  const expired = await signAccessToken(key, {
    iat: NOW_SECONDS - 1000,
    exp: NOW_SECONDS - 10,
  });
  await expectAuthError(
    verifyAuthToken(expired, { jwks: resolver, issuer: ISSUER, audience: AUDIENCE }),
    "TOKEN_EXPIRED",
  );
});

test("verifyAuthToken rejects wrong issuer and wrong audience", async (t) => {
  const key = await createTestKey("key-claims");
  const jwks = await startJwksServer([key.publicJwk]);
  t.after(() => jwks.server.close());

  const resolver = createAuthRemoteJwks(jwks.server.url, { cooldownDuration: 0 });

  const wrongIssuer = await signAccessToken(key, { iss: "https://evil.example.com" });
  await expectAuthError(
    verifyAuthToken(wrongIssuer, { jwks: resolver, issuer: ISSUER, audience: AUDIENCE }),
    "INVALID_ISSUER",
  );

  const wrongAudience = await signAccessToken(key, { aud: "https://other.example.com" });
  await expectAuthError(
    verifyAuthToken(wrongAudience, { jwks: resolver, issuer: ISSUER, audience: AUDIENCE }),
    "INVALID_AUDIENCE",
  );
});

test("verifyAuthToken rejects missing subject/email and malformed claims", async (t) => {
  const key = await createTestKey("key-invalid");
  const jwks = await startJwksServer([key.publicJwk]);
  t.after(() => jwks.server.close());

  const resolver = createAuthRemoteJwks(jwks.server.url, { cooldownDuration: 0 });
  const verify = (token: string) =>
    verifyAuthToken(token, { jwks: resolver, issuer: ISSUER, audience: AUDIENCE });

  await expectAuthError(verify(await signAccessToken(key, { omit: ["email"] })), "MISSING_REQUIRED_CLAIM");
  await expectAuthError(verify(await signAccessToken(key, { omit: ["sub"] })), "MISSING_REQUIRED_CLAIM");
  await expectAuthError(
    verify(await signAccessToken(key, { omit: ["isVerified"] })),
    "MISSING_REQUIRED_CLAIM",
  );
  await expectAuthError(
    verify(await signAccessToken(key, { omit: ["exp"] })),
    "MISSING_REQUIRED_CLAIM",
  );

  await expectAuthError(verify(await signAccessToken(key, { email: "not-an-email" })), "INVALID_TOKEN_CLAIMS");
  await expectAuthError(verify(await signAccessToken(key, { role: "superadmin" })), "INVALID_TOKEN_CLAIMS");
  await expectAuthError(verify(await signAccessToken(key, { isVerified: "false" })), "INVALID_TOKEN_CLAIMS");
  await expectAuthError(
    verify(await signAccessToken(key, { id: "some-other-user" })),
    "INVALID_TOKEN_CLAIMS",
  );
  await expectAuthError(verify("not.a.jwt"), "INVALID_TOKEN");
  await expectAuthError(verify(""), "INVALID_TOKEN");
});

test("verifyAuthToken rejects unsupported or unsafe algorithms", async (t) => {
  const key = await createTestKey("key-alg");
  const jwks = await startJwksServer([key.publicJwk]);
  t.after(() => jwks.server.close());

  const resolver = createAuthRemoteJwks(jwks.server.url, { cooldownDuration: 0 });
  const hs256 = await new SignJWT({
    email: USER_EMAIL,
    role: "user",
    isVerified: false,
    id: USER_ID,
  })
    .setProtectedHeader({ alg: "HS256", kid: "key-alg", typ: "JWT" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(USER_ID)
    .setIssuedAt(NOW_SECONDS)
    .setExpirationTime(NOW_SECONDS + 900)
    .sign(new TextEncoder().encode("a-symmetric-secret-that-must-not-be-trusted-32"));

  await expectAuthError(
    verifyAuthToken(hs256, { jwks: resolver, issuer: ISSUER, audience: AUDIENCE }),
    "UNSUPPORTED_TOKEN_ALGORITHM",
  );
});

test("unknown signing key fails then succeeds after JWKS refresh (key rotation)", async (t) => {
  const keyA = await createTestKey("key-a");
  const keyB = await createTestKey("key-b");
  const { server, setKeys } = await startJwksServer([keyA.publicJwk]);
  t.after(() => server.close());

  const resolver = createAuthRemoteJwks(server.url, {
    cooldownDuration: 0,
    cacheMaxAge: 600_000,
  });
  const tokenFromNewKey = await signAccessToken(keyB);

  // The resolver fetches JWKS, finds no matching kid, and rejects.
  await expectAuthError(
    verifyAuthToken(tokenFromNewKey, { jwks: resolver, issuer: ISSUER, audience: AUDIENCE }),
    "SIGNING_KEY_NOT_FOUND",
  );
  assert.ok(server.requestCount() >= 1);

  // Once the rotated key is published, the next attempt refreshes and verifies.
  setKeys([keyA.publicJwk, keyB.publicJwk]);
  const identity = await verifyAuthToken(tokenFromNewKey, {
    jwks: resolver,
    issuer: ISSUER,
    audience: AUDIENCE,
  });
  assert.equal(identity.id, USER_ID);
  assert.ok(server.requestCount() >= 2);

  // Subsequent requests use the refreshed cached key set without another fetch.
  const requestsAfterRefresh = server.requestCount();
  await verifyAuthToken(tokenFromNewKey, { jwks: resolver, issuer: ISSUER, audience: AUDIENCE });
  assert.equal(server.requestCount(), requestsAfterRefresh);
});

test("JWKS fetch failures surface as a typed 503 error", async (t) => {
  const key = await createTestKey("key-outage");
  const failing = await startFailingJwksServer();
  t.after(() => failing.close());

  const resolver = createAuthRemoteJwks(failing.url, {
    cooldownDuration: 0,
    timeoutDuration: 1_000,
  });
  const token = await signAccessToken(key);

  const error = await expectAuthError(
    verifyAuthToken(token, { jwks: resolver, issuer: ISSUER, audience: AUDIENCE }),
    "JWKS_UNAVAILABLE",
    503,
  );
  assert.equal(error.message.includes(token), false);
  assert.equal(failing.requestCount(), 1);
});
