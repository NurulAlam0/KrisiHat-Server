import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorHandler } from "../../src/middlewares/errorHandler";
import { AppError } from "../../src/utils/AppError";
import {
  createUploadRouter,
  parseUploadImage,
  MAX_UPLOAD_BYTES,
} from "../../src/modules/uploads/upload.routes";
import { isAllowedImageProtocol, isLoopbackHostname } from "../../src/utils/origin-policy";

// 1x1 transparent PNG (valid PNG signature + IHDR/IEND structure).
const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// Base64 "/9j/" decodes to the JPEG magic bytes FF D8 FF.
const JPEG_MAGIC_DATA_URL = "data:image/jpeg;base64,/9j/";

function expectValidation(fn: () => unknown): AppError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof AppError, `expected AppError, got ${String(error)}`);
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, "VALIDATION_ERROR");
    return error;
  }
  throw new assert.AssertionError({ message: "expected a validation error to be thrown" });
}

test("loopback HTTP image origins are allowed while other hosts require HTTPS", () => {
  assert.equal(isLoopbackHostname("localhost"), true);
  assert.equal(isLoopbackHostname("LOCALHOST"), true);
  assert.equal(isLoopbackHostname("127.0.0.1"), true);
  assert.equal(isLoopbackHostname("[::1]"), true);
  assert.equal(isLoopbackHostname("images.example.test"), false);

  assert.equal(isAllowedImageProtocol(new URL("http://localhost:5000")), true);
  assert.equal(isAllowedImageProtocol(new URL("http://127.0.0.1:5000")), true);
  assert.equal(isAllowedImageProtocol(new URL("https://images.example.test")), true);
  assert.equal(isAllowedImageProtocol(new URL("http://images.example.test")), false);
  assert.equal(isAllowedImageProtocol(new URL("http://evil.example:5000")), false);
});

test("parseUploadImage accepts a genuine PNG payload", () => {
  const parsed = parseUploadImage(PNG_DATA_URL);
  assert.equal(parsed.extension, "png");
  assert.equal(parsed.mimeType, "image/png");
  assert.ok(parsed.bytes.length > 0);
  assert.ok(parsed.bytes.length <= MAX_UPLOAD_BYTES);
});

test("parseUploadImage rejects payloads whose content contradicts the declared type", () => {
  const error = expectValidation(() => parseUploadImage(JPEG_MAGIC_DATA_URL.replace("jpeg", "png")));
  assert.match(error.details?.[0]?.issue ?? "", /does not match/);
});

test("parseUploadImage rejects oversized images before they touch disk", () => {
  const huge = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(MAX_UPLOAD_BYTES),
  ]);
  const error = expectValidation(() => parseUploadImage(`data:image/png;base64,${huge.toString("base64")}`));
  assert.match(error.details?.[0]?.issue ?? "", /smaller/);
});

test("parseUploadImage rejects malformed, empty and unsupported inputs", () => {
  expectValidation(() => parseUploadImage(undefined));
  expectValidation(() => parseUploadImage(42));
  expectValidation(() => parseUploadImage(""));
  expectValidation(() => parseUploadImage("data:image/png;base64,"));
  expectValidation(() => parseUploadImage("data:image/bmp;base64,Qk0="));
  expectValidation(() => parseUploadImage("https://images.example.test/batch.webp"));
  expectValidation(() => parseUploadImage(`data:image/png;base64,${"A".repeat(4_000_001)}`));
});

async function withUploadServer(
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const uploadDir = await mkdtemp(path.join(tmpdir(), "krishihaat-uploads-"));
  const app = express();
  // Mirrors app.ts: per-route JSON budget, upload router, static files.
  app.use("/api/uploads", express.json({ limit: "4mb" }));
  app.use(
    "/uploads",
    express.static(uploadDir, { index: false, dotfiles: "deny", maxAge: "7d" }),
  );
  app.use(
    "/api/uploads",
    createUploadRouter({
      verifyToken: (req, _res, next) => {
        if (req.get("authorization") === "Bearer test-token") {
          next();
          return;
        }
        next(new AppError(401, "Authentication required."));
      },
      uploadDir,
    }),
  );
  app.use(errorHandler);

  const server = app.listen(0);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://localhost:${port}`);
  } finally {
    server.close();
    await once(server, "close");
    await rm(uploadDir, { recursive: true, force: true });
  }
}

test("upload endpoint stores an authenticated image and serves it back statically", async () => {
  await withUploadServer(async (baseUrl) => {
    const anonymous = await fetch(`${baseUrl}/api/uploads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataUrl: PNG_DATA_URL }),
    });
    assert.equal(anonymous.status, 401);

    const created = await fetch(`${baseUrl}/api/uploads`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
      body: JSON.stringify({ dataUrl: PNG_DATA_URL }),
    });
    assert.equal(created.status, 201);
    const body = (await created.json()) as {
      success: boolean;
      data: { url: string; mimeType: string; bytes: number };
    };
    assert.equal(body.success, true);
    assert.equal(body.data.mimeType, "image/png");
    assert.ok(body.data.url.startsWith(`${baseUrl}/uploads/img-`));
    assert.ok(body.data.url.endsWith(".png"));

    const served = await fetch(body.data.url);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("content-type"), "image/png");
    const bytes = Buffer.from(await served.arrayBuffer());
    assert.deepEqual(bytes, parseUploadImage(PNG_DATA_URL).bytes);
  });
});

test("upload endpoint rejects invalid image payloads with the documented error envelope", async () => {
  await withUploadServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/uploads`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
      body: JSON.stringify({ dataUrl: "data:image/png;base64,not-an-image" }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { code: string; details?: Array<{ field: string }> };
    assert.equal(body.code, "VALIDATION_ERROR");
    assert.equal(body.details?.[0]?.field, "image");
  });
});
