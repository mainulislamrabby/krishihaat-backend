import { Schema, model } from "mongoose";
import {
  ORDER_STATUSES,
  PAYMENT_STATUSES,
  type IOrder,
} from "./order.interface.js";

/**
 * Orders — buyer pre-orders placed against an open harvest batch.
 * Stored in the `orders` collection of the SAME shared `krishihaat`
 * database (no second DB / no users collection).
 *
 * This schema mirrors the assignment's required fields exactly. All
 * snapshot/identity/money/status fields are written by the server; the
 * controller rejects client attempts to supply them.
 */
const orderSchema = new Schema<IOrder>(
  {
    batchId: {
      type: Schema.Types.ObjectId,
      ref: "Batch",
      required: [true, "Batch is required."],
    },

    // Batch/operator snapshots (server-copied from the Batch document).
    batchTitle: { type: String, required: true, trim: true },
    cropName: { type: String, required: true, trim: true },
    image: { type: String, required: true, trim: true },
    harvestDate: { type: Date, required: true },
    operatorEmail: { type: String, required: true, trim: true },
    farmName: { type: String, required: true, trim: true, default: "" },

    // Buyer identity (server-copied from the authenticated user record).
    buyerName: { type: String, required: true, trim: true },
    buyerEmail: { type: String, required: true, trim: true },
    buyerPhone: {
      type: String,
      required: [true, "Buyer phone is required."],
      trim: true,
    },
    deliveryAddress: {
      type: String,
      required: [true, "Delivery address is required."],
      trim: true,
    },
    deliveryDistrict: {
      type: String,
      required: [true, "Delivery district is required."],
      trim: true,
    },

    // Quantity (whole kg) + server-calculated pricing snapshot.
    quantityKg: {
      type: Number,
      required: [true, "Quantity is required."],
      min: [1, "Quantity must be a positive whole number."],
      validate: {
        validator: (v: number) => Number.isInteger(v),
        message: "Quantity must be a positive whole number.",
      },
    },
    pricePerKg: {
      type: Number,
      required: true,
      min: [0, "Price per kg cannot be negative."],
    },
    deliveryCharge: {
      type: Number,
      required: true,
      min: [0, "Delivery charge cannot be negative."],
    },
    totalAmount: {
      type: Number,
      required: true,
      min: [0, "Total amount cannot be negative."],
    },

    status: {
      type: String,
      enum: { values: [...ORDER_STATUSES] },
      default: "pending",
      required: true,
    },
    paymentStatus: {
      type: String,
      enum: { values: [...PAYMENT_STATUSES] },
      default: "unpaid",
      required: true,
    },
    tranId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
  },
  {
    collection: "orders",
    // Assignment requires an auto-created timestamp; only `createdAt` is
    // exposed (no `updatedAt`) to match the specified schema.
    timestamps: { createdAt: true, updatedAt: false },
  },
);

// Indexes for the hot reads + the batch sync/delete contract.
// - buyer "my orders": filter by buyerEmail, newest first
// - operator "my orders": filter by operatorEmail, newest first
// - batch contract: batchId + status (syncOrders / confirmed-guard)
// - tranId: unique (declared on the field) for idempotent payment lookup
orderSchema.index({ buyerEmail: 1, createdAt: -1 });
orderSchema.index({ operatorEmail: 1, createdAt: -1 });
orderSchema.index({ batchId: 1, status: 1 });

export const Order = model<IOrder>("Order", orderSchema);
