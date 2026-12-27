import { z } from "zod";
import { parseOrThrow } from "../crop/crop.validation.js";
import { CROP_CATEGORIES } from "../crop/crop.interface.js";
import { HttpError } from "../../errors.js";

/**
 * Request validation for the batch module (zod).
 *
 * Follows the crop module's conventions: `parseOrThrow` converts the
 * first issue into a consistent 400 `INVALID_INPUT` HttpError handled
 * centrally by server.ts. `parseOrThrow` itself is shared with the crop
 * module (single implementation of the error mapping).
 */

/** MongoDB ObjectId as sent by clients (24 hex chars). */
const objectId = (label: string) =>
  z
    .string()
    .regex(/^[0-9a-f]{24}$/i, { message: `${label} must be a valid id.` });

/** Positive finite number for quantities and prices. */
const positiveKg = (label: string) =>
  z
    .number()
    .min(0.01, { message: `${label} must be a positive number.` })
    .max(10_000_000, { message: `${label} must be 10,000,000 or fewer.` });

/**
 * Harvest date: `yyyy-mm-dd` (the frontend's date format), a real calendar
 * date, and not in the past (today in UTC is allowed). Transformed to a
 * Date for storage.
 */
const harvestDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, {
    message: "Harvest date must be in yyyy-mm-dd format.",
  })
  .refine(
    (value) => {
      const [y = 0, m = 1, d = 1] = value.split("-").map(Number);
      const date = new Date(Date.UTC(y, m - 1, d));
      // Rejects impossible calendar dates such as 2027-02-31.
      return (
        date.getUTCFullYear() === y &&
        date.getUTCMonth() === m - 1 &&
        date.getUTCDate() === d
      );
    },
    { message: "Harvest date must be a valid calendar date." },
  )
  .refine(
    (value) => value >= new Date().toISOString().slice(0, 10),
    { message: "Harvest date cannot be in the past." },
  )
  .transform((value) => new Date(`${value}T00:00:00.000Z`));

const batchFields = {
  title: z
    .string()
    .trim()
    .min(1, { message: "Batch title is required." })
    .max(160, { message: "Title must be 160 characters or fewer." }),
  cropId: objectId("Crop id"),
  district: z
    .string()
    .trim()
    .min(1, { message: "District is required." })
    .max(80, { message: "District must be 80 characters or fewer." }),
  totalKg: positiveKg("Total quantity"),
  minOrderKg: positiveKg("Minimum order quantity"),
  pricePerKg: positiveKg("Price per kg"),
  harvestDate,
  description: z
    .string()
    .trim()
    .min(1, { message: "Description is required." })
    .max(2000, { message: "Description must be 2000 characters or fewer." }),
  image: z.url({ message: "Image must be a valid http(s) URL." }),
  imageAlt: z
    .string()
    .trim()
    .max(200, { message: "Image alt text must be 200 characters or fewer." })
    .optional(),
  // Required, non-negative numeric delivery charge (BDT).
  deliveryCharge: z
    .number()
    .min(0, { message: "Delivery charge cannot be negative." })
    .max(1_000_000, { message: "Delivery charge must be 1,000,000 or fewer." }),
};

/**
 * Cross-field rule: minOrderKg may never exceed totalKg.
 * Applied on create (both present); on update the service re-checks the
 * merged document so a partial patch cannot violate it either.
 */
function checkMinOrder(value: { minOrderKg?: number; totalKg?: number }): boolean {
  if (value.minOrderKg === undefined || value.totalKg === undefined) return true;
  return value.minOrderKg <= value.totalKg;
}

export const batchCreateSchema = z
  .object(batchFields)
  .refine(checkMinOrder, {
    message: "Minimum order quantity cannot exceed the total quantity.",
    path: ["minOrderKg"],
  });

/** Partial update — at least one editable field must be provided. */
export const batchUpdateSchema = z
  .object(batchFields)
  .partial()
  .refine(
    (value) => Object.keys(value).length > 0,
    { message: "Provide at least one field to update." },
  )
  .refine(checkMinOrder, {
    message: "Minimum order quantity cannot exceed the total quantity.",
    path: ["minOrderKg"],
  });

/**
 * Status changes: only forward targets. `open` (current) and the final
 * states are never valid targets — the service enforces the transition
 * table against the CURRENT status.
 */
export const batchStatusSchema = z.object({
  status: z.enum(["dispatched", "delivered", "cancelled"], {
    error:
      'Status must be one of "dispatched", "delivered" or "cancelled".',
  }),
});

/**
 * Public list query: GET /api/batches?search=&category=&district=&sort=&page=&limit=
 *
 * Empty/whitespace-only values behave like omitted values; invalid values
 * and repeated parameters become 400 INVALID_INPUT via parseOrThrow.
 * The page size is fixed at 9: `limit=9` is accepted for compatibility,
 * while any other limit is rejected so clients cannot change the page size.
 */
export const PUBLIC_BATCH_PAGE_SIZE = 9;

export const BATCH_LIST_SORT_KEYS = [
  "price-asc",
  "price-desc",
  "earliest",
  "newest",
] as const;

export type BatchListSortKey = (typeof BATCH_LIST_SORT_KEYS)[number];

/** Normalize empty strings to `undefined` without coercing arrays/objects. */
const omitEmpty = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

export const batchListQuerySchema = z.object({
  search: z.preprocess(
    omitEmpty,
    z
      .string()
      .trim()
      .max(100, { message: "Search must be 100 characters or fewer." })
      .optional(),
  ),
  category: z.preprocess(omitEmpty, z.enum(CROP_CATEGORIES).optional()),
  district: z.preprocess(
    omitEmpty,
    z
      .string()
      .trim()
      .max(80, { message: "District must be 80 characters or fewer." })
      .optional(),
  ),
  sort: z.preprocess(
    omitEmpty,
    z.enum(BATCH_LIST_SORT_KEYS, {
      error:
        'Sort must be one of "price-asc", "price-desc", "earliest" or "newest".',
    }).optional(),
  ),
  page: z.preprocess(
    omitEmpty,
    z.coerce
      .number()
      .int({ message: "Page must be a whole number." })
      .min(1, { message: "Page must be at least 1." })
      .default(1),
  ),
  limit: z.preprocess(
    omitEmpty,
    z.literal("9", { error: "Limit must be 9." }).optional(),
  ),
});

export type BatchListQuery = z.infer<typeof batchListQuerySchema>;

/**
 * Server-managed fields that must NEVER be accepted from a client.
 * Rejected explicitly (400 FIELD_NOT_ALLOWED) rather than silently
 * stripped, so misuse is visible and testable.
 */
export const SERVER_MANAGED_FIELDS = [
  "_id",
  "id",
  "availableKg",
  "operatorId",
  "operatorEmail",
  "operatorName",
  "farmName",
  "status",
  "cropName",
  "category",
  "createdAt",
  "updatedAt",
] as const;

/** Throw 400 if `body` contains any server-managed field. */
export function rejectServerManagedFields(body: unknown): void {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return;
  const keys = Object.keys(body as Record<string, unknown>);
  const offending = SERVER_MANAGED_FIELDS.find((field) => keys.includes(field));
  if (offending) {
    throw new HttpError(
      400,
      "FIELD_NOT_ALLOWED",
      `Field "${offending}" is managed by the server and cannot be provided.`,
    );
  }
}

export { parseOrThrow };
