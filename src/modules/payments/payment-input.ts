import { PAYMENT_STATUSES, type PaymentStatus } from "../../types/enums";
import { AppError } from "../../utils/AppError";

export interface PaymentListQuery {
  readonly search?: string;
  readonly status?: PaymentStatus;
  readonly currency?: string;
  readonly from?: Date;
  readonly toExclusive?: Date;
  readonly sort: "created-desc" | "created-asc";
  readonly page: number;
  readonly limit: number;
  readonly skip: number;
}

type QueryInput = Readonly<Record<string, unknown>>;

function queryError(field: string, issue: string): AppError {
  return new AppError(400, "One or more payment query parameters are invalid.", true, {
    code: "INVALID_QUERY",
    details: [{ field, issue }],
  });
}

function queryString(query: QueryInput, field: string): string | undefined {
  const value = query[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw queryError(field, "Must be provided once as a string.");
  }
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

export function parsePaymentListQuery(query: QueryInput): PaymentListQuery {
  const allowed = new Set(["search", "status", "currency", "from", "to", "sort", "page", "limit"]);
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
      : PAYMENT_STATUSES.find((candidate) => candidate === rawStatus);
  if (rawStatus !== undefined && status === undefined) {
    throw queryError("status", "Must be a supported payment status.");
  }

  const rawCurrency = queryString(query, "currency");
  const currency = rawCurrency?.toLowerCase();
  if (currency !== undefined && !/^[a-z]{3}$/.test(currency)) {
    throw queryError("currency", "Must be a three-letter currency code.");
  }

  const rawFrom = queryString(query, "from");
  const rawTo = queryString(query, "to");
  const from = rawFrom === undefined ? undefined : parseDate(rawFrom, "from");
  const to =
    rawTo === undefined
      ? undefined
      : new Date(parseDate(rawTo, "to").getTime() + 24 * 60 * 60 * 1000);
  if (from !== undefined && to !== undefined && from >= to) {
    throw queryError("from", "Must be on or before to.");
  }

  const sort = queryString(query, "sort") ?? "created-desc";
  if (sort !== "created-desc" && sort !== "created-asc") {
    throw queryError("sort", "Must be created-desc or created-asc.");
  }

  return {
    ...(search === undefined ? {} : { search }),
    ...(status === undefined ? {} : { status }),
    ...(currency === undefined ? {} : { currency }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { toExclusive: to }),
    sort,
    page,
    limit,
    skip: (page - 1) * limit,
  };
}

export function parseCheckoutSessionId(value: unknown): string {
  if (typeof value !== "string" || !/^cs_test_[A-Za-z0-9_]{8,}$/.test(value)) {
    throw new AppError(400, "Checkout session identifier is invalid.", true, {
      code: "INVALID_SESSION_ID",
      details: [{ field: "session_id", issue: "Must be a Stripe test Checkout Session ID." }],
    });
  }
  return value;
}
