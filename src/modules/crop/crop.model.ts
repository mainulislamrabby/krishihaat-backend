import { Schema, model } from "mongoose";
import { CROP_CATEGORIES, type ICrop } from "./crop.interface.js";

/** Accepts absolute http(s) URLs; "" means "no image". */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Crop master data — the list operators pick from when creating harvest
 * batches. Stored in the `crops` collection of the SAME MongoDB database
 * used by Better Auth (no second users store, no duplicate models).
 */
const cropSchema = new Schema<ICrop>(
  {
    name: {
      type: String,
      required: [true, "Crop name is required."],
      // `unique` → unique index; duplicate names are rejected by the DB
      // itself, so two admins cannot race past the service-level check.
      unique: true,
      trim: true,
    },
    category: {
      type: String,
      required: [true, "Category is required."],
      enum: {
        values: [...CROP_CATEGORIES],
        message:
          "Category must be one of: Fruit, Vegetable, Rice & Grain, Fish, Honey & Dairy, Spice.",
      },
    },
    image: {
      type: String,
      default: "",
      validate: {
        validator: (value: string) => value === "" || isHttpUrl(value),
        message: "Image must be a valid http(s) URL.",
      },
    },
    season: { type: String, default: "", trim: true },
    description: { type: String, default: "", trim: true },
    isActive: { type: Boolean, default: true },
    // Managed automatically — never set by API clients (immutable).
    createdAt: { type: Date, default: Date.now, immutable: true },
  },
  { collection: "crops" },
);

// Indexes for the hot queries:
// - public list  → filter isActive + sort by name
// - category filter (public listing and admin grouping)
cropSchema.index({ isActive: 1, name: 1 });
cropSchema.index({ category: 1 });

/** Mongoose model for the `crops` collection. */
export const Crop = model<ICrop>("Crop", cropSchema);
