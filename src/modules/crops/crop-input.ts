import { CROP_CATEGORIES, type CropCategory } from "../../types/enums";
import { AppError } from "../../utils/AppError";
import { isAllowedImageProtocol } from "../../utils/origin-policy";

export interface CropWriteInput {
  readonly name: string;
  readonly category: CropCategory;
  readonly image: string;
  readonly season: string;
  readonly description: string;
  readonly isActive: boolean;
}

export type CropPatchInput = Partial<CropWriteInput>;

const CROP_FIELDS = ["name", "category", "image", "season", "description", "isActive"] as const;

function validationError(field: string, issue: string): AppError {
  return new AppError(400, "One or more crop fields are invalid.", true, {
    code: "VALIDATION_ERROR",
    details: [{ field, issue }],
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) throw validationError("body", "Must be a JSON object.");
  for (const key of Object.keys(body)) {
    if (!(CROP_FIELDS as readonly string[]).includes(key)) {
      throw validationError(key, "Field is not supported.");
    }
  }
  return body;
}

function parseText(
  body: Record<string, unknown>,
  field: "name" | "season" | "description",
  required: boolean,
): string | undefined {
  const raw = body[field];
  if (raw === undefined && !required) return undefined;
  if (typeof raw !== "string") {
    throw validationError(field, "Must be a string.");
  }

  const value = raw.trim();
  const bounds =
    field === "name"
      ? { min: 2, max: 100 }
      : field === "season"
        ? { min: 1, max: 80 }
        : { min: 1, max: 2_000 };
  if (value.length < bounds.min || value.length > bounds.max) {
    throw validationError(field, `Must contain ${bounds.min} to ${bounds.max} characters.`);
  }
  return value;
}

function parseCategory(
  body: Record<string, unknown>,
  required: boolean,
): CropCategory | undefined {
  const raw = body.category;
  if (raw === undefined && !required) return undefined;
  if (typeof raw !== "string") {
    throw validationError("category", "Must be a supported crop category.");
  }

  const category = CROP_CATEGORIES.find((supported) => supported === raw);
  if (category === undefined) {
    throw validationError("category", "Must be a supported crop category.");
  }
  return category;
}

function parseImage(
  body: Record<string, unknown>,
  allowedOrigins: readonly string[],
  required: boolean,
): string | undefined {
  const raw = body.image;
  if (raw === undefined && !required) return undefined;
  if (typeof raw !== "string") {
    throw validationError("image", "Must be an absolute image URL.");
  }

  const image = raw.trim();
  if (image.length === 0 || image.length > 2_048) {
    throw validationError("image", "Must contain 1 to 2048 characters.");
  }

  let url: URL;
  try {
    url = new URL(image);
  } catch {
    throw validationError("image", "Must be an absolute image URL.");
  }
  if (
    !isAllowedImageProtocol(url) ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    throw validationError(
      "image",
      "Must be a credential-free HTTPS image URL (loopback HTTP allowed for development) without a fragment.",
    );
  }

  if (allowedOrigins.length === 0) {
    throw new AppError(
      503,
      "Crop image writes are unavailable until an approved image origin is configured.",
      true,
      { code: "IMAGE_POLICY_NOT_CONFIGURED" },
    );
  }
  if (!allowedOrigins.includes(url.origin)) {
    throw validationError("image", "URL origin is not approved for crop images.");
  }
  return image;
}

function parseIsActive(body: Record<string, unknown>, defaultValue?: boolean): boolean | undefined {
  const raw = body.isActive;
  if (raw === undefined) return defaultValue;
  if (typeof raw !== "boolean") {
    throw validationError("isActive", "Must be a boolean.");
  }
  return raw;
}

export function parseCropCreateInput(
  input: unknown,
  allowedOrigins: readonly string[],
): CropWriteInput {
  const body = requireRecord(input);
  const name = parseText(body, "name", true)!;
  const category = parseCategory(body, true)!;
  const image = parseImage(body, allowedOrigins, true)!;
  const season = parseText(body, "season", true)!;
  const description = parseText(body, "description", true)!;
  const isActive = parseIsActive(body, true)!;
  return { name, category, image, season, description, isActive };
}

export function parseCropPatchInput(
  input: unknown,
  allowedOrigins: readonly string[],
): CropPatchInput {
  const body = requireRecord(input);
  if (Object.keys(body).length === 0) {
    throw validationError("body", "At least one supported field is required.");
  }

  return {
    ...(body.name === undefined ? {} : { name: parseText(body, "name", false)! }),
    ...(body.category === undefined ? {} : { category: parseCategory(body, false)! }),
    ...(body.image === undefined ? {} : { image: parseImage(body, allowedOrigins, false)! }),
    ...(body.season === undefined ? {} : { season: parseText(body, "season", false)! }),
    ...(body.description === undefined
      ? {}
      : { description: parseText(body, "description", false)! }),
    ...(body.isActive === undefined ? {} : { isActive: parseIsActive(body)! }),
  };
}
