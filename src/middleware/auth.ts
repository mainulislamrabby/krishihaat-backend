import "dotenv/config";
import type { NextFunction, Request, Response } from "express";
import { verifyJWT, type Jwk } from "better-auth/plugins/jwt";
import {
  runWithEndpointContext,
  type AuthEndpointContext,
} from "@better-auth/core/context";
import { getDb, idToMongoId, type ObjectId } from "../db.js";
import type { AuthenticatedUser } from "../types/auth.js";

/**
 * JWT authentication + role middlewares for the Express API.
 *
 * Verification uses the **official Better Auth JWT plugin function**
 * `verifyJWT` from `better-auth/plugins/jwt` — the exact same code the
 * plugin runs internally (JWKS `kid` lookup, signature, `iss`/`aud` and
 * `exp` checks via `jose`). Better Auth's `verifyJWT` expects to run
 * inside one of its request contexts, so we provide the minimal context
 * it reads (the base URL and a silent logger) through the official
 * `runWithEndpointContext` helper, plus the plugin's documented
 * `adapter.getJwks` option to supply the public keys straight from the
 * shared `jwks` collection (written by the frontend's JWT plugin).
 *
 * Secrets never leave the server: only public key material is read here,
 * and no token material or key material is logged or returned.
 */

/** Origin of the Better Auth base URL — must match what signs the tokens. */
const authUrl = (process.env.BETTER_AUTH_URL ?? "").trim();
if (!authUrl) {
  throw new Error(
    "BETTER_AUTH_URL is not set. Add it to the backend .env file (e.g. http://localhost:3000).",
  );
}
const AUTH_ORIGIN = new URL(authUrl).origin;

/** Logger that discards everything — never log tokens or key material. */
const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
};

/**
 * Read the JWKS rows the frontend's JWT plugin stores in MongoDB.
 * This is the plugin's documented `adapter.getJwks` override — same
 * collection, same shape, no second key store.
 */
async function readJwks(): Promise<Jwk[]> {
  const rows = await getDb().collection("jwks").find({}).toArray();
  return rows.map((row) => {
    const jwk: Jwk = {
      id: String(row._id),
      publicKey: String(row.publicKey),
      privateKey: String(row.privateKey),
      createdAt:
        row.createdAt instanceof Date ? row.createdAt : new Date(String(row.createdAt)),
    };
    if (row.expiresAt) {
      jwk.expiresAt =
        row.expiresAt instanceof Date ? row.expiresAt : new Date(String(row.expiresAt));
    }
    if (typeof row.alg === "string") jwk.alg = row.alg as Jwk["alg"];
    if (typeof row.crv === "string") jwk.crv = row.crv as Jwk["crv"];
    return jwk;
  });
}

/**
 * Verify a JWT with Better Auth's official `verifyJWT`.
 * Returns the payload when valid, `null` when the token is missing a
 * `kid`, has an unknown/invalid signature, a wrong issuer/audience or an
 * expired `exp`.
 */
async function verifyBetterAuthToken(token: string) {
  const endpointContext = {
    context: {
      options: { baseURL: AUTH_ORIGIN },
      logger: silentLogger,
    },
  } as unknown as AuthEndpointContext;

  return runWithEndpointContext(endpointContext, () =>
    verifyJWT(token, {
      jwt: { issuer: AUTH_ORIGIN, audience: AUTH_ORIGIN },
      adapter: { getJwks: readJwks },
    }),
  );
}

/** Consistent JSON error responses — no internals, no token details. */
function fail(
  res: Response,
  status: number,
  error: "UNAUTHORIZED" | "FORBIDDEN" | "INTERNAL_ERROR",
  message: string,
  code?: "TOKEN_REQUIRED" | "TOKEN_INVALID",
): void {
  res.status(status).json(code ? { error, code, message } : { error, message });
}

const AUTH_REQUIRED_MESSAGE = "Authentication required.";
const AUTH_INVALID_MESSAGE =
  "Your session is invalid or has expired. Please log in again.";

/**
 * Diagnostic only: inspect UNVERIFIED JWT claims to warn about a frontend /
 * backend BETTER_AUTH_URL (issuer/audience) mismatch. Claims are never
 * trusted for authorization; verifyJWT still enforces signature and claims.
 * No token, secret or env value is logged.
 */
function warnIfOriginMismatch(token: string): void {
  try {
    const part = token.split(".")[1];
    if (!part) return;
    const payload = JSON.parse(
      Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    ) as { iss?: unknown; aud?: unknown };
    if (
      (typeof payload.iss === "string" && payload.iss !== AUTH_ORIGIN) ||
      (typeof payload.aud === "string" && payload.aud !== AUTH_ORIGIN)
    ) {
      console.warn(
        "[auth] A JWT was rejected with an issuer/audience that does not match " +
          "the backend BETTER_AUTH_URL. Ensure frontend and backend use the same BETTER_AUTH_URL.",
      );
    }
  } catch {
    // Ignore malformed payloads — verification failure is reported below.
  }
}

/**
 * `verifyToken` — reads `Authorization: Bearer <jwt>`, verifies it with
 * Better Auth's official mechanism and attaches the verified identity
 * (`id` from `sub`, `email` from the token's `email` claim) to
 * `req.user`. The identity is NEVER taken from a body, query or URL.
 *
 * Responds 401 for a missing header, a malformed header, an unknown
 * key, a bad signature, wrong issuer/audience or an expired token.
 */
export async function verifyToken(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const header = req.headers.authorization;
    if (typeof header !== "string") {
      fail(res, 401, "UNAUTHORIZED", AUTH_REQUIRED_MESSAGE, "TOKEN_REQUIRED");
      return;
    }
    const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
    if (!match?.[1]) {
      fail(res, 401, "UNAUTHORIZED", AUTH_REQUIRED_MESSAGE, "TOKEN_REQUIRED");
      return;
    }

    const payload = await verifyBetterAuthToken(match[1]);
    if (
      !payload ||
      typeof payload.sub !== "string" ||
      typeof payload.email !== "string"
    ) {
      warnIfOriginMismatch(match[1]);
      fail(res, 401, "UNAUTHORIZED", AUTH_INVALID_MESSAGE, "TOKEN_INVALID");
      return;
    }

    req.user = { id: payload.sub, email: payload.email };
    next();
  } catch {
    // Never expose verification internals.
    fail(res, 401, "UNAUTHORIZED", AUTH_INVALID_MESSAGE, "TOKEN_INVALID");
  }
}

/** Shape of a Better Auth `user` document (only the fields we read). */
type DbUserDoc = {
  name?: unknown;
  email?: unknown;
  role?: unknown;
  district?: unknown;
  isVerified?: unknown;
};

/**
 * Look up the CURRENT user record in Better Auth's `user` collection
 * (the app's only users collection) by the token's subject.
 */
export async function findDbUser(id: string): Promise<DbUserDoc | null> {
  // `_id` is an ObjectId for Better Auth-generated ids (24-hex `sub`),
  // or the raw string for any other shape — both query forms are valid
  // at runtime, so the filter is cast to the driver's ObjectId form.
  const filter = { _id: idToMongoId(id) } as { _id: ObjectId };
  const doc = await getDb().collection("user").findOne(filter);
  return (doc as DbUserDoc | null) ?? null;
}

type Role = "user" | "operator" | "admin";

/**
 * Shared role guard. Runs after `verifyToken`, re-reads role and
 * verification status from MongoDB on every request (the JWT's copies are
 * never trusted) and attaches the fresh values to `req.user`.
 */
async function enforceRole(
  req: Request,
  res: Response,
  next: NextFunction,
  role: Role,
  requireVerified: boolean,
): Promise<void> {
  try {
    const identity = req.user;
    if (!identity) {
      fail(res, 401, "UNAUTHORIZED", AUTH_REQUIRED_MESSAGE);
      return;
    }

    const dbUser = await findDbUser(identity.id);
    if (!dbUser) {
      // Valid token, but the account no longer exists.
      fail(res, 401, "UNAUTHORIZED", "Your account no longer exists.");
      return;
    }

    const actualRole: Role =
      dbUser.role === "operator" || dbUser.role === "admin"
        ? dbUser.role
        : "user";
    if (actualRole !== role) {
      fail(res, 403, "FORBIDDEN", "You do not have permission to access this resource.");
      return;
    }

    const isVerified = dbUser.isVerified === true;
    if (requireVerified && !isVerified) {
      fail(
        res,
        403,
        "FORBIDDEN",
        "A verified operator account is required for this action.",
      );
      return;
    }

    // Fresh database values win over anything the token claimed.
    req.user = {
      ...identity,
      name: typeof dbUser.name === "string" ? dbUser.name : undefined,
      role: actualRole,
      district: typeof dbUser.district === "string" ? dbUser.district : undefined,
      isVerified,
    };
    next();
  } catch {
    fail(res, 500, "INTERNAL_ERROR", "Something went wrong. Please try again.");
  }
}

/** Requires the authenticated user's role to be `user` (403 otherwise). */
export function verifyUser(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  void enforceRole(req, res, next, "user", false);
}

/**
 * Requires role `operator` (403 otherwise).
 *
 * Usage: `verifyOperator()` for general operator routes, or
 * `verifyOperator({ requireVerified: true })` for batch creation and
 * modification — an unverified operator then receives 403.
 */
export function verifyOperator(
  options: { requireVerified?: boolean } = {},
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    void enforceRole(req, res, next, "operator", options.requireVerified === true);
  };
}

/** Requires the authenticated user's role to be `admin` (403 otherwise). */
export function verifyAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  void enforceRole(req, res, next, "admin", false);
}

/** Re-export for routes that need the identity type. */
export type { AuthenticatedUser };
