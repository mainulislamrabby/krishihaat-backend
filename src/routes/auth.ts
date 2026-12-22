import { Router, type Request, type Response } from "express";
import {
  findDbUser,
  verifyAdmin,
  verifyOperator,
  verifyToken,
  verifyUser,
} from "../middleware/auth.js";

/**
 * Authentication endpoints.
 *
 * `GET /api/auth/me` — the protected profile endpoint used to verify
 * frontend → backend authentication end to end.
 *
 * `/api/auth/role/*` — lightweight role-probe endpoints that exercise
 * the reusable role middlewares (auth testing only — they contain no
 * business data; crop/batch/order APIs are out of scope for this task).
 */
const router = Router();

function unauthorized(res: Response): void {
  res.status(401).json({
    error: "UNAUTHORIZED",
    message: "Your session is invalid or has expired. Please log in again.",
  });
}

/**
 * GET /api/auth/me
 * Requires: valid Better Auth JWT (verifyToken).
 * Returns: safe profile fields only — name, email, role, district,
 * isVerified. Never password hashes, tokens, secrets or key material.
 */
router.get("/me", verifyToken, async (req: Request, res: Response) => {
  try {
    const identity = req.user;
    if (!identity) {
      unauthorized(res);
      return;
    }

    const dbUser = await findDbUser(identity.id);
    if (!dbUser) {
      unauthorized(res);
      return;
    }

    res.json({
      name: typeof dbUser.name === "string" ? dbUser.name : "",
      email: identity.email,
      role: dbUser.role === "operator" || dbUser.role === "admin" ? dbUser.role : "user",
      district: typeof dbUser.district === "string" ? dbUser.district : "",
      isVerified: dbUser.isVerified === true,
    });
  } catch {
    res.status(500).json({
      error: "INTERNAL_ERROR",
      message: "Something went wrong. Please try again.",
    });
  }
});

/** Shared handler for the role probes. */
function probe(access: string) {
  return (req: Request, res: Response): void => {
    const identity = req.user;
    if (!identity) {
      unauthorized(res);
      return;
    }
    res.json({
      ok: true,
      access,
      user: { email: identity.email, role: identity.role },
    });
  };
}

router.get("/role/user", verifyToken, verifyUser, probe("user"));
router.get("/role/operator", verifyToken, verifyOperator(), probe("operator"));
router.get(
  "/role/operator-verified",
  verifyToken,
  verifyOperator({ requireVerified: true }),
  probe("operator-verified"),
);
router.get("/role/admin", verifyToken, verifyAdmin, probe("admin"));

export default router;
