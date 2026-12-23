import { createHash } from "node:crypto";
import { Types } from "mongoose";
import {
  ORDER_PAYMENT_STATUSES,
  ORDER_STATUSES,
  type OrderPaymentStatus,
  type OrderStatus,
} from "../../types/enums";
import { BANGLADESH_DISTRICTS } from "../../types/districts";
import { AppError, type SafeErrorDetail } from "../../utils/AppError";

const ORDER_CREATE_FIELDS = [
  "batchId",
  "quantityKg",
  "buyerPhone",
  "deliveryAddress",
  "deliveryDistrict",
] as const;
const PHONE_PATTERN = /^01[3-9]\d{8}$/;

export interface OrderCreateInput {
  readonly batchId: Types.ObjectId;
  readonly quantityKg: number;
  readonly buyerPhone: string;
  readonly deliveryAddress: string;
  readonly deliveryDistrict: (typeof BANGLADESH_DISTRICTS)[number];
  readonly idempotencyKey: string;
  readonly idempotencyRequestHash: string;
}

export interface OrderListQuery {
  readonly search?: string;
  readonly status?: OrderStatus;
  readonly paymentStatus?: OrderPaymentStatus;
  readonly from?: Date;
  readonly toExclusive?: Date;
  readonly sort: "created-desc" | "created-asc" | "harvest-asc";
  readonly page: number;
  readonly limit: number;
  readonly skip: number;
}

function validationError(field: string, issue: string): AppError {
  return new AppError(400, "One or more order fields are invalid.", true, {
    code: "VALIDATION_ERROR",
    details: [{ field, issue }],
  });
}

function queryError(field: string, issue: string): AppError {
  return new AppError(400, "One or more order query parameters are invalid.", true, {
    code: "INVALID_QUERY",
    details: [{ field, issue }],
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIdempotencyKey(value: string | undefined): string {
  if (
    value === undefined ||
    !/^(?:[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}|[A-Za-z0-9._~-]{16,128})$/i.test(
      value,
    )
  ) {
    throw validationError("Idempotency-Key", "Must be a UUID or 16 to 128 URL-safe characters.");
  }
  return value;
}

export function parseOrderCreateInput(
  input: unknown,
  rawIdempotencyKey: string | undefined,
): OrderCreateInput {
  if (!isRecord(input)) throw validationError("body", "Must be a JSON object.");
  for (const key of Object.keys(input)) {
    if (!(ORDER_CREATE_FIELDS as readonly string[]).includes(key)) {
      throw validationError(key, "Field is not supported.");
    }
  }
  for (const field of ORDER_CREATE_FIELDS) {
    if (input[field] === undefined) throw validationError(field, "Field is required.");
  }

  const rawBatchId = input.batchId;
  if (typeof rawBatchId !== "string" || !/^[a-f\d]{24}$/i.test(rawBatchId)) {
    throw validationError("batchId", "Must be a MongoDB ObjectId.");
  }
  const batchId = new Types.ObjectId(rawBatchId);

  const quantityKg = input.quantityKg;
  if (typeof quantityKg !== "number" || !Number.isSafeInteger(quantityKg) || quantityKg <= 0) {
    throw validationError("quantityKg", "Must be a positive whole number.");
  }

  if (typeof input.buyerPhone !== "string") {
    throw validationError("buyerPhone", "Must be a Bangladesh mobile number.");
  }
  const buyerPhone = input.buyerPhone.trim();
  if (!PHONE_PATTERN.test(buyerPhone)) {
    throw validationError("buyerPhone", "Must contain 11 digits and start with 013 to 019.");
  }

  if (typeof input.deliveryAddress !== "string") {
    throw validationError("deliveryAddress", "Must be a non-empty address.");
  }
  const deliveryAddress = input.deliveryAddress.trim();
  if (deliveryAddress.length < 1 || deliveryAddress.length > 500) {
    throw validationError("deliveryAddress", "Must contain 1 to 500 characters.");
  }

  if (typeof input.deliveryDistrict !== "string") {
    throw validationError("deliveryDistrict", "Must be a supported Bangladesh district.");
  }
  const districtInput = input.deliveryDistrict.trim();
  const deliveryDistrict = BANGLADESH_DISTRICTS.find(
    (district) => district.toLowerCase() === districtInput.toLowerCase(),
  );
  if (deliveryDistrict === undefined) {
    throw validationError("deliveryDistrict", "Must be one of the 64 Bangladesh districts.");
  }

  const idempotencyKey = createHash("sha256")
    .update(parseIdempotencyKey(rawIdempotencyKey))
    .digest("hex");
  const normalizedBody = {
    batchId: batchId.toHexString(),
    quantityKg,
    buyerPhone,
    deliveryAddress,
    deliveryDistrict,
  };
  const idempotencyRequestHash = createHash("sha256")
    .update(JSON.stringify(normalizedBody))
    .digest("hex");

  return {
    ...normalizedBody,
    batchId,
    idempotencyKey,
    idempotencyRequestHash,
  };
}

type QueryInput = Readonly<Record<string, unknown>>;

function queryString(query: QueryInput, field: string): string | undefined {
  const value = query[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw queryError(field, "Must be provided once as a string.");
  return value;
}

function parseDate(value: string, field: "from" | "to"): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw queryError(field, "Must be an ISO date in YYYY-MM-DD format.");
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw queryError(field, "Must be a valid calendar date.");
  }
  return date;
}

function invalidDateRange(field: string, issue: string): AppError {
  const detail: SafeErrorDetail = { field, issue };
  return new AppError(400, "One or more order query parameters are invalid.", true, {
    code: "INVALID_QUERY",
    details: [detail],
  });
}

export function parseOrderListQuery(query: QueryInput): OrderListQuery {
  const allowed = new Set(["search", "status", "paymentStatus", "from", "to", "sort", "page", "limit"]);
  const unknown = Object.keys(query).find((key) => !allowed.has(key));
  if (unknown !== undefined) throw queryError(unknown, "Unknown query parameter.");

  const rawPage = queryString(query, "page");
  const rawLimit = queryString(query, "limit");
  const page = rawPage === undefined ? 1 : Number(rawPage);
  const limit = rawLimit === undefined ? 9 : Number(rawLimit);
  if (rawPage !== undefined && (!/^[1-9]\d*$/.test(rawPage) || !Number.isSafeInteger(page))) {
    throw queryError("page", "Must be a positive whole number.");
  }
  if (rawLimit !== undefined && (!/^[1-9]\d*$/.test(rawLimit) || !Number.isSafeInteger(limit))) {
    throw queryError("limit", "Must be a positive whole number.");
  }
  if (page < 1 || !Number.isSafeInteger((page - 1) * limit)) {
    throw queryError("page", "Results offset is too large.");
  }
  if (limit < 1 || limit > 100) throw queryError("limit", "Must be between 1 and 100.");

  const rawSearch = queryString(query, "search");
  const search = rawSearch?.trim();
  if (search !== undefined && (search.length < 1 || search.length > 100)) {
    throw queryError("search", "Must contain 1 to 100 characters.");
  }

  const rawStatus = queryString(query, "status");
  const status =
    rawStatus === undefined
      ? undefined
      : ORDER_STATUSES.find((candidate) => candidate === rawStatus);
  if (rawStatus !== undefined && status === undefined) {
    throw queryError("status", "Must be a supported order status.");
  }

  const rawPaymentStatus = queryString(query, "paymentStatus");
  const paymentStatus =
    rawPaymentStatus === undefined
      ? undefined
      : ORDER_PAYMENT_STATUSES.find((candidate) => candidate === rawPaymentStatus);
  if (rawPaymentStatus !== undefined && paymentStatus === undefined) {
    throw queryError("paymentStatus", "Must be a supported payment status.");
  }

  const rawFrom = queryString(query, "from");
  const rawTo = queryString(query, "to");
  const from = rawFrom === undefined ? undefined : parseDate(rawFrom, "from");
  const to =
    rawTo === undefined
      ? undefined
      : new Date(parseDate(rawTo, "to").getTime() + 24 * 60 * 60 * 1000);
  if (from !== undefined && to !== undefined && from >= to) {
    throw invalidDateRange("from", "Must be on or before to.");
  }

  const sort = queryString(query, "sort") ?? "created-desc";
  if (sort !== "created-desc" && sort !== "created-asc" && sort !== "harvest-asc") {
    throw queryError("sort", "Must be created-desc, created-asc, or harvest-asc.");
  }

  return {
    ...(search === undefined ? {} : { search }),
    ...(status === undefined ? {} : { status }),
    ...(paymentStatus === undefined ? {} : { paymentStatus }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { toExclusive: to }),
    sort,
    page,
    limit,
    skip: (page - 1) * limit,
  };
}
