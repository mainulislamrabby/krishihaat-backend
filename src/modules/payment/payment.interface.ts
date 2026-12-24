import type { Types } from "mongoose";

/**
 * Payment records for the KrishiHaat pre-order flow.
 *
 * Follows the assignment's required fields. Every field is written by
 * the server (from the Order/Batch snapshots and the SSLCommerz
 * validation response) — clients never supply them.
 *
 * Note: `unpaid` / `paid` / `refund_pending` are Order.paymentStatus
 * values, NOT Payment.status values. Payment.status contains exactly
 * VALID, FAILED, CANCELLED.
 *
 * Multiple attempts for the same order are allowed: `tranId` alone is
 * NOT unique and `orderId` has no unique index (several payment records
 * may exist per order, one per transaction). The PAIR (orderId, tranId)
 * is unique — enforced by a unique index on the collection — so the same
 * transaction can never produce two records. `valId` is unique (sparse)
 * to make callback processing idempotent for gateway-validated attempts
 * only.
 */

/** Exactly the allowed Payment.status values. */
export const PAYMENT_STATUSES = ["VALID", "FAILED", "CANCELLED"] as const;

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** Currency is fixed to BDT (assignment requirement). */
export const PAYMENT_CURRENCIES = ["BDT"] as const;

export type PaymentCurrency = (typeof PAYMENT_CURRENCIES)[number];

/** A payment document as stored in the `payments` collection. */
export interface IPayment {
  _id: Types.ObjectId;
  orderId: Types.ObjectId;
  batchId: Types.ObjectId;

  /** Server-generated transaction id (from the order's tranId). */
  tranId: string;
  /** SSLCommerz validation id; only present for validated (VALID) attempts. */
  valId?: string;

  /** Server-calculated amount in BDT (from the order's totalAmount). */
  amount: number;
  currency: PaymentCurrency;
  status: PaymentStatus;

  /** Optional card type reported by the gateway (defaults to ""). */
  cardType: string;

  /** Snapshot identity fields (server-copied from Order/Batch). */
  buyerEmail: string;
  operatorEmail: string;
  cropName: string;

  createdAt: Date;
}
