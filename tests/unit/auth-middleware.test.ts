import test from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import type { Request, Response, NextFunction } from "express";
import { AppError } from "../../src/utils/AppError";
import {
  normalizeEmail,
  emailsMatch,
  assertResourceOwner,
} from "../../src/utils/authorization";
import { createVerifyToken } from "../../src/middlewares/verifyToken";
import { type AuthenticatedIdentity } from "../../src/utils/verify-auth-token";
import { verifyUser, verifyOperator, verifyAdmin } from "../../src/middlewares/role";
import { requireVerifiedOperator } from "../../src/middlewares/requireVerifiedOperator";
import type { UserRole } from "../../src/types/enums";

type MockUser = {
  _id: Types.ObjectId;
  email: string;
  name: string;
  role: string;
  isVerified: boolean;
};

type MockUserModel = {
  findOne: (
    filter: { email: string },
  ) => { lean: () => Promise<MockUser | null> };
};

type MockNext = NextFunction & {
  called: boolean;
  passedError: unknown | null;
};

function mockUser(overrides: Partial<MockUser> = {}): MockUser {
  return {
    _id: new Types.ObjectId(),
    email: "user@example.com",
    name: "Test User",
    role: "user",
    isVerified: false,
    ...overrides,
  };
}

function mockReq(user?: {
  _id: Types.ObjectId;
  email: string;
  name: string;
  role: UserRole;
  isVerified: boolean;
}): Request {
  return {
    headers: {} as Record<string, string>,
    user,
  } as unknown as Request;
}

function mockRes(): Response {
  let statusCode = 200;
  let body: unknown = null;
  return {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
  } as unknown as Response;
}

function mockNext(): MockNext {
  const state: { called: boolean; passedError: unknown | null } = {
    called: false,
    passedError: null,
  };
  const fn = (error?: unknown) => {
    state.called = true;
    state.passedError = error ?? null;
  };
  Object.defineProperties(fn, {
    called: { get: () => state.called, enumerable: true },
    passedError: { get: () => state.passedError, enumerable: true },
  });
  return fn as MockNext;
}

function mockIdentity(
  overrides: Partial<AuthenticatedIdentity> = {},
): AuthenticatedIdentity {
  return {
    id: new Types.ObjectId().toString(),
    subject: new Types.ObjectId().toString(),
    email: "user@example.com",
    role: "user",
    isVerified: false,
    issuer: "http://localhost:3000",
    audience: "http://localhost:3000",
    issuedAt: 1000,
    expiresAt: 2000,
    ...overrides,
  };
}

// ── verifyToken tests ──

test("verifyToken: missing Authorization header returns 401", async () => {
  const next = mockNext();
  const mw = createVerifyToken({
    verifyAuthTokenFn: async () => {
      throw new Error("should not be called");
    },
  });
  await mw(mockReq(), mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 401);
});

test("verifyToken: malformed Authorization header returns 401", async () => {
  const next = mockNext();
  const mw = createVerifyToken({
    verifyAuthTokenFn: async () => {
      throw new Error("should not be called");
    },
  });
  const req = mockReq();
  req.headers.authorization = "Basic dXNlcjpwYXNz";
  await mw(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 401);
});

test("verifyToken: invalid JWT returns 401", async () => {
  const next = mockNext();
  const mw = createVerifyToken({
    verifyAuthTokenFn: async () => {
      throw new AppError(401, "Access token is invalid.");
    },
  });
  const req = mockReq();
  req.headers.authorization = "Bearer invalid.token.here";
  await mw(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 401);
});

test("verifyToken: expired JWT returns 401", async () => {
  const next = mockNext();
  const mw = createVerifyToken({
    verifyAuthTokenFn: async () => {
      throw new AppError(401, "Access token has expired.");
    },
  });
  const req = mockReq();
  req.headers.authorization = "Bearer expired.token.here";
  await mw(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 401);
});

test("verifyToken: valid JWT attaches typed user to req.user", async () => {
  const next = mockNext();
  const user = mockUser({ role: "operator", isVerified: true });
  const identity = mockIdentity({
    id: user._id.toString(),
    subject: user._id.toString(),
    email: user.email,
    role: "operator" as UserRole,
    isVerified: true,
  });

  const userModel: MockUserModel = {
    findOne: () => ({ lean: async () => user }),
  };
  const mw = createVerifyToken({
    verifyAuthTokenFn: async () => identity,
    userModel: userModel as never,
  });
  const req = mockReq();
  req.headers.authorization = "Bearer valid.token.here";
  const res = mockRes();
  await mw(req, res, next);

  assert.equal(next.called, true);
  assert.ok(next.passedError === null);
  assert.equal(req.user?._id.toString(), user._id.toString());
  assert.equal(req.user?.email, user.email);
  assert.equal(req.user?.name, user.name);
  assert.equal(req.user?.role, "operator");
  assert.equal(req.user?.isVerified, true);
});

test("verifyToken: deleted/nonexistent user returns 401", async () => {
  const next = mockNext();
  const userModel: MockUserModel = {
    findOne: () => ({ lean: async () => null }),
  };
  const mw = createVerifyToken({
    verifyAuthTokenFn: async () => mockIdentity({ email: "ghost@example.com" }),
    userModel: userModel as never,
  });
  const req = mockReq();
  req.headers.authorization = "Bearer valid.token.here";
  await mw(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 401);
});

test("verifyToken: token email mismatch returns 401", async () => {
  const next = mockNext();
  const user = mockUser({ email: "db@example.com" });
  const userModel: MockUserModel = {
    findOne: () => ({ lean: async () => user }),
  };
  const mw = createVerifyToken({
    verifyAuthTokenFn: async () =>
      mockIdentity({ id: user._id.toString(), email: "token@example.com" }),
    userModel: userModel as never,
  });
  const req = mockReq();
  req.headers.authorization = "Bearer valid.token.here";
  await mw(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 401);
});

test("verifyToken: unexpected database errors return a generic non-operational 500", async () => {
  const next = mockNext();
  const userModel: MockUserModel = {
    findOne: () => ({
      lean: async () => {
        throw new Error("mongodb://private-user:private-password@db.example.com");
      },
    }),
  };
  const mw = createVerifyToken({
    verifyAuthTokenFn: async () => mockIdentity(),
    userModel: userModel as never,
  });
  const req = mockReq();
  req.headers.authorization = "Bearer valid.token.here";

  await mw(req, mockRes(), next);

  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 500);
  assert.equal(next.passedError.message, "Authentication failed.");
  assert.equal(next.passedError.isOperational, false);
  assert.equal(next.passedError.message.includes("private-password"), false);
});

test("verifyToken: uses database role even when token claims differ", async () => {
  const next = mockNext();
  const user = mockUser({ role: "user", isVerified: false });
  const identity = mockIdentity({
    id: user._id.toString(),
    subject: user._id.toString(),
    email: user.email,
    role: "admin" as UserRole,
    isVerified: true,
  });

  const userModel: MockUserModel = {
    findOne: () => ({ lean: async () => user }),
  };
  const mw = createVerifyToken({
    verifyAuthTokenFn: async () => identity,
    userModel: userModel as never,
  });
  const req = mockReq();
  req.headers.authorization = "Bearer valid.token.here";
  await mw(req, mockRes(), next);

  assert.equal(next.called, true);
  assert.equal(req.user?.role, "user");
  assert.equal(req.user?.isVerified, false);
});

test("verifyToken: stale token privileges cannot pass the current database role guard", async () => {
  const user = mockUser({ role: "user", isVerified: false });
  const identity = mockIdentity({
    id: user._id.toString(),
    subject: user._id.toString(),
    email: user.email,
    role: "admin",
    isVerified: true,
  });
  const userModel: MockUserModel = {
    findOne: () => ({ lean: async () => user }),
  };
  const mw = createVerifyToken({
    verifyAuthTokenFn: async () => identity,
    userModel: userModel as never,
  });
  const req = mockReq();
  req.headers.authorization = "Bearer valid.token.here";
  const authNext = mockNext();

  await mw(req, mockRes(), authNext);
  assert.equal(authNext.passedError, null);

  const roleNext = mockNext();
  await verifyAdmin(req, mockRes(), roleNext);
  assert.ok(roleNext.passedError instanceof AppError);
  assert.equal(roleNext.passedError.statusCode, 403);
});

// ── Role middleware tests ──

test("verifyUser: allows user role", async () => {
  const next = mockNext();
  const req = mockReq({
    _id: new Types.ObjectId(),
    email: "a@b.com",
    name: "A",
    role: "user",
    isVerified: false,
  });
  await verifyUser(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError === null);
});

test("verifyUser: rejects operator role with 403", async () => {
  const next = mockNext();
  const req = mockReq({
    _id: new Types.ObjectId(),
    email: "a@b.com",
    name: "A",
    role: "operator",
    isVerified: false,
  });
  await verifyUser(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 403);
});

test("verifyUser: rejects admin role with 403", async () => {
  const next = mockNext();
  const req = mockReq({
    _id: new Types.ObjectId(),
    email: "a@b.com",
    name: "A",
    role: "admin",
    isVerified: false,
  });
  await verifyUser(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 403);
});

test("verifyUser: rejects missing authentication with 401", async () => {
  const next = mockNext();
  await verifyUser(mockReq(), mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 401);
});

test("verifyOperator: allows operator role", async () => {
  const next = mockNext();
  const req = mockReq({
    _id: new Types.ObjectId(),
    email: "a@b.com",
    name: "A",
    role: "operator",
    isVerified: false,
  });
  await verifyOperator(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError === null);
});

test("verifyOperator: rejects user role with 403", async () => {
  const next = mockNext();
  const req = mockReq({
    _id: new Types.ObjectId(),
    email: "a@b.com",
    name: "A",
    role: "user",
    isVerified: false,
  });
  await verifyOperator(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 403);
});

test("verifyAdmin: allows admin role", async () => {
  const next = mockNext();
  const req = mockReq({
    _id: new Types.ObjectId(),
    email: "a@b.com",
    name: "A",
    role: "admin",
    isVerified: false,
  });
  await verifyAdmin(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError === null);
});

test("verifyAdmin: rejects user role with 403", async () => {
  const next = mockNext();
  const req = mockReq({
    _id: new Types.ObjectId(),
    email: "a@b.com",
    name: "A",
    role: "user",
    isVerified: false,
  });
  await verifyAdmin(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 403);
});

// ── requireVerifiedOperator tests ──

test("requireVerifiedOperator: rejects missing authentication with 401", async () => {
  const next = mockNext();
  await requireVerifiedOperator(mockReq(), mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 401);
});

test("requireVerifiedOperator: rejects non-operator role with 403", async () => {
  const next = mockNext();
  const req = mockReq({
    _id: new Types.ObjectId(),
    email: "a@b.com",
    name: "A",
    role: "user",
    isVerified: false,
  });
  await requireVerifiedOperator(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 403);
});

test("requireVerifiedOperator: rejects unverified operator with 403 and OPERATOR_NOT_VERIFIED", async () => {
  const next = mockNext();
  const req = mockReq({
    _id: new Types.ObjectId(),
    email: "a@b.com",
    name: "A",
    role: "operator",
    isVerified: false,
  });
  await requireVerifiedOperator(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError instanceof AppError);
  assert.equal(next.passedError.statusCode, 403);
  assert.match(String(next.passedError.message), /OPERATOR_NOT_VERIFIED/);
});

test("requireVerifiedOperator: accepts verified operator", async () => {
  const next = mockNext();
  const req = mockReq({
    _id: new Types.ObjectId(),
    email: "a@b.com",
    name: "A",
    role: "operator",
    isVerified: true,
  });
  await requireVerifiedOperator(req, mockRes(), next);
  assert.equal(next.called, true);
  assert.ok(next.passedError === null);
});

// ── Authorization helper tests ──

test("normalizeEmail: trims and lowercases", () => {
  assert.equal(normalizeEmail("  User@Example.COM  "), "user@example.com");
  assert.equal(normalizeEmail("ADMIN@X.Y"), "admin@x.y");
});

test("emailsMatch: case-insensitive comparison", () => {
  assert.equal(emailsMatch("User@Example.com", "user@example.com"), true);
  assert.equal(emailsMatch("a@b.com", "c@d.com"), false);
});

test("assertResourceOwner: matching emails do not throw", () => {
  assert.doesNotThrow(() => assertResourceOwner("user@example.com", "USER@EXAMPLE.COM"));
});

test("assertResourceOwner: non-matching emails throw 403", () => {
  assert.throws(
    () => assertResourceOwner("buyer@example.com", "operator@example.com"),
    (error: unknown) => error instanceof AppError && error.statusCode === 403,
  );
});
