import { z } from "zod";
import { parseOrThrow } from "../crop/crop.validation.js";
import { HttpError } from "../../errors.js";

/**
 * Request validation for the order module.
 *
 * Reuses the shared `parseOrThrow` (400 INVALID_INPUT, central handler)
 * used by crop/batch modules. Server-managed fields are rejected
 * explicitly (400 FIELD_NOT_ALLOWED) so misuse is visible and testable.
 */

/** MongoDB ObjectId (24 hex chars). */
const objectId = (label: string) =>
  z.string().regex(/^[0-9a-f]{24}$/i, { message: `${label} must be a valid id.` });

/**
 * The ONLY client-accepted fields for POST /api/orders.
 * quantityKg must be a positive whole number (integer kg).
 */
export const orderCreateSchema = z.object({
  batchId: objectId("Batch id"),
  quantityKg: z
    .number()
    .int({ message: "Quantity must be a positive whole number." })
    .min(1, { message: "Quantity must be at least 1 kg." })
    .max(10_000_000, { message: "Quantity is too large." }),
  buyerPhone: z
    .string()
    .trim()
    .min(6, { message: "A valid phone number is required." })
    .max(30, { message: "Phone number must be 30 characters or fewer." }),
  deliveryAddress: z
    .string()
    .trim()
    .min(5, { message: "Delivery address is required." })
    .max(300, { message: "Delivery address must be 300 characters or fewer." }),
  deliveryDistrict: z
    .string()
    .trim()
    .min(1, { message: "Delivery district is required." })
    .max(80, { message: "Delivery district must be 80 characters or fewer." }),
});

/**
 * Server-managed fields that must NEVER be accepted from a client.
 * Includes identity, snapshots, pricing, status, payment and tranId.
 */
export const SERVER_MANAGED_FIELDS = [
  "_id",
  "id",
  "batchTitle",
  "cropName",
  "image",
  "harvestDate",
  "operatorEmail",
  "farmName",
  "buyerName",
  "buyerEmail",
  "pricePerKg",
  "deliveryCharge",
  "totalAmount",
  "status",
  "paymentStatus",
  "tranId",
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

/** Pagination (consistent with crop admin listing). */
export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1, { message: "Page must be at least 1." }).default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1, { message: "Limit must be at least 1." })
    .max(100, { message: "Limit must be 100 or fewer." })
    .default(20),
});

export { parseOrThrow };
