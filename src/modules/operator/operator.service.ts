import { getDb, idToMongoId, ObjectId } from "../../db.js";
import { HttpError } from "../../errors.js";

/**
 * Operator dashboard stats (Task 18).
 *
 * Ownership is derived from the authenticated user record (fresh DB lookup by
 * the verified JWT subject). The operator email is NEVER accepted from client.
 *
 * Revenue/Kg-sold use the existing Order data contract (orders collection).
 * Payment module (Task 14) is deferred, so real paid orders may not exist yet;
 * we compute from actual paid orders only (paymentStatus === "paid") and return
 * an honest note. No fake Payment records or fabricated revenue.
 */

type OperatorProfile = { id: string; email: string };

async function loadOperatorProfile(operatorId: string): Promise<OperatorProfile> {
  const filter = { _id: idToMongoId(operatorId) } as { _id: ObjectId };
  const doc = await getDb().collection("user").findOne(filter);
  const email = typeof doc?.email === "string" ? doc.email : "";
  if (!doc || !email) {
    throw new HttpError(401, "UNAUTHORIZED", "Your account no longer exists.");
  }
  return { id: operatorId, email };
}

export async function getOperatorStats(operatorAuthId: string) {
  const operator = await loadOperatorProfile(operatorAuthId);
  const db = getDb();

  // Total batches + open batches for this operator (MongoDB aggregation).
  const batchAgg = await db
    .collection("batches")
    .aggregate<{ _id: null; totalBatches: number; openBatches: number }>([
      { $match: { operatorEmail: operator.email } },
      {
        $group: {
          _id: null,
          totalBatches: { $sum: 1 },
          openBatches: {
            $sum: { $cond: [{ $eq: ["$status", "open"] }, 1, 0] },
          },
        },
      },
    ])
    .toArray();

  const batchStats = batchAgg[0] ?? { totalBatches: 0, openBatches: 0 };

  // Kg sold + revenue from VALID paid orders for this operator only.
  // "Successfully paid" => paymentStatus paid. Excludes unpaid/failed/cancelled/refund_pending.
  // Payment integration is deferred (Task 14), so this will honestly be 0 until real paid orders exist.
  const paidAgg = await db
    .collection("orders")
    .aggregate<{ _id: null; totalKgSold: number; totalRevenue: number; paidOrderCount: number }>([
      {
        $match: {
          operatorEmail: operator.email,
          paymentStatus: "paid",
          status: { $nin: ["cancelled", "failed"] },
        },
      },
      {
        $group: {
          _id: null,
          totalKgSold: { $sum: "$quantityKg" },
          totalRevenue: { $sum: "$totalAmount" },
          paidOrderCount: { $sum: 1 },
        },
      },
    ])
    .toArray();

  const paid = paidAgg[0] ?? { totalKgSold: 0, totalRevenue: 0, paidOrderCount: 0 };

  return {
    totalBatches: Number(batchStats.totalBatches) || 0,
    openBatches: Number(batchStats.openBatches) || 0,
    totalKgSold: Number(paid.totalKgSold) || 0,
    totalRevenueBdt: Number(paid.totalRevenue) || 0,
    // Honest contract note for deferred payment integration.
    revenueBasis: "paid_orders_only",
    paymentIntegrationPending: true,
    paidOrderCount: Number(paid.paidOrderCount) || 0,
  };
}
