import mongoose, { type ConnectOptions } from "mongoose";
import { env } from "./env";

/**
 * MongoDB connection settings shared by the server and the explicit index
 * initialization script.
 *
 * - The database name comes from the validated path in MONGODB_URI.
 * - `autoIndex` / `autoCreate` are disabled; indexes are built explicitly with
 *   `npm run db:indexes` (`Model.createIndexes()`, never dropping indexes).
 * - `bufferCommands: false` makes queries fail fast while disconnected instead
 *   of queueing silently.
 * - Timeouts keep startup/readiness responsive; the pool is bounded.
 *
 * This object never contains the MongoDB URI or credentials.
 */
export const DATABASE_CONNECTION_OPTIONS: ConnectOptions = Object.freeze({
  appName: "krishihaat-server",
  serverSelectionTimeoutMS: 5_000,
  connectTimeoutMS: 10_000,
  socketTimeoutMS: 45_000,
  maxPoolSize: 10,
  minPoolSize: 0,
  maxIdleTimeMS: 60_000,
  retryWrites: true,
  retryReads: true,
  autoIndex: false,
  autoCreate: false,
  bufferCommands: false,
});

export type DatabaseConnectionState =
  | "disconnected"
  | "connected"
  | "connecting"
  | "disconnecting";

/**
 * Safe connection error. Only the sanitized error class name is kept; the
 * original driver error (which may carry topology details) is deliberately
 * not attached, so the URI and credentials can never leak through logs.
 */
export class DatabaseConnectionError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`MongoDB connection failed (${reason})`);
    this.name = "DatabaseConnectionError";
    this.reason = reason;
  }
}

/** Reduces an unknown driver error to a short, credential-free label. */
function safeReason(error: unknown): string {
  const raw = error instanceof Error ? error.name : "UnknownError";
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);
  return cleaned.length > 0 ? cleaned : "UnknownError";
}

let connectionAttempt: Promise<void> | null = null;
let listenersAttached = false;

function attachConnectionListeners(): void {
  if (listenersAttached) return;
  listenersAttached = true;

  mongoose.connection.on("connected", () => {
    console.log("[database] MongoDB connected.");
  });
  mongoose.connection.on("disconnected", () => {
    console.warn("[database] MongoDB disconnected.");
  });
  mongoose.connection.on("reconnected", () => {
    console.log("[database] MongoDB reconnected.");
  });
  // Without a listener, a connection 'error' event would crash the process.
  mongoose.connection.on("error", (error: unknown) => {
    console.error(`[database] MongoDB connection error (${safeReason(error)}).`);
  });
}

/** Current state of the default Mongoose connection. */
export function getDatabaseState(): DatabaseConnectionState {
  switch (mongoose.connection.readyState) {
    case 1:
      return "connected";
    case 2:
      return "connecting";
    case 3:
      return "disconnecting";
    default:
      return "disconnected";
  }
}

/** True only while the database connection is fully established. */
export function isDatabaseConnected(): boolean {
  return mongoose.connection.readyState === 1;
}

/**
 * Connects Mongoose to the database named in MONGODB_URI.
 * Concurrent calls share one in-flight attempt, so hot reloads or overlapping
 * startup paths never open duplicate connections. The URI is never logged or
 * included in thrown errors.
 */
export async function connectDatabase(): Promise<void> {
  const state = mongoose.connection.readyState;
  if (state === 1) return;

  if (connectionAttempt) return connectionAttempt;

  // Another caller (for example a script) may already be connecting.
  if (state === 2) {
    try {
      await mongoose.connection.asPromise();
      return;
    } catch (error) {
      throw new DatabaseConnectionError(safeReason(error));
    }
  }

  if (!env.MONGODB_URI) {
    throw new DatabaseConnectionError("MongoDBNotConfigured");
  }

  attachConnectionListeners();

  connectionAttempt = mongoose
    .connect(env.MONGODB_URI, DATABASE_CONNECTION_OPTIONS)
    .then(() => undefined)
    .catch((error: unknown) => {
      throw new DatabaseConnectionError(safeReason(error));
    })
    .finally(() => {
      connectionAttempt = null;
    });

  return connectionAttempt;
}

/**
 * Closes the Mongoose connection. Safe to call when already disconnected and
 * safe to call more than once (for example from signal handlers).
 */
export async function disconnectDatabase(): Promise<void> {
  if (connectionAttempt) {
    try {
      await connectionAttempt;
    } catch {
      // A failed connection attempt leaves nothing to close.
    }
  }

  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}
