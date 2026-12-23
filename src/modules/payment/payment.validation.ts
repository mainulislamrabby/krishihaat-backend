import { z } from "zod";
import { parseOrThrow } from "../crop/crop.validation.js";
import { HttpError } from "../../errors.js";
import { PAYMENT_STATUSES } from "./payment.interface.js";

/**
 * Request validation for the payment module (zod).
 *
 * `parseOrThrow` converts the first validation issue into a consistent
 * 400 `INVALID_INPUT` HttpError handled centrally by server.ts.
 *
 * IMPORTANT: every field of a Payment record is server-managed. The
 * server builds the record from the Order/Batch snapshots and the
 * SSLCommerz validation response; clients must never supply
 * amount, status, tranId, or identity fields.
 */

/** MongoDB ObjectId (24 hex chars). */
const objectId = (label: string) =>
  z.string().regex(/^[0-9a-f]{24}$/i, { message: `${label} must be a valid id.` });

/**
 * Shape of a server-constructed payment payload (used by the service
 * layer before persisting). All fields are required except `valId`
 * (only validated attempts have one) and `cardType` (defaults to "").
 */
export const paymentCreateSchema = z.object({
  orderId: objectId("Order id"),
  tranId: z
    .string()
    .trim()
    .min(1, { message: "Transaction id is required." }),
  valId: z.string().trim().min(1).optional(),
  amount: z
    .number()
    .min(0, { message: "Amount cannot be negative." }),
  currency: z.literal("BDT"),
  status: z.enum(PAYMENT_STATUSES, {
    error:
      "Status must be one of: VALID, FAILED, CANCELLED.",
  }),
  cardType: z.string().trim().max(80, { message: "Card type must be 80 characters or fewer." }).optional(),
  buyerEmail: z.string().trim().min(1, { message: "Buyer email is required." }),
  operatorEmail: z.string().trim().min(1, { message: "Operator email is required." }),
  cropName: z.string().trim().min(1, { message: "Crop name is required." }),
});

/**
 * Server-managed fields that must NEVER be accepted from a client.
 * Includes identity, snapshots, pricing, status, tranId and valId.
 */
export const SERVER_MANAGED_FIELDS = [
  "_id",
  "id",
  "orderId",
  "batchId",
  "tranId",
  "valId",
  "amount",
  "currency",
  "status",
  "cardType",
  "buyerEmail",
  "operatorEmail",
  "cropName",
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

/**
 * Parse `data` with `schema`, or throw a client-safe 400 HttpError
 * carrying the first validation message.
 */
export { parseOrThrow };
