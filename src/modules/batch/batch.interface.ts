import type { Types } from "mongoose";
import type { CropCategory } from "../crop/crop.interface.js";

/**
 * Harvest batch types.
 *
 * A batch is a pre-order listing an operator publishes for one crop.
 * Ownership is ALWAYS derived from the authenticated user record
 * (`operatorId` + `operatorEmail` are server-set, never client-supplied).
 *
 * Status lifecycle (assignment rules):
 *   open → dispatched → delivered
 *   open → cancelled
 * `delivered` and `cancelled` are final states.
 */

export const BATCH_STATUSES = [
  "open",
  "dispatched",
  "delivered",
  "cancelled",
] as const;

export type BatchStatus = (typeof BATCH_STATUSES)[number];

/**
 * Allowed status transitions — the single source of truth used by the
 * service to reject anything else (e.g. open → delivered, or any change
 * out of a final state).
 */
export const ALLOWED_TRANSITIONS: Record<BatchStatus, readonly BatchStatus[]> = {
  open: ["dispatched", "cancelled"],
  dispatched: ["delivered"],
  delivered: [],
  cancelled: [],
};

/** A batch document as stored in the `batches` collection. */
export interface IBatch {
  _id: Types.ObjectId;
  title: string;
  /** Reference to the crop master data (validated on create/update). */
  cropId: Types.ObjectId;
  /** Snapshot of the crop name at (last) save time — for frontend display. */
  cropName: string;
  /** Snapshot of the crop category — for frontend filters/display. */
  category: CropCategory;
  /** Owner — derived from the authenticated user record, never a body. */
  operatorId: Types.ObjectId;
  /** Owner email — copied from the fresh `user` document at create time. */
  operatorEmail: string;
  /** Snapshot of the operator's display name. */
  operatorName: string;
  /** Snapshot of the operator's farm/group name (registration field). */
  farmName: string;
  district: string;
  totalKg: number;
  /** Server-managed: initialized from totalKg, adjusted by edits/orders. */
  availableKg: number;
  minOrderKg: number;
  pricePerKg: number;
  harvestDate: Date;
  description: string;
  /** Absolute http(s) URL — required by the existing UI. */
  image: string;
  imageAlt: string;
  /** Delivery charge in BDT — required, non-negative (client-provided). */
  deliveryCharge: number;
  status: BatchStatus;
  createdAt: Date;
  updatedAt: Date;
}

/** Payload accepted by create (mirrors the zod schema, post-transform). */
export type BatchCreateInput = {
  title: string;
  cropId: string;
  district: string;
  totalKg: number;
  minOrderKg: number;
  pricePerKg: number;
  harvestDate: Date;
  description: string;
  image: string;
  imageAlt?: string;
  deliveryCharge: number;
};

/** Partial update — server-managed fields are rejected by validation. */
export type BatchUpdateInput = Partial<BatchCreateInput>;
