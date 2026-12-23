import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express, { type RequestHandler } from "express";
import type { AddressInfo } from "node:net";
import { Types } from "mongoose";
import { errorHandler } from "../../src/middlewares/errorHandler";
import { notFound } from "../../src/middlewares/notFound";
import { createAdminUserRouter } from "../../src/modules/users/admin-user.routes";
import { UserModel, type User } from "../../src/modules/users/user.model";
import { AppError } from "../../src/utils/AppError";
import type { UserRole } from "../../src/types/enums";

type MemoryUser = User & {
  _id: Types.ObjectId;
  phone?: string;
  district?: string;
  farmName?: string;
  internalCredential?: string;
};

class UserQuery<T> {
  private sorter: Record<string, 1 | -1> | undefined;
  private offset = 0;
  private count: number | undefined;

  constructor(private readonly run: () => T | Promise<T>) {}

  select(): this { return this; }
  lean(): this { return this; }

  sort(value: Record<string, 1 | -1>): this {
    this.sorter = value;
    return this;
  }

  skip(value: number): this {
    this.offset = value;
    return this;
  }

  limit(value: number): this {
    this.count = value;
    return this;
  }

  async exec(): Promise<T> {
    const result = await this.run();
    if (!Array.isArray(result)) return result;
    const items = [...result] as Array<Record<string, unknown>>;
    if (this.sorter !== undefined) {
      const [field, direction] = Object.entries(this.sorter)[0]!;
      items.sort((left, right) =>
        String(left[field] ?? "").localeCompare(String(right[field] ?? "")) * direction,
      );
    }
    return items.slice(this.offset, this.count === undefined ? undefined : this.offset + this.count) as T;
  }
}

function makeUser(role: UserRole, overrides: Partial<MemoryUser> = {}): MemoryUser {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    _id: new Types.ObjectId(),
    name: `${role} user`,
    email: `${role}@example.test`,
    emailVerified: true,
    role,
    isVerified: role === "operator",
    createdAt: now,
    updatedAt: now,
    internalCredential: "must-not-be-returned",
    ...overrides,
  };
}

function adminAuth(): RequestHandler {
  return (req, _res, next) => {
    const auth = req.header("authorization");
    const role = auth === "Bearer admin" ? "admin" : auth === "Bearer operator" ? "operator" : undefined;
    if (role === undefined) {
      next(new AppError(auth === undefined ? 401 : 401, "Authentication required."));
      return;
    }
    req.user = {
      _id: new Types.ObjectId(),
      email: `${role}@example.test`,
      name: `${role} user`,
      role,
      isVerified: true,
    };
    next();
  };
}

function makeUserModel(initial: MemoryUser[] = []) {
  const users = [...initial];
  const model = {
    find(filter: Record<string, unknown>) {
      return new UserQuery(() =>
        users.filter((user) =>
          Object.entries(filter).every(([key, value]) => {
            if (key === "$or") {
              return (value as Array<Record<string, RegExp>>).some((entry) =>
                Object.entries(entry).some(([field, expression]) =>
                  expression.test(String(user[field as keyof MemoryUser] ?? "")),
                ),
              );
            }
            if (typeof value === "object" && value !== null && "$in" in value) {
              return (value.$in as unknown[]).includes(user[key as keyof MemoryUser]);
            }
            return user[key as keyof MemoryUser] === value;
          }),
        ),
      );
    },
    countDocuments(filter: Record<string, unknown>) {
      return new UserQuery(async () => (await this.find(filter).exec()).length);
    },
    aggregate() {
      return new UserQuery(() => {
        const counts = new Map<string, { role: string; isVerified: boolean; count: number }>();
        for (const user of users) {
          const key = `${user.role}:${user.isVerified}`;
          const item = counts.get(key) ?? {
            role: user.role,
            isVerified: user.isVerified,
            count: 0,
          };
          item.count += 1;
          counts.set(key, item);
        }
        return [...counts.values()];
      });
    },
    findById(id: Types.ObjectId) {
      return new UserQuery(() => users.find((user) => user._id.equals(id)) ?? null);
    },
    findOneAndUpdate(filter: { _id: Types.ObjectId; role: string }, update: { $set: { isVerified: boolean } }) {
      return new UserQuery(() => {
        const user = users.find((item) => item._id.equals(filter._id) && item.role === filter.role);
        if (user === undefined) return null;
        user.isVerified = update.$set.isVerified;
        user.updatedAt = new Date("2026-01-02T00:00:00.000Z");
        return user;
      });
    },
  };
  return { users, model: model as unknown as typeof UserModel };
}

function createApp(userModel: typeof UserModel): express.Express {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/admin/users",
    createAdminUserRouter({ userModel, verifyToken: adminAuth() }),
  );
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

async function withServer(
  app: express.Express,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

async function request(
  baseUrl: string,
  method: "GET" | "PATCH",
  path: string,
  options: { token?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.authorization = options.token;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

test("admin user directory requires admin and returns only safe fields with whole-directory summary", async () => {
  const users = makeUserModel([
    makeUser("user", { name: "Buyer", email: "buyer@example.test", isVerified: false }),
    makeUser("operator", { name: "Pending Operator", email: "pending@example.test", isVerified: false }),
    makeUser("operator", { name: "Verified Operator", email: "verified@example.test", isVerified: true }),
    makeUser("admin", { name: "Administrator" }),
  ]);
  await withServer(createApp(users.model), async (baseUrl) => {
    const missing = await request(baseUrl, "GET", "/api/admin/users");
    assert.equal(missing.status, 401);
    const operator = await request(baseUrl, "GET", "/api/admin/users", { token: "Bearer operator" });
    assert.equal(operator.status, 403);

    const response = await request(
      baseUrl,
      "GET",
      "/api/admin/users?role=operator&verification=pending&limit=1",
      { token: "Bearer admin" },
    );
    assert.equal(response.status, 200);
    const body = await response.json() as {
      data: {
        summary: Record<string, number>;
        items: Array<Record<string, unknown>>;
        pagination: Record<string, number>;
      };
    };
    assert.deepEqual(body.data.summary, {
      buyers: 1,
      operators: 2,
      pendingOperators: 1,
      verifiedOperators: 1,
    });
    assert.equal(body.data.items.length, 1);
    assert.equal(body.data.items[0]?.email, "pending@example.test");
    assert.equal("internalCredential" in body.data.items[0]!, false);
    assert.equal(body.data.pagination.total, 1);
  });
});

test("admin verification changes only operator isVerified and rejects non-operator targets", async () => {
  const operator = makeUser("operator", { isVerified: false });
  const buyer = makeUser("user");
  const users = makeUserModel([operator, buyer]);
  await withServer(createApp(users.model), async (baseUrl) => {
    const verified = await request(
      baseUrl,
      "PATCH",
      `/api/admin/users/${operator._id.toString()}/verify`,
      { token: "Bearer admin", body: { isVerified: true } },
    );
    assert.equal(verified.status, 200);
    const verifiedBody = await verified.json() as {
      data: { user: Record<string, unknown> };
    };
    assert.equal(verifiedBody.data.user.isVerified, true);
    assert.equal(verifiedBody.data.user.role, "operator");
    assert.equal("internalCredential" in verifiedBody.data.user, false);

    const unverified = await request(
      baseUrl,
      "PATCH",
      `/api/admin/users/${operator._id.toString()}/verify`,
      { token: "Bearer admin", body: { isVerified: false } },
    );
    assert.equal(unverified.status, 200);
    assert.equal(users.users[0]?.isVerified, false);

    const wrongRole = await request(
      baseUrl,
      "PATCH",
      `/api/admin/users/${buyer._id.toString()}/verify`,
      { token: "Bearer admin", body: { isVerified: true } },
    );
    assert.equal(wrongRole.status, 400);
    assert.equal((await wrongRole.json() as { code: string }).code, "INVALID_TARGET_ROLE");

    const roleInjection = await request(
      baseUrl,
      "PATCH",
      `/api/admin/users/${operator._id.toString()}/verify`,
      { token: "Bearer admin", body: { isVerified: true, role: "admin" } },
    );
    assert.equal(roleInjection.status, 400);

    const invalidId = await request(baseUrl, "PATCH", "/api/admin/users/nope/verify", {
      token: "Bearer admin",
      body: { isVerified: true },
    });
    assert.equal(invalidId.status, 400);
    assert.equal((await invalidId.json() as { code: string }).code, "INVALID_ID");
  });
});
