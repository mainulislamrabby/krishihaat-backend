import type { Types } from "mongoose";

/**
 * Crop master data types.
 *
 * The crop list is master data used by the public pages and by operators
 * when they create harvest batches (Batch module comes in a later task).
 */

/** Categories allowed by the assignment — the single source of truth. */
export const CROP_CATEGORIES = [
  "Fruit",
  "Vegetable",
  "Rice & Grain",
  "Fish",
  "Honey & Dairy",
  "Spice",
] as const;

export type CropCategory = (typeof CROP_CATEGORIES)[number];

/** A crop document as stored in the `crops` collection. */
export interface ICrop {
  _id: Types.ObjectId;
  name: string;
  category: CropCategory;
  /** Absolute http(s) URL, or "" when no image is set. */
  image: string;
  season: string;
  description: string;
  isActive: boolean;
  createdAt: Date;
}

/** Payload accepted by create/update (mirrors the zod schemas). */
export type CropInput = {
  name: string;
  category: CropCategory;
  image?: string;
  season?: string;
  description?: string;
  isActive?: boolean;
};
