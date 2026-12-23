import type { ErrorRequestHandler } from "express";
import { env } from "../config/env";
import { AppError, type SafeErrorDetail } from "../utils/AppError";

interface HttpLikeError extends Error {
  status?: number;
  statusCode?: number;
  expose?: boolean;
}

/**
 * Central error handler. Every error passed to `next(error)` ends up here and
 * is returned as a consistent JSON body. Internal details are never leaked in
 * production, and unexpected failures are logged server-side.
 */
export const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (res.headersSent) {
    _next(error);
    return;
  }

  let statusCode = 500;
  let message = "Internal server error";
  let isExpected = false;

  if (error instanceof AppError) {
    statusCode = error.statusCode;
    message = error.message;
    isExpected = error.isOperational;
  } else if (error instanceof Error) {
    // Errors raised by Express middleware (e.g. malformed JSON from express.json())
    // expose a 4xx status and `expose: true`.
    const httpError = error as HttpLikeError;
    const candidateStatus = httpError.statusCode ?? httpError.status;
    if (
      httpError.expose === true &&
      typeof candidateStatus === "number" &&
      candidateStatus >= 400 &&
      candidateStatus < 500
    ) {
      statusCode = candidateStatus;
      message = httpError.message;
      isExpected = true;
    }
  }

  if (!isExpected) {
    console.error("[error]", error);
  }

  const body: {
    success: false;
    message: string;
    code?: string;
    details?: readonly SafeErrorDetail[];
    batchCount?: number;
    stack?: string;
  } = {
    success: false,
    message,
  };

  if (error instanceof AppError && error.code !== undefined) {
    body.code = error.code;
  }
  if (error instanceof AppError && error.details !== undefined && error.details.length > 0) {
    body.details = error.details;
  }
  if (
    error instanceof AppError &&
    error.batchCount !== undefined &&
    Number.isSafeInteger(error.batchCount) &&
    error.batchCount >= 0
  ) {
    body.batchCount = error.batchCount;
  }

  if (
    env.NODE_ENV === "development" &&
    statusCode >= 500 &&
    error instanceof Error &&
    !(error instanceof AppError && error.isOperational)
  ) {
    body.stack = error.stack;
  }

  res.status(statusCode).json(body);
};
