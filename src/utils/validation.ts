/** Pragmatic email format check shared by Mongoose schemas. */
export const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Stripe presentment currency codes are lowercase three-letter ISO codes. */
export const CURRENCY_CODE_REGEX = /^[a-z]{3}$/;

/** Positive whole number (kg quantities, minor-unit amounts). */
export function isPositiveWholeNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** Non-negative whole number (for example an exhausted availableKg of 0). */
export function isNonNegativeWholeNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Positive finite number (BDT prices and amounts). */
export function isPositiveAmount(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/** Non-negative finite number (BDT delivery charges). */
export function isNonNegativeAmount(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/** Optional identifier / string field: valid when absent, but never blank when present. */
export function isOptionalNonEmptyString(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim().length > 0)
  );
}

/** Array of unique, non-empty identifiers (for example processed Stripe event IDs). */
export function isUniqueNonEmptyStringArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length === 0) return false;
    if (seen.has(entry)) return false;
    seen.add(entry);
  }
  return true;
}
