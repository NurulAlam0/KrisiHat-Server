export interface SafeErrorDetail {
  readonly field: string;
  readonly issue: string;
}

export interface AppErrorOptions {
  readonly code?: string;
  readonly details?: readonly SafeErrorDetail[];
  readonly batchCount?: number;
}

/**
 * Error type for expected, operational HTTP errors.
 * The central error handler maps it to a JSON response with `statusCode`.
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly isOperational: boolean;
  readonly code: string | undefined;
  readonly details: readonly SafeErrorDetail[] | undefined;
  readonly batchCount: number | undefined;

  constructor(
    statusCode: number,
    message: string,
    isOperational = true,
    options: AppErrorOptions = {},
  ) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.isOperational = isOperational;
    this.code = options.code;
    this.details = options.details;
    this.batchCount = options.batchCount;
    Error.captureStackTrace?.(this, AppError);
  }
}
