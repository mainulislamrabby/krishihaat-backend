import type { NextFunction, Request, Response } from "express";
import { paginationSchema, parseOrThrow } from "./payment.validation.js";
import { Payment } from "./payment.model.js";
import { getDb, ObjectId } from "../../db.js";

/**
 * Payment HTTP handlers �?" HTTP only.
 * Identity comes from `req.user` (verifyToken + verifyUser set it);
 * the buyer is resolved fresh from the database inside the service.
 */

/** GET /api/payments/my �?" the authenticated buyer's payment history. */
export async function listMyPayments(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const identity = req.user;
    if (!identity) {
      res
        .status(401)
        .json({ error: "UNAUTHORIZED", message: "Authentication required." });
      return;
    }
    const { page, limit } = parseOrThrow(paginationSchema, req.query);
    const filter = { buyerEmail: identity.email };
    const skip = (page - 1) * limit;
    const [payments, total] = await Promise.all([
      Payment.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Payment.countDocuments(filter),
    ]);
    res.json({
      payments,
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    next(err);
  }
}
