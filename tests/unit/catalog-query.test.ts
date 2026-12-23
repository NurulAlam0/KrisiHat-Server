import test from "node:test";
import assert from "node:assert/strict";
import { AppError } from "../../src/utils/AppError";
import {
  escapeSearchTerm,
  parseBatchListQuery,
  parseCropListQuery,
} from "../../src/utils/catalog-query";

function assertInvalidQuery(run: () => unknown): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, "INVALID_QUERY");
    assert.ok((error.details?.length ?? 0) > 0);
    return true;
  });
}

test("catalog query defaults and homepage batch limit are preserved", () => {
  assert.deepEqual(parseBatchListQuery({ limit: "6" }), {
    page: 1,
    limit: 6,
    skip: 0,
    sort: "harvest-asc",
  });
  assert.deepEqual(parseCropListQuery({}), {
    page: 1,
    limit: 9,
    skip: 0,
    sort: "name-asc",
    includeInactive: false,
  });
});

test("catalog query accepts documented filters and upper pagination limit", () => {
  assert.deepEqual(parseBatchListQuery({
    search: " mango ",
    category: "Fruit",
    district: "Rajshahi",
    sort: "price-desc",
    page: "3",
    limit: "100",
  }), {
    page: 3,
    limit: 100,
    skip: 200,
    search: "mango",
    category: "Fruit",
    district: "Rajshahi",
    sort: "price-desc",
  });
  assert.equal(parseCropListQuery({ includeInactive: "true" }).includeInactive, true);
});

test("catalog query rejects unknown, repeated, malformed and oversized parameters", () => {
  assertInvalidQuery(() => parseBatchListQuery({ ignored: "1" }));
  assertInvalidQuery(() => parseBatchListQuery({ limit: ["6", "9"] }));
  assertInvalidQuery(() => parseBatchListQuery({ page: "0" }));
  assertInvalidQuery(() => parseBatchListQuery({ page: "1.5" }));
  assertInvalidQuery(() => parseBatchListQuery({ limit: "101" }));
  assertInvalidQuery(() => parseBatchListQuery({ sort: "recommended" }));
  assertInvalidQuery(() => parseBatchListQuery({ category: "fruit" }));
  assertInvalidQuery(() => parseBatchListQuery({ district: "Atlantis" }));
  assertInvalidQuery(() => parseBatchListQuery({ search: " " }));
  assertInvalidQuery(() => parseCropListQuery({ includeInactive: "yes" }));
  assertInvalidQuery(() => parseCropListQuery({ sort: "created-desc" }));
});

test("catalog search metacharacters are escaped and remain literal", () => {
  const search = "mango.*[fresh]";
  const regex = new RegExp(escapeSearchTerm(search), "i");
  assert.equal(regex.test("MANGO.*[FRESH]"), true);
  assert.equal(regex.test("Mango fresh fruit"), false);
});
