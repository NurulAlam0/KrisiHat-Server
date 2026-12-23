import { CROP_CATEGORIES } from "../types/enums";
import { BANGLADESH_DISTRICTS } from "../types/districts";
import { AppError, type SafeErrorDetail } from "./AppError";

export interface PaginationQuery {
  readonly page: number;
  readonly limit: number;
  readonly skip: number;
}

export interface CropListQuery extends PaginationQuery {
  readonly category?: (typeof CROP_CATEGORIES)[number];
  readonly search?: string;
  readonly sort: "name-asc" | "name-desc";
  readonly includeInactive: boolean;
}

export interface BatchListQuery extends PaginationQuery {
  readonly search?: string;
  readonly category?: (typeof CROP_CATEGORIES)[number];
  readonly district?: (typeof BANGLADESH_DISTRICTS)[number];
  readonly sort: "harvest-asc" | "price-asc" | "price-desc";
}

type QueryInput = Readonly<Record<string, unknown>>;

function invalidQuery(
  field: string,
  issue: string,
  message = "One or more query parameters are invalid.",
): AppError {
  const details: SafeErrorDetail[] = [{ field, issue }];
  return new AppError(400, message, true, { code: "INVALID_QUERY", details });
}

function readQueryString(query: QueryInput, field: string): string | undefined {
  const value = query[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw invalidQuery(field, "Must be provided once as a string.");
  }
  return value;
}

function assertAllowedKeys(query: QueryInput, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(query).find((key) => !allowedSet.has(key));
  if (unknown !== undefined) {
    throw invalidQuery(unknown, "Unknown query parameter.");
  }
}

function parsePositiveInteger(
  raw: string | undefined,
  field: "page" | "limit",
  defaultValue: number,
  maxValue: number,
): number {
  if (raw === undefined) return defaultValue;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw invalidQuery(field, "Must be a positive whole number.");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > maxValue) {
    throw invalidQuery(field, `Must be between 1 and ${maxValue}.`);
  }
  return value;
}

function parsePagination(query: QueryInput): PaginationQuery {
  const page = parsePositiveInteger(readQueryString(query, "page"), "page", 1, Number.MAX_SAFE_INTEGER);
  const limit = parsePositiveInteger(readQueryString(query, "limit"), "limit", 9, 100);
  const skip = (page - 1) * limit;
  if (!Number.isSafeInteger(skip)) {
    throw invalidQuery("page", "Results offset is too large.");
  }
  return { page, limit, skip };
}

function parseSearch(query: QueryInput): string | undefined {
  const raw = readQueryString(query, "search");
  if (raw === undefined) return undefined;
  const search = raw.trim();
  if (search.length === 0 || search.length > 100) {
    throw invalidQuery("search", "Must contain 1 to 100 characters.");
  }
  return search;
}

function parseCategory(query: QueryInput): (typeof CROP_CATEGORIES)[number] | undefined {
  const category = readQueryString(query, "category");
  if (category === undefined) return undefined;
  const matchedCategory = CROP_CATEGORIES.find((supported) => supported === category);
  if (matchedCategory === undefined) {
    throw invalidQuery("category", "Must be one of the supported crop categories.");
  }
  return matchedCategory;
}

export function parseCropListQuery(query: QueryInput): CropListQuery {
  assertAllowedKeys(query, ["category", "search", "page", "limit", "sort", "includeInactive"]);
  const pagination = parsePagination(query);
  const search = parseSearch(query);
  const category = parseCategory(query);
  const rawSort = readQueryString(query, "sort") ?? "name-asc";
  if (rawSort !== "name-asc" && rawSort !== "name-desc") {
    throw invalidQuery("sort", "Must be name-asc or name-desc.");
  }

  const rawIncludeInactive = readQueryString(query, "includeInactive");
  if (rawIncludeInactive !== undefined && rawIncludeInactive !== "true" && rawIncludeInactive !== "false") {
    throw invalidQuery("includeInactive", "Must be true or false.");
  }

  return {
    ...pagination,
    ...(category === undefined ? {} : { category }),
    ...(search === undefined ? {} : { search }),
    sort: rawSort,
    includeInactive: rawIncludeInactive === "true",
  };
}

export function parseBatchListQuery(query: QueryInput): BatchListQuery {
  assertAllowedKeys(query, ["search", "category", "district", "sort", "page", "limit"]);
  const pagination = parsePagination(query);
  const search = parseSearch(query);
  const category = parseCategory(query);
  const district = readQueryString(query, "district");
  const matchedDistrict =
    district === undefined
      ? undefined
      : BANGLADESH_DISTRICTS.find((supported) => supported === district);
  if (district !== undefined && matchedDistrict === undefined) {
    throw invalidQuery("district", "Must be one of the 64 Bangladesh districts.");
  }

  const rawSort = readQueryString(query, "sort") ?? "harvest-asc";
  if (
    rawSort !== "harvest-asc" &&
    rawSort !== "price-asc" &&
    rawSort !== "price-desc"
  ) {
    throw invalidQuery("sort", "Must be harvest-asc, price-asc, or price-desc.");
  }

  return {
    ...pagination,
    ...(search === undefined ? {} : { search }),
    ...(category === undefined ? {} : { category }),
    ...(matchedDistrict === undefined ? {} : { district: matchedDistrict }),
    sort: rawSort,
  };
}

/** Escape all regex metacharacters so search strings are always literal text. */
export function escapeSearchTerm(search: string): string {
  return search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
