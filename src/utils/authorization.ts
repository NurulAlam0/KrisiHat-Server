import { AppError } from "./AppError";

/**
 * Normalizes an email address for ownership comparison.
 * Database emails are already lowercased and trimmed by the Mongoose schema,
 * but normalization here ensures safety when comparing values from any source.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Compares two email addresses for ownership purposes using normalized values.
 * Returns true when they refer to the same account.
 */
export function emailsMatch(a: string, b: string): boolean {
  return normalizeEmail(a) === normalizeEmail(b);
}

/**
 * Asserts that the authenticated user owns the resource identified by
 * `resourceOwnerEmail`. Throws a 403 AppError when the emails do not match.
 *
 * `resourceOwnerEmail` must come from the database (e.g. a batch's
 * operatorEmail or an order's buyerEmail), never from client input.
 */
export function assertResourceOwner(
  authenticatedUserEmail: string,
  resourceOwnerEmail: string,
): void {
  if (!emailsMatch(authenticatedUserEmail, resourceOwnerEmail)) {
    throw new AppError(403, "Resource ownership violation.");
  }
}
