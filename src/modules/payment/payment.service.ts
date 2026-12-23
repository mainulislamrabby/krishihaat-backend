import { Payment } from "./payment.model.js";
import { getDb, idToMongoId, ObjectId } from "../../db.js";
import { HttpError } from "../../errors.js";

/**
 * Payment business logic (HTTP-free).
 *
 * Buyer payment history only. The buyer identity is ALWAYS the
 * authenticated user (fresh DB record) — never taken from query
 * parameters or request bodies. Only this buyer's payment records
 * are returned; no payment records are created here.
 */

type BuyerProfile = { id: string; email: string };

/** Authoritative buyer profile — read fresh from the `user` collection. */
async function loadBuyerProfile(buyerId: string): Promise<BuyerProfile> {
  const filter = { _id: idToMongoId(buyerId) } as { _id: ObjectId };
  const doc = await getDb().collection("user").findOne(filter);
  const email = typeof doc?.email === "string" ? doc.email : "";
  if (!doc || !email) {
    throw new HttpError(401, "UNAUTHORIZED", "Your account no longer exists.");
  }
  return { id: buyerId, email };
}

/**
 * List the authenticated buyer's payment records.
 * Sorted newest first, paginated with the standard page/limit opts.
 * Response: { payments, total, page, totalPages }.
 */
export async function listBuyerPayments(
  buyerAuthId: string,
  opts: { page: number; limit: number },
) {
  const buyer = await loadBuyerProfile(buyerAuthId);
  const filter = { buyerEmail: buyer.email };
  const skip = (opts.page - 1) * opts.limit;
  const [payments, total] = await Promise.all([
    Payment.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(opts.limit)
      .lean(),
    Payment.countDocuments(filter),
  ]);
  return {
    payments,
    total,
    page: opts.page,
    totalPages: Math.max(1, Math.ceil(total / opts.limit)),
  };
}
