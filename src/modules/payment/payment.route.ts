import { Router } from "express";
import { verifyToken, verifyUser } from "../../middleware/auth.js";
import { listMyPayments } from "./payment.controller.js";

/**
 * Payment endpoints (Task 14, Step 2).
 *
 * Buyer (role: user) only:
 *   GET /api/payments/my — list the authenticated buyer's payment records
 *
 * Identity is derived from the verified JWT (middleware) — never from
 * query parameters or request bodies.
 */
const router = Router();

router.get("/my", verifyToken, verifyUser, listMyPayments);

export default router;
