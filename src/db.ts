import "dotenv/config";
import { MongoClient, ObjectId, type Db } from "mongodb";
import mongoose from "mongoose";

/**
 * Shared MongoDB access for the Express backend.
 *
 * Uses the SAME connection string and the SAME database (`krishihaat`) as
 * the Next.js frontend's Better Auth instance — Better Auth's `user`
 * collection IS the application's users collection. This module only ever
 * *reads* those collections (role / verification checks); it creates no
 * second users store.
 *
 * Two access paths share this one database:
 *  - the raw driver (`getDb()`) for auth reads and cross-collection
 *    reference checks;
 *  - Mongoose (`connectMongoose()`) for the feature-module models
 *    (crop module), connected with an explicit `dbName` because the
 *    connection string carries no database path.
 */

const MONGO_URL = process.env.MONGO_URL;
if (!MONGO_URL) {
  throw new Error("MONGO_URL is not set. Add it to the backend .env file.");
}

/**
 * Database name — must match the frontend's `client.db(...)` call.
 * Defaults to `krishihaat`; `MONGO_DB_NAME` overrides it (used by the
 * test suites to target the isolated `krishihaat_test` database —
 * production code never sets it).
 */
const DB_NAME = process.env.MONGO_DB_NAME ?? "krishihaat";

let client: MongoClient | null = null;

/** Lazily created shared client + database handle. */
export function getClient(): MongoClient {
  if (!client) {
    client = new MongoClient(MONGO_URL as string);
  }
  return client;
}

export function getDb(): Db {
  return getClient().db(DB_NAME);
}

/** Close the shared connection (used on shutdown / in tests). */
export async function closeDb(): Promise<void> {
  if (client) {
    await client.close();
    client = null;
  }
}

/**
 * Connect Mongoose to the SAME database (used by the feature-module
 * models, e.g. the crop module). Called once at server startup and by
 * the seed script.
 */
export async function connectMongoose(): Promise<void> {
  // `MONGO_URL` was verified non-empty at module load (same pattern as
  // getClient() above — captured variables inside hoisted functions keep
  // their declared type).
  await mongoose.connect(MONGO_URL as string, { dbName: DB_NAME });
}

/** Disconnect Mongoose (seed script / graceful shutdown). */
export async function closeMongoose(): Promise<void> {
  await mongoose.disconnect();
}

/**
 * Better Auth's MongoDB adapter stores `_id` as an ObjectId while exposing
 * its string form as `id` (which is what JWTs carry as `sub`). This
 * converts a token subject into the right `_id` query value.
 */
export function idToMongoId(id: string): string | ObjectId {
  return /^[0-9a-f]{24}$/i.test(id) ? new ObjectId(id) : id;
}

export { ObjectId };
