import { randomBytes } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const BATCH_REF_PATTERN = /^KH-B-\d{4}-[A-Z2-7]{10}$/;

/** Create a non-sequential, UTC-year batch reference using 50 random bits. */
export function generateBatchRef(now = new Date()): string {
  const year = now.getUTCFullYear();
  if (!Number.isInteger(year) || year < 0 || year > 9999) {
    throw new RangeError("UTC year cannot be represented in a batch reference.");
  }

  const randomPart = Array.from(randomBytes(10), (byte) => BASE32_ALPHABET[byte & 31]).join("");
  return `KH-B-${String(year).padStart(4, "0")}-${randomPart}`;
}
