import { randomBytes } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const PAYMENT_REF_PATTERN = /^KH-PAY-\d{4}-[A-Z2-7]{10}$/;

export function generatePaymentRef(now = new Date()): string {
  const year = now.getUTCFullYear();
  if (!Number.isInteger(year) || year < 0 || year > 9999) {
    throw new RangeError("UTC year cannot be represented in a payment reference.");
  }
  const randomPart = Array.from(randomBytes(10), (byte) => BASE32_ALPHABET[byte & 31]).join("");
  return `KH-PAY-${String(year).padStart(4, "0")}-${randomPart}`;
}
