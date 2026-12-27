import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import {
  verifyAdmin,
  verifyOperator,
  verifyToken,
  verifyUser,
} from "../middleware/auth.js";
import { getDb, idToMongoId, type ObjectId } from "../db.js";
import { HttpError } from "../errors.js";

/**
 * Authentication endpoints.
 *
 * `GET /api/auth/me`  — protected profile read (safe fields only).
 * `PATCH /api/auth/me`— protected profile update (strict allowlist; JWT only).
 * `/api/auth/role/*`  — lightweight role-probe endpoints that exercise
 *                       the reusable role middlewares.
 *
 * The Better Auth `user` collection remains the single source of truth.
 * Identity is always derived from the verified JWT subject (`req.user.id`).
 */
const router = Router();

function unauthorized(res: Response): void {
  res.status(401).json({
    error: "UNAUTHORIZED",
    message: "Your session is invalid or has expired. Please log in again.",
  });
}

/** Safe profile DTO — never includes password hashes or auth/token fields. */
function toSafeProfile(doc: Record<string, any>) {
  return {
    name: typeof doc.name === "string" ? doc.name : "",
    email: typeof doc.email === "string" ? doc.email : "",
    image: typeof doc.image === "string" ? doc.image : null,
    role:
      doc.role === "operator" || doc.role === "admin" ? doc.role : "user",
    phone: typeof doc.phone === "string" ? doc.phone : "",
    district: typeof doc.district === "string" ? doc.district : "",
    address: typeof doc.address === "string" ? doc.address : "",
    farmName: typeof doc.farmName === "string" ? doc.farmName : "",
    isVerified: doc.isVerified === true,
  };
}

/** Load the current Better Auth user by verified JWT subject. */
async function loadCurrentUser(req: Request): Promise<Record<string, any>> {
  const identity = req.user;
  if (!identity) {
    throw new HttpError(
      401,
      "UNAUTHORIZED",
      "Your session is invalid or has expired. Please log in again.",
    );
  }
  const filter = { _id: idToMongoId(identity.id) } as { _id: ObjectId };
  const doc = await getDb().collection("user").findOne(filter);
  if (!doc) {
    throw new HttpError(401, "UNAUTHORIZED", "Your account no longer exists.");
  }
  return doc as Record<string, any>;
}

/** Reject MongoDB operator keys ($set, dotted paths) before validation. */
function assertNoMongoOperators(body: unknown): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  for (const key of Object.keys(body as Record<string, unknown>)) {
    if (key.startsWith("$") || key.includes(".")) {
      throw new HttpError(
        400,
        "INVALID_INPUT",
        `Field "${key}" is not allowed.`,
      );
    }
  }
}

/** Strict allowlist for editable profile fields. */
const profilePatchSchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(1, { message: "Name cannot be empty." })
      .max(120, { message: "Name must be 120 characters or fewer." })
      .optional(),
    image: z
      .union([z.url({ message: "Image must be a valid URL." }), z.literal("")])
      .refine((value) => value === "" || /^https?:\/\//i.test(value), {
        message: "Image must be an http(s) URL or empty.",
      })
      .optional(),
    phone: z
      .string()
      .trim()
      .max(30, { message: "Phone must be 30 characters or fewer." })
      .optional(),
    district: z
      .string()
      .trim()
      .max(80, { message: "District must be 80 characters or fewer." })
      .optional(),
    address: z
      .string()
      .trim()
      .max(300, { message: "Address must be 300 characters or fewer." })
      .optional(),
    farmName: z
      .string()
      .trim()
      .max(120, { message: "Farm name must be 120 characters or fewer." })
      .optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "Provide at least one field to update.",
  });

/**
 * GET /api/auth/me
 * Requires: valid Better Auth JWT (verifyToken).
 * Returns safe profile fields only — never password hashes, tokens or secrets.
 */
router.get("/me", verifyToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(toSafeProfile(await loadCurrentUser(req)));
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/auth/me
 * Updates only the verified JWT's own user document. Identity can never be
 * supplied by the request body, query or URL. Protected fields (email, role,
 * isVerified, password, auth fields) and unknown keys are rejected.
 */
router.patch("/me", verifyToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const current = await loadCurrentUser(req);
    assertNoMongoOperators(req.body);
    const result = profilePatchSchema.safeParse(req.body);
    if (!result.success) {
      throw new HttpError(
        400,
        "INVALID_INPUT",
        result.error.issues[0]?.message ?? "Invalid input provided.",
      );
    }
    const patch = result.data;
    if (patch.farmName !== undefined && current.role !== "operator") {
      throw new HttpError(
        403,
        "FORBIDDEN",
        "Only operators can update farm name.",
      );
    }

    const updateFilter = { _id: idToMongoId(req.user!.id) } as {
      _id: ObjectId;
    };
    const updated = await getDb()
      .collection("user")
      .findOneAndUpdate(updateFilter, { $set: patch }, { returnDocument: "after" });
    if (!updated) {
      throw new HttpError(401, "UNAUTHORIZED", "Your account no longer exists.");
    }
    res.json(toSafeProfile(updated));
  } catch (err) {
    next(err);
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
