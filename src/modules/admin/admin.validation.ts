import { z } from "zod";
import { BATCH_STATUSES } from "../batch/batch.interface.js";
import { HttpError } from "../../errors.js";

/**
 * Request validation for admin dashboard endpoints (zod).
 * Uses the same 400 INVALID_INPUT convention as the crop/order modules.
 */

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1, { message: "Page must be at least 1." }).default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1, { message: "Limit must be at least 1." })
    .max(100, { message: "Limit must be 100 or fewer." })
    .default(20),
});

export const adminUsersQuerySchema = paginationSchema.extend({
  role: z.enum(["user", "operator", "admin"]).optional(),
  verification: z.enum(["verified", "unverified"]).optional(),
  search: z.string().trim().max(120).optional(),
});

export const adminBatchesQuerySchema = paginationSchema.extend({
  status: z.enum(BATCH_STATUSES).optional(),
  search: z.string().trim().max(120).optional(),
});

export const adminPaymentsQuerySchema = paginationSchema;

/** Optional month window for the admin analytics aggregation (1–24 months). */
export const adminStatsQuerySchema = z.object({
  months: z.coerce
    .number()
    .int({ message: "Months must be a whole number." })
    .min(1, { message: "Months must be at least 1." })
    .max(24, { message: "Months must be 24 or fewer." })
    .default(12),
});

/**
 * Strict body for operator verification: only `isVerified` is accepted so an
 * admin request can never change a user's role or authentication fields here.
 */
export const verifyOperatorSchema = z
  .object({
    isVerified: z.boolean({ message: "isVerified must be a boolean." }),
  })
  .strict();

export function parseOrThrow<T>(schema: z.ZodType<T, any>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const first = result.error.issues[0];
    throw new HttpError(
      400,
      "INVALID_INPUT",
      first?.message ?? "Invalid input provided.",
    );
  }
  return result.data;
}
