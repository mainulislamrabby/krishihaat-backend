import { Router } from "express";
import { verifyOperator, verifyToken, verifyUser } from "../../middleware/auth.js";
import {
  createOrder,
  getMyOrder,
  getOperatorOrder,
  listMyOrders,
  listOperatorOrders,
} from "./order.controller.js";

/**
 * Order endpoints (Task 13).
 *
 * Buyer (role: user):
 *   POST  /api/orders                 — create a pending/unpaid order
 *   GET   /api/orders/my-orders       — list own orders
 *   GET   /api/orders/my-orders/:id   — read one own order
 *   GET   /api/orders/my             — alias of /my-orders (assignment)
 *   GET   /api/orders/my/:id         — alias of /my-orders/:id
 *
 * Operator:
 *   GET   /api/orders/operator/my-orders
 *   GET   /api/orders/operator/my-orders/:id
 *
 * Static routes are registered before parameterized ones. Identity is
 * derived from the verified JWT (middleware) — never from body/URL.
 */
const router = Router();

// Buyer routes.
router.post("/", verifyToken, verifyUser, createOrder);
router.get("/my-orders", verifyToken, verifyUser, listMyOrders);
router.get("/my-orders/:id", verifyToken, verifyUser, getMyOrder);
// Assignment-required aliases (same handlers; existing routes preserved).
router.get("/my", verifyToken, verifyUser, listMyOrders);
router.get("/my/:id", verifyToken, verifyUser, getMyOrder);

// Operator routes (orders for this operator's own batches only).
router.get(
  "/operator/my-orders",
  verifyToken,
  verifyOperator(),
  listOperatorOrders,
);
router.get(
  "/operator/my-orders/:id",
  verifyToken,
  verifyOperator(),
  getOperatorOrder,
);

export default router;
