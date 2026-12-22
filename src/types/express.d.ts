import type { AuthenticatedUser } from "./auth.js";

/**
 * Express request augmentation: `req.user` is populated by the auth
 * middlewares in `src/middleware/auth.ts` (`verifyToken` sets the
 * verified identity; the role middlewares add role/verification data
 * read from MongoDB).
 */
declare module "express-serve-static-core" {
  interface Request {
    user?: AuthenticatedUser;
  }
}

export {};
