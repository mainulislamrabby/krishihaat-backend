import { Router } from "express";
import type { Request, Response } from "express";
import { verifyToken, verifyUser } from "../../middleware/auth.js";
import { listMyPayments } from "./payment.controller.js";

/**
 * Payment endpoints (Task 14, Step 2 and Step 3).
 *
 * Buyer (role: user) only:
 *   GET /api/payments/my — list the authenticated buyer's payment records
 *
 * Step 3 adds minimal placeholder callback endpoints. They only
 * acknowledge receipt; callback processing (validation, order
 * confirmation, inventory deduction) is implemented in a later step.
 *
 * Identity is derived from the verified JWT (middleware) — never from
 * query parameters or request bodies.
 */
const router = Router();

router.get("/my", verifyToken, verifyUser, listMyPayments);

// Minimal callback placeholders (registered so the SDK callback URLs
// are real backend endpoints). They do not process anything.
function callbackPlaceholder(name: string) {
  return (_req: Request, res: Response): void => {
    res.status(200).json({ received: true, callback: name });
  };
}

router.post("/callback/success", callbackPlaceholder("success"));
router.post("/callback/fail", callbackPlaceholder("fail"));
router.post("/callback/cancel", callbackPlaceholder("cancel"));
router.post("/callback/ipn", callbackPlaceholder("ipn"));

export default router;
