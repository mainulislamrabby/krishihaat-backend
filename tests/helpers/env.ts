/**
 * Test environment bootstrap — MUST be imported before any application
 * module (it is the first import in every test file / the harness).
 *
 * Responsibilities:
 *  - pin the database to the isolated `krishihaat_test` database;
 *  - FAIL FAST if the resolved database name is the production
 *    `krishihaat` database (explicit `MONGO_DB_NAME=krishihaat` in the
 *    environment is rejected before anything connects);
 *  - install test-only SSLCommerz credentials (never real secrets).
 *
 * `dotenv` (loaded later by `src/db.ts`) never overrides variables
 * that are already set, so values pinned here win over `.env`.
 */

const PRODUCTION_DB = "krishihaat";
const TEST_DB = "krishihaat_test";

const requested = process.env.MONGO_DB_NAME;
if (requested === PRODUCTION_DB) {
  throw new Error(
    "[test-env] Refusing to run: MONGO_DB_NAME resolves to the " +
      "production database. Tests must use the isolated " +
      TEST_DB + " database.",
  );
}
process.env.MONGO_DB_NAME = TEST_DB;
process.env.NODE_ENV = "test";

process.env.SSL_COMMERZ_STORE_ID = "testbox";
process.env.SSL_COMMERZ_STORE_PASSWORD = "test-only-store-password-for-tests";
process.env.SSL_COMMERZ_STORE_IS_LIVE = "false";
process.env.SSL_COMMERZ_CALLBACK_BASE_URL =
  process.env.SSL_COMMERZ_CALLBACK_BASE_URL || "http://localhost:5000";
process.env.FRONTEND_BASE_URL = "http://localhost:3000";
process.env.CORS_ORIGIN = "http://localhost:3000";
process.env.BETTER_AUTH_URL = "http://localhost:3000";

export const TEST_STORE_ID = process.env.SSL_COMMERZ_STORE_ID;
export const TEST_STORE_PASSWORD = process.env.SSL_COMMERZ_STORE_PASSWORD;
export const TEST_DB_NAME = TEST_DB;
export const PRODUCTION_DB_NAME = PRODUCTION_DB;
