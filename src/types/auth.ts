/**
 * Authenticated identity attached to `req.user` by the auth middlewares
 * (see `src/middleware/auth.ts`).
 *
 * - `id` / `email` come from the *verified* Better Auth JWT (`sub` and
 *   the `email` claim) — never from a request body, query or URL.
 * - `role` / `isVerified` / `name` / `district` are filled in by the
 *   role middlewares from the Better Auth `user` collection in MongoDB,
 *   because roles and verification status must never be trusted from a
 *   token alone.
 */
export type AuthenticatedUser = {
  id: string;
  email: string;
  name?: string;
  role?: "user" | "operator" | "admin";
  district?: string;
  isVerified?: boolean;
};
