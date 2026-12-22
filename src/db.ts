import "dotenv/config";
import { MongoClient, ObjectId, type Db } from "mongodb";

/**
 * Shared MongoDB access for the Express backend.
 *
 * Uses the SAME connection string and the SAME database (`krishihaat`) as
 * the Next.js frontend's Better Auth instance — Better Auth's `user`
 * collection IS the application's users collection. This module only ever
 * *reads* those collections (role / verification checks); it creates no
 * collections of its own and no Mongoose models.
 */

const MONGO_URL = process.env.MONGO_URL;
if (!MONGO_URL) {
  throw new Error("MONGO_URL is not set. Add it to the backend .env file.");
}

/** Database name — must match the frontend's `client.db(...)` call. */
const DB_NAME = "krishihaat";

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
 * Better Auth's MongoDB adapter stores `_id` as an ObjectId while exposing
 * its string form as `id` (which is what JWTs carry as `sub`). This
 * converts a token subject into the right `_id` query value.
 */
export function idToMongoId(id: string): string | ObjectId {
  return /^[0-9a-f]{24}$/i.test(id) ? new ObjectId(id) : id;
}

export { ObjectId };
