import { createApp } from "./app";
import { connectDatabase, DatabaseConnectionError, disconnectDatabase } from "./config/database";
import { env } from "./config/env";

const app = createApp();

const server = app.listen(env.PORT, () => {
  console.log(
    `[server] KrishiHaat API listening on http://localhost:${env.PORT} (${env.NODE_ENV})`,
  );
});

server.on("error", (error: NodeJS.ErrnoException) => {
  console.error(`[server] HTTP server error (${error.code ?? error.name}).`);
  process.exit(1);
});

/**
 * Starts the MongoDB connection without blocking HTTP startup. If MongoDB is
 * unreachable the API stays up (liveness 200) while /health/ready reports 503.
 * Failures log only a sanitized error label - never the URI or credentials.
 */
async function initializeDatabase(): Promise<void> {
  if (!env.MONGODB_URI) {
    console.warn(
      "[database] MONGODB_URI is not configured; /health/ready will return 503.",
    );
    return;
  }

  try {
    await connectDatabase();
    console.log("[database] Connected to the database configured in MONGODB_URI.");
  } catch (error) {
    const label = error instanceof DatabaseConnectionError ? error.reason : "UnknownError";
    console.error(
      `[database] Initial MongoDB connection failed (${label}). /health/ready will return 503.`,
    );
  }
}

let shuttingDown = false;

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] Received ${signal}. Closing HTTP server and database connection...`);

  // Guard against a hung connection so the process always terminates.
  const forceExit = setTimeout(() => {
    console.error("[server] Graceful shutdown timed out; forcing exit.");
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  server.close((serverError) => {
    void (async () => {
      let exitCode = 0;

      if (serverError) {
        console.error(`[server] Failed to close HTTP server cleanly (${serverError.name}).`);
        exitCode = 1;
      }

      try {
        await disconnectDatabase();
      } catch (error) {
        const label = error instanceof Error ? error.name : "UnknownError";
        console.error(`[database] Failed to close MongoDB connection (${label}).`);
        exitCode = 1;
      }

      clearTimeout(forceExit);
      process.exit(exitCode);
    })();
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

void initializeDatabase();
