import { getDb, idToMongoId, ObjectId } from "../../db.js";
import { HttpError } from "../../errors.js";

/**
 * Operator dashboard stats (Task 18, revenue basis updated in Task 14 Step 5).
 *
 * Ownership is derived from the authenticated user record (fresh DB lookup by
 * the verified JWT subject). The operator email is NEVER accepted from client.
 *
 * Revenue comes ONLY from this operator's actual `VALID` Payment records —
 * order totals are never counted as revenue, and FAILED/CANCELLED payments
 * are excluded, so revenue can never be double counted. Kg-sold still comes
 * from paid orders (a quantity, not an amount).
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

  // Does the payments collection exist yet? (Aggregating a missing
  // collection returns no rows, but the flag must stay honest.)
  const paymentsCollection = await db
    .listCollections({ name: "payments" }, { nameOnly: true })
    .toArray();
  const paymentsExist = paymentsCollection.length > 0;

  // Revenue from REAL payment records only: `status === "VALID"` for this
  // operator. Order totals are deliberately NOT summed here.
  const revenueAgg = paymentsExist
    ? await db
        .collection("payments")
        .aggregate<{ _id: null; totalRevenue: number; validPaymentCount: number }>([
          { $match: { operatorEmail: operator.email, status: "VALID" } },
          {
            $group: {
              _id: null,
              totalRevenue: { $sum: { $ifNull: ["$amount", 0] } },
              validPaymentCount: { $sum: 1 },
            },
          },
        ])
        .toArray()
    : [];
  const revenue = revenueAgg[0] ?? { totalRevenue: 0, validPaymentCount: 0 };

  // Kg sold + paid order count from paid orders (quantity/count only —
  // this is where an order total used to leak into revenue; it no longer
  // does). Excludes unpaid/failed/cancelled/refund_pending orders.
  const paidAgg = await db
    .collection("orders")
    .aggregate<{ _id: null; totalKgSold: number; paidOrderCount: number }>([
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
          paidOrderCount: { $sum: 1 },
        },
      },
    ])
    .toArray();

  const paid = paidAgg[0] ?? { totalKgSold: 0, paidOrderCount: 0 };

  return {
    totalBatches: Number(batchStats.totalBatches) || 0,
    openBatches: Number(batchStats.openBatches) || 0,
    totalKgSold: Number(paid.totalKgSold) || 0,
    totalRevenueBdt: Number(revenue.totalRevenue) || 0,
    validPaymentCount: Number(revenue.validPaymentCount) || 0,
    revenueBasis: "valid_payments_only",
    paymentIntegrationPending: !paymentsExist,
    paidOrderCount: Number(paid.paidOrderCount) || 0,
  };
}
