import { Types } from "mongoose";
import type { BatchStatus } from "../../types/enums";
import { BANGLADESH_DISTRICTS } from "../../types/districts";
import { AppError } from "../../utils/AppError";
import { isAllowedImageProtocol } from "../../utils/origin-policy";

export interface BatchWriteInput {
  readonly cropId?: Types.ObjectId;
  readonly title?: string;
  readonly description?: string;
  readonly image?: string;
  readonly district?: (typeof BANGLADESH_DISTRICTS)[number];
  readonly harvestDate?: Date;
  readonly totalKg?: number;
  readonly pricePerKg?: number;
  readonly minOrderKg?: number;
  readonly deliveryCharge?: number;
}

const BATCH_FIELDS = [
  "cropId",
  "title",
  "description",
  "image",
  "district",
  "harvestDate",
  "totalKg",
  "pricePerKg",
  "minOrderKg",
  "deliveryCharge",
] as const;

function validationError(field: string, issue: string): AppError {
  return new AppError(400, "One or more batch fields are invalid.", true, {
    code: "VALIDATION_ERROR",
    details: [{ field, issue }],
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(input: unknown, requiredFields: readonly string[]): Record<string, unknown> {
  if (!isRecord(input)) throw validationError("body", "Must be a JSON object.");
  for (const key of Object.keys(input)) {
    if (!(BATCH_FIELDS as readonly string[]).includes(key)) {
      throw validationError(key, "Field is not supported.");
    }
  }
  for (const field of requiredFields) {
    if (input[field] === undefined) throw validationError(field, "Field is required.");
  }
  if (requiredFields.length === 0 && Object.keys(input).length === 0) {
    throw validationError("body", "At least one supported field is required.");
  }
  return input;
}

function parseCropId(value: unknown): Types.ObjectId {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) {
    throw validationError("cropId", "Must be a MongoDB ObjectId.");
  }
  return new Types.ObjectId(value);
}

function parseText(
  value: unknown,
  field: "title" | "description",
): string {
  if (typeof value !== "string") throw validationError(field, "Must be a string.");
  const text = value.trim();
  const max = field === "title" ? 120 : 2_000;
  const min = field === "title" ? 3 : 1;
  if (text.length < min || text.length > max) {
    throw validationError(field, `Must contain ${min} to ${max} characters.`);
  }
  return text;
}

function parseImage(value: unknown, allowedOrigins: readonly string[]): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > 2_048) {
    throw validationError("image", "Must be an absolute image URL.");
  }
  const image = value.trim();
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
      "Batch image writes are unavailable until an approved image origin is configured.",
      true,
      { code: "IMAGE_POLICY_NOT_CONFIGURED" },
    );
  }
  if (!allowedOrigins.includes(url.origin)) {
    throw validationError("image", "URL origin is not approved for batch images.");
  }
  return image;
}

function parseDistrict(value: unknown): (typeof BANGLADESH_DISTRICTS)[number] {
  if (typeof value !== "string") throw validationError("district", "Must be a supported district.");
  const district = BANGLADESH_DISTRICTS.find((candidate) => candidate === value);
  if (district === undefined) throw validationError("district", "Must be a supported district.");
  return district;
}

function parseHarvestDate(value: unknown): Date {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
  ) {
    throw validationError("harvestDate", "Must be an ISO 8601 UTC timestamp.");
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) {
    throw validationError("harvestDate", "Must be a future date.");
  }
  return date;
}

function parseNumber(
  value: unknown,
  field: "totalKg" | "pricePerKg" | "minOrderKg" | "deliveryCharge",
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw validationError(field, "Must be a finite number.");
  }
  if ((field === "totalKg" || field === "minOrderKg") && (!Number.isSafeInteger(value) || value <= 0)) {
    throw validationError(field, "Must be a positive whole number.");
  }
  if (field === "pricePerKg" && value <= 0) {
    throw validationError(field, "Must be greater than zero.");
  }
  if (field === "deliveryCharge" && value < 0) {
    throw validationError(field, "Must be zero or greater.");
  }
  return value;
}

function parseFields(
  body: Record<string, unknown>,
  allowedOrigins: readonly string[],
): BatchWriteInput {
  const result: BatchWriteInput = {
    ...(body.cropId === undefined ? {} : { cropId: parseCropId(body.cropId) }),
    ...(body.title === undefined ? {} : { title: parseText(body.title, "title") }),
    ...(body.description === undefined
      ? {}
      : { description: parseText(body.description, "description") }),
    ...(body.image === undefined ? {} : { image: parseImage(body.image, allowedOrigins) }),
    ...(body.district === undefined ? {} : { district: parseDistrict(body.district) }),
    ...(body.harvestDate === undefined ? {} : { harvestDate: parseHarvestDate(body.harvestDate) }),
    ...(body.totalKg === undefined ? {} : { totalKg: parseNumber(body.totalKg, "totalKg") }),
    ...(body.pricePerKg === undefined
      ? {}
      : { pricePerKg: parseNumber(body.pricePerKg, "pricePerKg") }),
    ...(body.minOrderKg === undefined
      ? {}
      : { minOrderKg: parseNumber(body.minOrderKg, "minOrderKg") }),
    ...(body.deliveryCharge === undefined
      ? {}
      : { deliveryCharge: parseNumber(body.deliveryCharge, "deliveryCharge") }),
  };
  if (
    result.totalKg !== undefined &&
    result.minOrderKg !== undefined &&
    result.minOrderKg > result.totalKg
  ) {
    throw validationError("minOrderKg", "Cannot exceed totalKg.");
  }
  return result;
}

export function parseBatchCreateInput(
  input: unknown,
  allowedOrigins: readonly string[],
): Required<BatchWriteInput> {
  const body = record(input, BATCH_FIELDS);
  const parsed = parseFields(body, allowedOrigins);
  const {
    cropId,
    title,
    description,
    image,
    district,
    harvestDate,
    totalKg,
    pricePerKg,
    minOrderKg,
    deliveryCharge,
  } = parsed;
  if (
    cropId === undefined ||
    title === undefined ||
    description === undefined ||
    image === undefined ||
    district === undefined ||
    harvestDate === undefined ||
    totalKg === undefined ||
    pricePerKg === undefined ||
    minOrderKg === undefined ||
    deliveryCharge === undefined
  ) {
    throw validationError("body", "All documented batch fields are required.");
  }
  if (minOrderKg > totalKg) {
    throw validationError("minOrderKg", "Cannot exceed totalKg.");
  }
  return {
    cropId,
    title,
    description,
    image,
    district,
    harvestDate,
    totalKg,
    pricePerKg,
    minOrderKg,
    deliveryCharge,
  };
}

export function parseBatchPatchInput(
  input: unknown,
  allowedOrigins: readonly string[],
): BatchWriteInput {
  return parseFields(record(input, []), allowedOrigins);
}

export function parseBatchStatus(input: unknown): Extract<BatchStatus, "dispatched" | "delivered" | "cancelled"> {
  if (!isRecord(input) || Object.keys(input).length !== 1 || !("status" in input)) {
    throw validationError("status", "Provide only the next status.");
  }
  if (input.status !== "dispatched" && input.status !== "delivered" && input.status !== "cancelled") {
    throw validationError("status", "Must be dispatched, delivered, or cancelled.");
  }
  return input.status;
}
