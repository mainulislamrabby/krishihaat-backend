import type { NextFunction, Request, Response } from "express";
import * as paymentService from "./payment.service.js";
import { paginationSchema, parseOrThrow } from "./payment.validation.js";

/**
 * Payment HTTP handlers — HTTP only.
 * Identity comes from `req.user` (verifyToken + verifyUser set it);
 * the buyer is resolved fresh from the database inside the service.
 */

/** GET /api/payments/my — the authenticated buyer's payment history. */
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
    const result = await paymentService.listBuyerPayments(identity.id, {
      page,
      limit,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
}
