import type { Types } from "mongoose";

/**
 * Order types for the KrishiHaat pre-order flow.
 *
 * An order is placed by an authenticated buyer (role: "user") against an
 * open harvest batch. Money/state transitions (paid/confirmed, inventory
 * deduction, refunds) belong to the future Payment/Order-management
 * modules — this module only CREATES pending/unpaid orders and READS
 * them for the owning buyer or operator.
 *
 * Identity and snapshots are ALWAYS server-derived:
 * - buyerName/buyerEmail come from the authenticated user record
 * - batch/operator/pricing snapshots come from the live Batch document
 * - status/paymentStatus/tranId/totalAmount are server-set
 */

export const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "dispatched",
  "delivered",
  "failed",
  "cancelled",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = ["unpaid", "paid", "refund_pending"] as const;

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** An order document as stored in the `orders` collection. */
export interface IOrder {
  _id: Types.ObjectId;
  batchId: Types.ObjectId;

  /** Batch/operator snapshots — copied from the Batch at order time. */
  batchTitle: string;
  cropName: string;
  image: string;
  harvestDate: Date;
  operatorEmail: string;
  farmName: string;

  /** Buyer identity — copied from the authenticated user record. */
  buyerName: string;
  buyerEmail: string;
  buyerPhone: string;
  deliveryAddress: string;
  deliveryDistrict: string;

  /** Quantity (whole kg) and server-calculated pricing snapshot. */
  quantityKg: number;
  pricePerKg: number;
  deliveryCharge: number;
  totalAmount: number;

  status: OrderStatus;
  paymentStatus: PaymentStatus;
  /** Server-generated unique transaction/reference id. */
  tranId: string;

  createdAt: Date;
}

/**
 * The ONLY fields a buyer may submit. Everything else is rejected as
 * server-managed and derived on the server.
 */
export type OrderCreateInput = {
  batchId: string;
  quantityKg: number;
  buyerPhone: string;
  deliveryAddress: string;
  deliveryDistrict: string;
};
