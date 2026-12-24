import { Schema, model } from "mongoose";
import {
  PAYMENT_STATUSES,
  PAYMENT_CURRENCIES,
  type IPayment,
} from "./payment.interface.js";

/**
 * Payments — real payment records for the pre-order flow.
 * Stored in the `payments` collection of the SAME shared `krishihaat`
 * database (no second DB / no users collection).
 *
 * Multiple attempts per order are supported:
 * - `tranId` alone is NOT unique (a retried/cancelled attempt may share
 *   the order's tranId), but the PAIR (orderId, tranId) IS unique — the
 *   unique compound index below is what makes callback processing
 *   idempotent per transaction. Different transactions for the same
 *   order still create separate records.
 * - `orderId` has no unique index of its own.
 * - `valId` gets a sparse unique index so each validated transaction
 *   can be processed once (callback idempotency), while attempts
 *   without a valId (FAILED/CANCELLED) are allowed.
 *
 * All fields except `_id` are server-managed (never supplied by
 * clients). See payment.validation.ts.
 */

const paymentSchema = new Schema<IPayment>(
  {
    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: [true, "Order is required."],
    },
    batchId: {
      type: Schema.Types.ObjectId,
      ref: "Batch",
      required: [true, "Batch is required."],
    },

    // Server-generated transaction id (from the order's tranId).
    tranId: {
      type: String,
      required: [true, "Transaction id is required."],
      trim: true,
    },

    // SSLCommerz validation id; only set for validated attempts.
    valId: { type: String, trim: true },

    // Server-calculated amount (from the order's totalAmount).
    amount: {
      type: Number,
      required: [true, "Amount is required."],
      min: [0, "Amount cannot be negative."],
    },

    // Currency is fixed to BDT (assignment requirement).
    currency: {
      type: String,
      enum: { values: [...PAYMENT_CURRENCIES] },
      default: "BDT",
      required: true,
    },

    // Exactly VALID | FAILED | CANCELLED.
    status: {
      type: String,
      enum: { values: [...PAYMENT_STATUSES] },
      required: true,
    },

    cardType: {
      type: String,
      default: "",
      trim: true,
    },

    // Snapshot identity fields (server-copied from Order/Batch).
    buyerEmail: {
      type: String,
      required: [true, "Buyer email is required."],
      trim: true,
    },
    operatorEmail: {
      type: String,
      required: [true, "Operator email is required."],
      trim: true,
    },
    cropName: {
      type: String,
      required: [true, "Crop name is required."],
      trim: true,
    },
  },
  {
    collection: "payments",
    // Assignment requires an auto-created timestamp; only `createdAt`
    // is exposed (no `updatedAt`), matching the Order model.
    timestamps: { createdAt: true, updatedAt: false },
  },
);

// Indexes for the hot reads:
// - per-order attempts (multiple attempts per order)
// - buyer payment history
// - transaction lookup (tranId alone is not unique)
// - valId uniqueness for callback idempotency (sparse: failed/cancelled
//   attempts may have no valId)
// - (orderId, tranId) uniqueness: one Payment per transaction, enforced
//   by MongoDB itself (verified against the live collection) so
//   concurrent callbacks can never insert a duplicate record
paymentSchema.index({ orderId: 1, createdAt: -1 });
paymentSchema.index({ buyerEmail: 1, createdAt: -1 });
paymentSchema.index({ tranId: 1 });
paymentSchema.index({ valId: 1 }, { unique: true, sparse: true });
paymentSchema.index({ orderId: 1, tranId: 1 }, { unique: true });

/** Mongoose model for the `payments` collection. */
export const Payment = model<IPayment>("Payment", paymentSchema);
