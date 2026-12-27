import { Router } from "express";
import { verifyOperator, verifyToken } from "../../middleware/auth.js";
import {
  changeMyBatchStatus,
  createBatch,
  deleteMyBatch,
  getMyBatch,
  getPublicBatch,
  getPublicBatches,
  getPublicBatchOptions,
  listMyBatches,
  updateMyBatch,
} from "./batch.controller.js";

/**
 * Harvest batch endpoints (see assignment table).
 *
 * - Public:    GET    /api/batches                (open batches only)
 *              GET    /api/batches/:id            (open batches only)
 * - Operator:  GET    /api/batches/operator/my-batches
 *              GET    /api/batches/operator/my-batches/:id
 *              POST   /api/batches                (verified operators)
 *              PATCH  /api/batches/operator/my-batches/:id        (verified)
 *              DELETE /api/batches/operator/my-batches/:id        (verified)
 *              PATCH  /api/batches/operator/my-batches/:id/status (verified)
 *
 * Middleware (Task 10, unchanged):
 * - reads  → verifyToken → verifyOperator()
 * - writes → verifyToken → verifyOperator({ requireVerified: true })
 *   so an unverified operator gets 403 FORBIDDEN on create/edit/delete/
 *   status changes. Ownership is enforced per-request in the service by
 *   filtering on the authenticated user id.
 *
 * Static routes are registered before the parameterized `GET /:id`.
 */
const router = Router();

// Public reads. Static /options comes before parameterized /:id.
router.get("/", getPublicBatches);
router.get("/options", getPublicBatchOptions);

// Operator reads (own batches only).
router.get(
  "/operator/my-batches",
  verifyToken,
  verifyOperator(),
  listMyBatches,
);
router.get(
  "/operator/my-batches/:id",
  verifyToken,
  verifyOperator(),
  getMyBatch,
);

// Operator writes — verified operators only.
router.post("/", verifyToken, verifyOperator({ requireVerified: true }), createBatch);
router.patch(
  "/operator/my-batches/:id",
  verifyToken,
  verifyOperator({ requireVerified: true }),
  updateMyBatch,
);
router.delete(
  "/operator/my-batches/:id",
  verifyToken,
  verifyOperator({ requireVerified: true }),
  deleteMyBatch,
);
router.patch(
  "/operator/my-batches/:id/status",
  verifyToken,
  verifyOperator({ requireVerified: true }),
  changeMyBatchStatus,
);

// Public single-batch read LAST so it can never shadow operator routes.
router.get("/:id", getPublicBatch);

export default router;
