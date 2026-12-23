import { randomBytes } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const ORDER_REF_PATTERN = /^KH-ORD-\d{4}-[A-Z2-7]{10}$/;

export function generateOrderRef(now = new Date()): string {
  const year = now.getUTCFullYear();
  if (!Number.isInteger(year) || year < 0 || year > 9999) {
    throw new RangeError("UTC year cannot be represented in an order reference.");
  }
  const randomPart = Array.from(randomBytes(10), (byte) => BASE32_ALPHABET[byte & 31]).join("");
  return `KH-ORD-${String(year).padStart(4, "0")}-${randomPart}`;
}
