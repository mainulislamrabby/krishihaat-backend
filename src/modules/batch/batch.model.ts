import { Schema, model } from "mongoose";
import { CROP_CATEGORIES } from "../crop/crop.interface.js";
import { BATCH_STATUSES, type IBatch } from "./batch.interface.js";

/** Accepts absolute http(s) URLs only. */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Harvest batches — operator-owned pre-order listings referencing the
 * crop master data. Stored in the `batches` collection of the SAME
 * MongoDB database used by Better Auth and the crop module (no second
 * database, no duplicate models).
 */
const batchSchema = new Schema<IBatch>(
  {
    title: {
      type: String,
      required: [true, "Batch title is required."],
      trim: true,
      maxlength: [160, "Title must be 160 characters or fewer."],
    },
    cropId: {
      type: Schema.Types.ObjectId,
      ref: "Crop",
      required: [true, "Crop is required."],
    },
    // Snapshot fields — refreshed whenever cropId changes so the frontend
    // can render listings without a join.
    cropName: { type: String, required: true, trim: true },
    category: {
      type: String,
      required: true,
      enum: { values: [...CROP_CATEGORIES] },
    },

    // Ownership — written ONLY from the authenticated user record.
    operatorId: { type: Schema.Types.ObjectId, required: true },
    operatorEmail: { type: String, required: true, trim: true },
    operatorName: { type: String, default: "", trim: true },
    farmName: { type: String, default: "", trim: true },

    district: {
      type: String,
      required: [true, "District is required."],
      trim: true,
      maxlength: [80, "District must be 80 characters or fewer."],
    },

    totalKg: {
      type: Number,
      required: [true, "Total quantity is required."],
      min: [0.01, "Total quantity must be a positive number."],
    },
    // Server-managed inventory: initialized to totalKg at create time and
    // only ever changed by server logic (edits keep sold = total - available
    // consistent; future orders decrement it). Never read from request bodies.
    availableKg: {
      type: Number,
      required: true,
      default: 0,
      min: [0, "Available quantity cannot be negative."],
    },
    minOrderKg: {
      type: Number,
      required: [true, "Minimum order quantity is required."],
      min: [0.01, "Minimum order quantity must be a positive number."],
    },
    pricePerKg: {
      type: Number,
      required: [true, "Price per kg is required."],
      min: [0.01, "Price per kg must be a positive number."],
    },

    harvestDate: { type: Date, required: [true, "Harvest date is required."] },

    description: {
      type: String,
      required: [true, "Description is required."],
      maxlength: [2000, "Description must be 2000 characters or fewer."],
    },
    image: {
      type: String,
      required: [true, "Image is required."],
      validate: {
        validator: (value: string) => isHttpUrl(value),
        message: "Image must be a valid http(s) URL.",
      },
    },
    imageAlt: { type: String, default: "", maxlength: [200, "Image alt text must be 200 characters or fewer."] },
    // Required, non-negative delivery charge in BDT (client-provided —
    // it is listing content, not a server-managed field).
    deliveryCharge: {
      type: Number,
      required: [true, "Delivery charge is required."],
      min: [0, "Delivery charge cannot be negative."],
    },

    // Server-set on create ("open"); only the status endpoint changes it.
    status: {
      type: String,
      enum: { values: [...BATCH_STATUSES] },
      default: "open",
    },
  },
  {
    collection: "batches",
    timestamps: true, // createdAt + updatedAt, auto-managed
  },
);

// Indexes for the hot queries:
// - public listing  → status open, newest first
// - operator's list → own batches, newest first
// - crop reference  → future crop → batches lookups
batchSchema.index({ status: 1, createdAt: -1 });
batchSchema.index({ operatorId: 1, createdAt: -1 });
batchSchema.index({ cropId: 1 });

/** Mongoose model for the `batches` collection. */
export const Batch = model<IBatch>("Batch", batchSchema);
