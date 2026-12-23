import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createApp } from "../../src/app";
import {
  DATABASE_CONNECTION_OPTIONS,
  getDatabaseState,
  isDatabaseConnected,
} from "../../src/config/database";
import { env } from "../../src/config/env";

async function withServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test("database connection options are bounded and defer the database name to the URI", () => {
  assert.equal("dbName" in DATABASE_CONNECTION_OPTIONS, false);
  assert.equal(DATABASE_CONNECTION_OPTIONS.autoIndex, false);
  assert.equal(DATABASE_CONNECTION_OPTIONS.autoCreate, false);
  assert.equal(DATABASE_CONNECTION_OPTIONS.bufferCommands, false);
  assert.equal(DATABASE_CONNECTION_OPTIONS.serverSelectionTimeoutMS, 5_000);
  assert.equal(DATABASE_CONNECTION_OPTIONS.connectTimeoutMS, 10_000);
  assert.equal(DATABASE_CONNECTION_OPTIONS.maxPoolSize, 10);
  assert.equal(DATABASE_CONNECTION_OPTIONS.minPoolSize, 0);

  const serialized = JSON.stringify(DATABASE_CONNECTION_OPTIONS).toLowerCase();
  assert.equal(serialized.includes("mongodb://"), false);
  assert.equal(serialized.includes("mongodb+srv://"), false);
  assert.equal("uri" in DATABASE_CONNECTION_OPTIONS, false);
});

test("GET /health is 200 even without a database connection; GET /health/ready is 503", async () => {
  assert.equal(getDatabaseState(), "disconnected");
  assert.equal(isDatabaseConnected(), false);

  await withServer(async (baseUrl) => {
    const healthResponse = await fetch(`${baseUrl}/health`);
    assert.equal(healthResponse.status, 200);
    const health = (await healthResponse.json()) as Record<string, unknown>;
    assert.equal(health.status, "ok");
    assert.equal(health.service, "krishihaat-server");

    const readyResponse = await fetch(`${baseUrl}/health/ready`);
    assert.equal(readyResponse.status, 503);
    const readyText = await readyResponse.text();
    const ready = JSON.parse(readyText) as Record<string, unknown>;
    assert.equal(ready.status, "not_ready");
    assert.equal(ready.service, "krishihaat-server");
    assert.equal(ready.database, "disconnected");

    // Never expose connection strings, hosts or internal driver errors.
    assert.equal(readyText.toLowerCase().includes("mongodb://"), false);
    assert.equal(readyText.toLowerCase().includes("mongodb+srv://"), false);
    if (env.MONGODB_URI) {
      assert.equal(readyText.includes(env.MONGODB_URI), false);
    }
    assert.equal("error" in ready, false);
    assert.equal("message" in ready, false);
  });
});

test("existing 404 handler still returns JSON for unknown routes", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/does-not-exist`);
    assert.equal(response.status, 404);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.success, false);
    assert.match(String(body.message), /Route not found/);
  });
});

