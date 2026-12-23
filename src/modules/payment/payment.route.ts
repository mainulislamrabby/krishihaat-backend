import { Router } from "express";
import type { Request, Response } from "express";
import { verifyToken, verifyUser } from "../../middleware/auth.js";
import { listMyPayments } from "./payment.controller.js";
import callbackHandlers from "./payment.service.js";

// Callback routes are PUBLIC — no JWT authentication.
// Identity is never taken from query parameters or request body.

const router = Router();

router.post("/callback/success", callbackHandlers.success);
router.post("/callback/fail", callbackHandlers.fail);
router.post("/callback/cancel", callbackHandlers.cancel);
router.post("/callback/ipn", callbackHandlers.ipn);

// Buyer payment history — authenticated.
router.get("/my", verifyToken, verifyUser, listMyPayments);

export default router;
