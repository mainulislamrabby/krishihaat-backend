import { Router } from "express";
import { verifyAdmin, verifyToken } from "../../middleware/auth.js";
import {
  getAdminStats,
  listAdminBatches,
  listAdminPayments,
  listAdminUsers,
  setOperatorVerification,
} from "./admin.controller.js";

/**
 * Admin dashboard endpoints (Task 19).
 * Every route requires a verified JWT (`verifyToken`) and the fresh DB role
 * `admin` (`verifyAdmin`); client-supplied roles/emails are never trusted.
 */
const router = Router();

router.get("/stats", verifyToken, verifyAdmin, getAdminStats);
router.get("/users", verifyToken, verifyAdmin, listAdminUsers);
router.patch("/users/:id/verify", verifyToken, verifyAdmin, setOperatorVerification);
router.get("/batches", verifyToken, verifyAdmin, listAdminBatches);
router.get("/payments", verifyToken, verifyAdmin, listAdminPayments);

export default router;
