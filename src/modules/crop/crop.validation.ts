import { z } from "zod";
import { CROP_CATEGORIES } from "./crop.interface.js";
import { HttpError } from "../../errors.js";

/**
 * Request validation for the crop module (zod).
 *
 * `parseOrThrow` converts the first validation issue into a consistent
 * 400 `INVALID_INPUT` HttpError handled centrally by server.ts.
 */

/** Absolute http(s) URL, or an empty string for "no image". */
const imageUrl = z.union([z.url(), z.literal("")]);

export const cropCreateSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, { message: "Crop name is required." })
    .max(120, { message: "Crop name must be 120 characters or fewer." }),
  category: z.enum(CROP_CATEGORIES, {
    error:
      "Category must be one of: Fruit, Vegetable, Rice & Grain, Fish, Honey & Dairy, Spice.",
  }),
  image: imageUrl.optional(),
  season: z.string().trim().max(120, { message: "Season must be 120 characters or fewer." }).optional(),
  description: z
    .string()
    .trim()
    .max(2000, { message: "Description must be 2000 characters or fewer." })
    .optional(),
  isActive: z.boolean().optional(),
});

/** Partial update — at least one field must be provided. */
export const cropUpdateSchema = cropCreateSchema.partial().refine(
  (value) => Object.keys(value).length > 0,
  { message: "Provide at least one field to update." },
);

/** Optional public category filter. */
export const cropListQuerySchema = z.object({
  category: z.enum(CROP_CATEGORIES).optional(),
});

/** Admin list pagination: /api/crops/admin?page=1&limit=20 */
export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1, { message: "Page must be at least 1." }).default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1, { message: "Limit must be at least 1." })
    .max(100, { message: "Limit must be 100 or fewer." })
    .default(20),
});

/**
 * Parse `data` with `schema`, or throw a client-safe 400 HttpError
 * carrying the first validation message.
 */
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
