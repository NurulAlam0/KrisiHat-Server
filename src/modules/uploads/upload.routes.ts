import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Router, type Request, type RequestHandler } from "express";
import { env } from "../../config/env";
import { verifyToken as defaultVerifyToken } from "../../middlewares/verifyToken";
import { AppError } from "../../utils/AppError";

/**
 * Uploaded images are stored on disk and served back from the API origin at
 * `/uploads/<filename>`. Filenames are random per upload, so a long-lived
 * cache header is safe. The directory lives next to `src/`/`dist/` at the
 * package root regardless of whether the server runs from source or build.
 */
export const UPLOAD_DIR = path.resolve(__dirname, "../../../uploads");

/** Maximum stored image size (2 MiB), matching the client-side check. */
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

/** Upper bound for the incoming base64 data URL string. */
const MAX_DATA_URL_LENGTH = 4_000_000;

const DATA_URL_PATTERN = /^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/=\r\n]+)$/;

export interface ParsedUploadImage {
  readonly bytes: Buffer;
  readonly extension: "jpg" | "png" | "webp" | "gif";
  readonly mimeType: string;
}

function validationError(issue: string): AppError {
  return new AppError(400, "One or more request parameters are invalid.", true, {
    code: "VALIDATION_ERROR",
    details: [{ field: "image", issue }],
  });
}

function asciiAt(bytes: Buffer, offset: number, text: string): boolean {
  return bytes.length >= offset + text.length && bytes.toString("ascii", offset, offset + text.length) === text;
}

/** Detects the real image format from magic bytes; null when unrecognised. */
function sniffImage(
  bytes: Buffer,
): { readonly extension: ParsedUploadImage["extension"]; readonly mimeType: string } | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { extension: "jpg", mimeType: "image/jpeg" };
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return { extension: "png", mimeType: "image/png" };
  }
  if (asciiAt(bytes, 0, "GIF87a") || asciiAt(bytes, 0, "GIF89a")) {
    return { extension: "gif", mimeType: "image/gif" };
  }
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) {
    return { extension: "webp", mimeType: "image/webp" };
  }
  return null;
}

/**
 * Validates a base64 image data URL: declared MIME type, decoded size and
 * actual file signature must all agree. Throws AppError(400) otherwise.
 */
export function parseUploadImage(dataUrl: unknown): ParsedUploadImage {
  if (typeof dataUrl !== "string" || dataUrl.length === 0 || dataUrl.length > MAX_DATA_URL_LENGTH) {
    throw validationError("Must be a base64 image data URL.");
  }
  const match = DATA_URL_PATTERN.exec(dataUrl);
  if (match === null) {
    throw validationError("Must be a JPEG, PNG, WebP or GIF base64 image data URL.");
  }
  const declaredMime = `image/${match[1]}`;
  const bytes = Buffer.from(match[2]!.replace(/[\r\n]/g, ""), "base64");
  if (bytes.length === 0) {
    throw validationError("Image payload is empty.");
  }
  if (bytes.length > MAX_UPLOAD_BYTES) {
    throw validationError(`Image must be ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB or smaller.`);
  }
  const sniffed = sniffImage(bytes);
  if (sniffed === null || sniffed.mimeType !== declaredMime) {
    throw validationError("Image content does not match the declared image type.");
  }
  return { bytes, extension: sniffed.extension, mimeType: sniffed.mimeType };
}

/**
 * Public origin clients should use to reach this API. Derived from the
 * request so deployments behind a proxy return their external origin; the
 * image allowlist on batch/crop writes still gates every stored URL.
 */
function publicOrigin(req: Request): string {
  const host = req.get("host");
  if (host !== undefined && host !== "") return `${req.protocol}://${host}`;
  return `http://localhost:${env.PORT}`;
}

interface CloudinaryConfig {
  readonly cloudName: string;
  readonly apiKey: string;
  readonly apiSecret: string;
}

function getCloudinaryConfig(): CloudinaryConfig | null {
  const cloudName = (process.env.CLOUDINARY_CLOUD_NAME ?? "").trim();
  const apiKey = (process.env.CLOUDINARY_API_KEY ?? "").trim();
  const apiSecret = (process.env.CLOUDINARY_API_SECRET ?? "").trim();
  if (cloudName === "" || apiKey === "" || apiSecret === "") return null;
  return { cloudName, apiKey, apiSecret };
}

async function uploadToCloudinary(
  upload: ParsedUploadImage,
  config: CloudinaryConfig,
): Promise<string> {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = createHash("sha1")
    .update(`timestamp=${timestamp}${config.apiSecret}`)
    .digest("hex");

  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(upload.bytes)], { type: upload.mimeType }),
    `upload.${upload.extension}`,
  );
  form.append("timestamp", timestamp);
  form.append("api_key", config.apiKey);
  form.append("signature", signature);

  const response = await fetch(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/image/upload`,
    {
      method: "POST",
      body: form,
    },
  );

  const body = await response.json() as { secure_url?: unknown; error?: unknown };
  if (!response.ok) {
    throw new AppError(502, "Image upload failed.", true, {
      code: "IMAGE_UPLOAD_FAILED",
    });
  }
  if (typeof body.secure_url !== "string" || body.secure_url === "") {
    throw new AppError(502, "Image upload failed.", true, {
      code: "IMAGE_UPLOAD_FAILED",
    });
  }
  return body.secure_url;
}

export interface UploadRouterDependencies {
  readonly verifyToken?: RequestHandler;
  readonly uploadDir?: string;
}

/**
 * `POST /api/uploads` stores an authenticated user's image and returns its
 * public URL. JSON body: `{ dataUrl: "data:image/...;base64,..." }` — the
 * route is mounted with its own (larger) body-size limit in app.ts.
 */
export function createUploadRouter(dependencies: UploadRouterDependencies = {}): Router {
  const router = Router();
  const tokenMiddleware = dependencies.verifyToken ?? defaultVerifyToken;
  const uploadDir = dependencies.uploadDir ?? UPLOAD_DIR;

  router.post("/", tokenMiddleware, async (req, res, next) => {
    try {
      const body =
        typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const upload = parseUploadImage(body.dataUrl);

      const cloudinary = getCloudinaryConfig();
      let url: string;
      if (cloudinary !== null) {
        url = await uploadToCloudinary(upload, cloudinary);
      } else {
        const filename = `img-${Date.now()}-${randomBytes(8).toString("hex")}.${upload.extension}`;
        await mkdir(uploadDir, { recursive: true });
        await writeFile(path.join(uploadDir, filename), upload.bytes, { flag: "wx" });
        url = `${publicOrigin(req)}/uploads/${filename}`;
      }

      res.status(201).json({
        success: true,
        data: {
          url,
          mimeType: upload.mimeType,
          bytes: upload.bytes.length,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
