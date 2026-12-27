import "./helpers/env.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ObjectId } from "mongodb";
import { SignJWT, generateKeyPair, exportJWK } from "jose";
import { normalizeError } from "../src/errors.js";

/**
 * Profile API tests (GET/PATCH /api/auth/me).
 *
 * Boots the REAL auth router with verifyToken and server.ts's error mapping.
 * Uses synthetic EdDSA JWTs and JWKS rows in the isolated `krishihaat_test`
 * database (asserted in before()). All inserted docs carry a unique run tag
 * and are deleted by tag in after(). No production data or real accounts.
 */

const TEST_DB_NAME = "krishihaat_test";
const AUTH_ORIGIN = "http://localhost:3000"; // pinned by helpers/env.ts
const TAG = `profile${Date.now()}`;

const SAFE_FIELDS = [
  "address",
  "district",
  "email",
  "farmName",
  "image",
  "isVerified",
  "name",
  "phone",
  "role",
];

let server: any = null;
let baseUrl = "";
let dbMod: any = null;
let keyPair: any = null;
let kid = "";

const buyer = {
  id: new ObjectId(),
  email: `profile-buyer-${TAG}@example.test`,
  role: "user",
};
const operator = {
  id: new ObjectId(),
  email: `profile-operator-${TAG}@example.test`,
  role: "operator",
};
const otherUser = {
  id: new ObjectId(),
  email: `profile-other-${TAG}@example.test`,
  role: "user",
};
const adminUser = {
  id: new ObjectId(),
  email: `profile-admin-${TAG}@example.test`,
  role: "admin",
};
const deletedUser = {
  id: new ObjectId(),
  email: `profile-deleted-${TAG}@example.test`,
  role: "user",
};

function makeUser(user: { id: ObjectId; email: string; role: string }) {
  return {
    _id: user.id,
    name: "Initial Name",
    email: user.email,
    image: null,
    role: user.role,
    phone: "01700000000",
    district: "Rajshahi",
    address: "Initial Address",
    farmName: user.role === "operator" ? "Initial Farm" : "",
    isVerified: user.role === "operator",
    password: "hashed-secret-never-returned",
    createdAt: new Date(),
    updatedAt: new Date(),
    authProfileTag: TAG,
  };
}

async function mintToken(user: { id: ObjectId; email: string }): Promise<string> {
  return new SignJWT({
    email: user.email,
    role: "user",
    isVerified: false,
  })
    .setProtectedHeader({ alg: "EdDSA", kid })
    .setSubject(user.id.toHexString())
    .setIssuer(AUTH_ORIGIN)
    .setAudience(AUTH_ORIGIN)
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(keyPair.privateKey);
}

async function request(
  method: "GET" | "PATCH",
  opts: { token?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}/api/auth/me`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const body: any = await res.json();
  return { status: res.status, body };
}

before(async () => {
  dbMod = await import("../src/db.js");
  const client = dbMod.getClient();
  await client.connect();
  assert.equal(
    dbMod.getDb().databaseName,
    TEST_DB_NAME,
    "Profile tests must run against krishihaat_test only",
  );
  await dbMod.connectMongoose();
  const db = dbMod.getDb();

  for (const name of ["user", "jwks"]) {
    await db.collection(name).deleteMany({ authProfileTag: TAG });
  }

  keyPair = await generateKeyPair("EdDSA", {
    crv: "Ed25519",
    extractable: true,
  });
  kid = new ObjectId().toHexString();
  const publicJwk = await exportJWK(keyPair.publicKey);
  const privateJwk = await exportJWK(keyPair.privateKey);
  await db.collection("jwks").insertOne({
    _id: new ObjectId(kid),
    publicKey: JSON.stringify(publicJwk),
    privateKey: JSON.stringify(privateJwk),
    alg: "EdDSA",
    createdAt: new Date(),
    authProfileTag: TAG,
  });
  await db
    .collection("user")
    .insertMany([
      makeUser(buyer),
      makeUser(operator),
      makeUser(otherUser),
      makeUser(adminUser),
    ]);

  const authRoutes = (await import("../src/routes/auth.js")).default;
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRoutes);
  app.use((err: unknown, _req: any, res: any, next: any) => {
    if (res.headersSent) return next(err);
    const mapped = normalizeError(err);
    if (mapped) {
      res
        .status(mapped.status)
        .json({ error: mapped.code, message: mapped.message });
      return;
    }
    res
      .status(500)
      .json({ error: "INTERNAL_ERROR", message: "Something went wrong." });
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (dbMod) {
    for (const name of ["user", "jwks"]) {
      await dbMod
        .getDb()
        .collection(name)
        .deleteMany({ authProfileTag: TAG })
        .catch(() => undefined);
    }
  }
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (dbMod) {
    await dbMod.closeMongoose().catch(() => undefined);
    await dbMod.closeDb().catch(() => undefined);
  }
});

async function dbUser(id: ObjectId) {
  return dbMod.getDb().collection("user").findOne({ _id: id });
}

test("unauthenticated GET /api/auth/me is rejected with 401", async () => {
  const res = await request("GET");
  assert.equal(res.status, 401);
  assert.equal(res.body.error, "UNAUTHORIZED");
});

test("unauthenticated PATCH /api/auth/me is rejected with 401", async () => {
  const res = await request("PATCH", { body: { name: "Anonymous" } });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, "UNAUTHORIZED");
});

test("authenticated GET returns the current user's safe profile", async () => {
  const res = await request("GET", { token: await mintToken(buyer) });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), SAFE_FIELDS);
  assert.equal(res.body.name, "Initial Name");
  assert.equal(res.body.email, buyer.email);
  assert.equal(res.body.role, "user");
  assert.equal(res.body.phone, "01700000000");
  assert.equal(res.body.district, "Rajshahi");
  assert.equal(res.body.address, "Initial Address");
  assert.equal(res.body.farmName, "");
  assert.equal(res.body.isVerified, false);
  assert.equal(res.body.image, null);
  assert.ok(!("password" in res.body));
  assert.ok(!("_id" in res.body));
});

test("PATCH updates allowed fields for the authenticated operator", async () => {
  const res = await request("PATCH", {
    token: await mintToken(operator),
    body: {
      name: "  Updated Operator  ",
      phone: " 01811111111 ",
      district: " Dinajpur ",
      address: "  New Farm Road  ",
      farmName: "  Green Growers  ",
      image: "https://example.test/avatar.png",
    },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), SAFE_FIELDS);
  assert.equal(res.body.name, "Updated Operator");
  assert.equal(res.body.phone, "01811111111");
  assert.equal(res.body.district, "Dinajpur");
  assert.equal(res.body.address, "New Farm Road");
  assert.equal(res.body.farmName, "Green Growers");
  assert.equal(res.body.image, "https://example.test/avatar.png");
  assert.equal(res.body.email, operator.email);
  assert.equal(res.body.role, "operator");
  assert.equal(res.body.isVerified, true);
});

test("PATCH cannot update another user's account", async () => {
  const res = await request("PATCH", {
    token: await mintToken(buyer),
    body: {
      userId: otherUser.id.toHexString(),
      name: "Hijack Attempt",
    },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "INVALID_INPUT");

  const buyerDoc = await dbUser(buyer.id);
  const otherDoc = await dbUser(otherUser.id);
  assert.equal(buyerDoc.name, "Initial Name");
  assert.equal(otherDoc.name, "Initial Name");
});

test("PATCH rejects email modification", async () => {
  const res = await request("PATCH", {
    token: await mintToken(buyer),
    body: { email: "attacker@example.test" },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "INVALID_INPUT");
  assert.equal((await dbUser(buyer.id)).email, buyer.email);
});

test("PATCH rejects role modification", async () => {
  const res = await request("PATCH", {
    token: await mintToken(buyer),
    body: { role: "admin" },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "INVALID_INPUT");
  assert.equal((await dbUser(buyer.id)).role, "user");
});

test("PATCH rejects isVerified modification", async () => {
  const res = await request("PATCH", {
    token: await mintToken(operator),
    body: { isVerified: false },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "INVALID_INPUT");
  assert.equal((await dbUser(operator.id)).isVerified, true);
});

test("PATCH rejects unknown fields and empty body", async () => {
  for (const body of [
    { nickname: "Nope" },
    { password: "newpassword" },
    { emailVerified: true },
    {},
  ]) {
    const res = await request("PATCH", { token: await mintToken(buyer), body });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.equal(res.body.error, "INVALID_INPUT");
  }
});

test("PATCH rejects invalid field types and MongoDB operator injection", async () => {
  for (const body of [
    { name: 123 },
    { phone: { $ne: null } },
    { district: ["Dhaka"] },
    { $set: { name: "Injected" } },
    { "name.$ne": "Injected" },
  ]) {
    const res = await request("PATCH", { token: await mintToken(buyer), body });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.equal(res.body.error, "INVALID_INPUT");
  }
  assert.equal((await dbUser(buyer.id)).name, "Initial Name");
});

test("PATCH rejects empty required name", async () => {
  for (const name of ["", "   "]) {
    const res = await request("PATCH", {
      token: await mintToken(buyer),
      body: { name },
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "INVALID_INPUT");
  }
});

test("PATCH rejects invalid image URLs", async () => {
  for (const image of ["javascript:alert(1)", "ftp://example.test/a.png", 42]) {
    const res = await request("PATCH", {
      token: await mintToken(buyer),
      body: { image },
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "INVALID_INPUT");
  }
});

test("PATCH restricts farmName updates to operators", async () => {
  const res = await request("PATCH", {
    token: await mintToken(buyer),
    body: { farmName: "Fake Farm" },
  });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, "FORBIDDEN");
  assert.equal((await dbUser(buyer.id)).farmName, "");
});

test("GET and PATCH reject a valid JWT for a missing account", async () => {
  const token = await mintToken(deletedUser);
  const getRes = await request("GET", { token });
  assert.equal(getRes.status, 401);
  assert.equal(getRes.body.error, "UNAUTHORIZED");

  const patchRes = await request("PATCH", {
    token,
    body: { name: "Ghost" },
  });
  assert.equal(patchRes.status, 401);
  assert.equal(patchRes.body.error, "UNAUTHORIZED");
});

test("authenticated GET and PATCH work for admin role without role or verification changes", async () => {
  const token = await mintToken(adminUser);
  const getRes = await request("GET", { token });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.role, "admin");
  assert.equal(getRes.body.email, adminUser.email);

  const patchRes = await request("PATCH", {
    token,
    body: { name: "Admin Updated", district: "Dhaka" },
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.body.name, "Admin Updated");
  assert.equal(patchRes.body.district, "Dhaka");
  assert.equal(patchRes.body.role, "admin");
  assert.equal(patchRes.body.isVerified, false);
  assert.equal(patchRes.body.email, adminUser.email);
});

test("PATCH response reflects persisted database state without protected fields", async () => {
  const res = await request("PATCH", {
    token: await mintToken(buyer),
    body: { name: "Buyer Updated", address: "42 Group Road" },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), SAFE_FIELDS);
  const doc = await dbUser(buyer.id);
  assert.equal(res.body.name, doc.name);
  assert.equal(res.body.name, "Buyer Updated");
  assert.equal(res.body.address, doc.address);
  assert.equal(res.body.address, "42 Group Road");
  assert.equal(res.body.email, doc.email);
  assert.equal(res.body.role, doc.role);
  assert.equal(res.body.isVerified, doc.isVerified);
  assert.equal(res.body.phone, doc.phone);
  assert.equal(res.body.district, doc.district);
  assert.ok(!("password" in res.body));
  assert.ok(!("authProfileTag" in res.body));
});
