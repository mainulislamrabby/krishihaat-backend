/**
 * Centralized error types for the Express API.
 *
 * Services and validation throw `HttpError`; the single error handler in
 * `server.ts` maps it (plus known Mongoose/MongoDB errors) to the
 * consistent JSON shape used across the API:
 *
 *   { "error": "<CODE>", "message": "<human readable>" }
 *
 * Nothing internal (stack traces, queries, tokens, secrets) is ever
 * included in a response.
 */
import { MongoServerError } from "mongodb";

/** JSON-safe HTTP error with a stable machine-readable code. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

/** Payload returned to clients for a known error. */
export type ErrorPayload = {
  status: number;
  code: string;
  message: string;
};

/**
 * Map a thrown value to a client-safe error payload.
 * Returns `null` for unknown errors so the caller can fall back to a
 * generic 500 without leaking internals.
 */
export function normalizeError(err: unknown): ErrorPayload | null {
  if (err instanceof HttpError) {
    return { status: err.status, code: err.code, message: err.message };
  }

  // Duplicate key from a unique index (race between two identical creates).
  if (err instanceof MongoServerError && err.code === 11000) {
    return {
      status: 409,
      code: "DUPLICATE_VALUE",
      message: "A record with this unique value already exists.",
    };
  }

  // Mongoose validation / cast errors are identified by their stable
  // `name`; checking structurally keeps this module free of mongoose
  // runtime imports and version-specific class paths.
  if (err instanceof Error) {
    const e = err as Error & {
      errors?: Record<string, { message?: string }>;
      path?: string;
    };
    if (e.name === "ValidationError") {
      const first = Object.values(e.errors ?? {})[0];
      return {
        status: 400,
        code: "INVALID_INPUT",
        message: first?.message ?? "Invalid input provided.",
      };
    }
    if (e.name === "CastError") {
      return {
        status: 400,
        code: "INVALID_ID",
        message: `Invalid value provided for "${e.path ?? "value"}".`,
      };
    }
  }

  return null;
}

/** True when `err` is a MongoDB duplicate-key (E11000) error. */
export function isDuplicateKeyError(err: unknown): boolean {
  return err instanceof MongoServerError && err.code === 11000;
}
