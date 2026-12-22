import { Router } from "express";
import { verifyAdmin, verifyToken } from "../../middleware/auth.js";
import {
  createCrop,
  deleteCrop,
  getAdminCrops,
  getPublicCrops,
  updateCrop,
} from "./crop.controller.js";

/**
 * Crop endpoints.
 *
 * - Public: GET    /api/crops           (active crops only, no auth)
 * - Admin:  GET    /api/crops/admin     (all crops + pagination)
 *          POST    /api/crops
 *          PATCH   /api/crops/:id
 *          DELETE  /api/crops/:id
 *
 * Every admin route runs the Task 10 middleware chain:
 * verifyToken → verifyAdmin.
 */
const router = Router();

// Public — must work without a session or token.
router.get("/", getPublicCrops);

// Admin-only — verifyToken → verifyAdmin on every route.
router.get("/admin", verifyToken, verifyAdmin, getAdminCrops);
router.post("/", verifyToken, verifyAdmin, createCrop);
router.patch("/:id", verifyToken, verifyAdmin, updateCrop);
router.delete("/:id", verifyToken, verifyAdmin, deleteCrop);

export default router;
