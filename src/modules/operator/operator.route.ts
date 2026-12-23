import { Router } from "express";
import { verifyOperator, verifyToken } from "../../middleware/auth.js";
import { getOperatorStats } from "./operator.controller.js";

const router = Router();

// GET /api/operator/stats - authenticated operator only (JWT + verifyOperator)
router.get("/stats", verifyToken, verifyOperator(), getOperatorStats);

export default router;
