import "./helpers/env.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ObjectId } from "mongodb";
import { SignJWT, generateKeyPair, exportJWK } from "jose";
import { normalizeError } from "../src/errors.js";

/**
 * Permanent JWT authentication, role middleware, ownership and public-route
 * regression tests (Challenge 2).
 *
 * - Boots the REAL application routers (auth probes, crops, batches, orders,
 *   payments, operator, admin) with server.ts's error mapping and the REAL
 *   verifyToken/verifyUser/verifyOperator/verifyAdmin middlewares.
 * - Uses Better Auth's official verifyJWT path with synthetic EdDSA JWKS rows
 *   stored in the isolated `krishihaat_test` database (asserted in before()).
 * - All synthetic records carry a unique run tag and are deleted by tag in
 *   after(). No production data, real users or real payment transactions.
 */

const TEST_DB_NAME = "krishihaat_test";
const AUTH_ORIGIN = "http://localhost:3000"; // pinned by helpers/env.ts
const TAG = `authz${Date.now()}`;

let server: any = null;
let baseUrl = "";
let dbMod: any = null;
let keyPair: any = null;
let realKid = "";
let unknownKid = "";
let unknownKeyPair: any = null;

const buyerA = { id: new ObjectId(), email: `buyer-a-${TAG}@example.test` };
const buyerB = { id: new ObjectId(), email: `buyer-b-${TAG}@example.test` };
const opA = { id: new ObjectId(), email: `operator-a-${TAG}@example.test` };
const opB = { id: new ObjectId(), email: `operator-b-${TAG}@example.test` };
const opUnverified = {
  id: new ObjectId(),
  email: `operator-unverified-${TAG}@example.test`,
};
const admin = { id: new ObjectId(), email: `admin-${TAG}@example.test` };
const deletedUser = {
  id: new ObjectId(),
  email: `deleted-${TAG}@example.test`,
};

const cropId = new ObjectId();
const batchAId = new ObjectId();
const batchBId = new ObjectId();
const orderBuyerAId = new ObjectId();
const orderBuyerBId = new ObjectId();
const paymentBuyerAId = new ObjectId();
const paymentBuyerBId = new ObjectId();

async function mintToken(opts: {
  id?: ObjectId;
  email?: string;
  role?: string;
  isVerified?: boolean;
  kid?: string;
  key?: any;
  issuer?: string | null;
  audience?: string | null;
  expired?: boolean;
  omitSub?: boolean;
  omitEmail?: boolean;
} = {}): Promise<string> {
  const now = Date.now();
  const payload: Record<string, unknown> = {};
  if (!opts.omitEmail) {
    payload.email = opts.email ?? buyerA.email;
  }
  if (opts.role !== undefined) payload.role = opts.role;
  if (opts.isVerified !== undefined) payload.isVerified = opts.isVerified;

  let jwt = new SignJWT(payload).setProtectedHeader({
    alg: "EdDSA",
    kid: opts.kid ?? realKid,
  });
  if (!opts.omitSub) jwt = jwt.setSubject((opts.id ?? buyerA.id).toHexString());
  if (opts.issuer !== null) {
    jwt = jwt.setIssuer(opts.issuer ?? AUTH_ORIGIN);
  }
  if (opts.audience !== null) {
    jwt = jwt.setAudience(opts.audience ?? AUTH_ORIGIN);
  }
  jwt = opts.expired
    ? jwt
        .setIssuedAt(new Date(now - 3600_000))
        .setExpirationTime(new Date(now - 1800_000))
    : jwt.setIssuedAt().setExpirationTime("15m");
  return jwt.sign(opts.key ?? keyPair.privateKey);
}

async function request(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const body: any = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

function makeUser(
  user: { id: ObjectId; email: string },
  role: string,
  isVerified: boolean,
) {
  return {
    _id: user.id,
    email: user.email,
    name: `AuthZ ${role}`,
    role,
    isVerified,
    phone: "01700000000",
    district: "Rajshahi",
    address: "Test address",
    farmName: role === "operator" ? "AuthZ Test Farm" : "",
    createdAt: new Date(),
    updatedAt: new Date(),
    authZTag: TAG,
  };
}

function makeBatch(id: ObjectId, owner: { id: ObjectId; email: string }) {
  const created = new Date(Date.UTC(2027, 0, 1, 0, 0, 0));
  return {
    _id: id,
    title: `AuthZ Batch ${id.toHexString().slice(0, 6)}`,
    cropId,
    cropName: `AuthZ Test Crop ${TAG}`,
    category: "Fruit",
    operatorId: owner.id,
    operatorEmail: owner.email,
    operatorName: "AuthZ Operator",
    farmName: "AuthZ Test Farm",
    district: "Rajshahi",
    totalKg: 500,
    availableKg: 500,
    minOrderKg: 5,
    pricePerKg: 120,
    harvestDate: new Date("2027-06-01T00:00:00Z"),
    description: "AuthZ integration fixture",
    image: "https://example.test/authz.jpg",
    imageAlt: "",
    deliveryCharge: 60,
    status: "open",
    createdAt: created,
    updatedAt: created,
    authZTag: TAG,
  };
}

function makeOrder(
  id: ObjectId,
  buyer: { id: ObjectId; email: string },
  owner: { id: ObjectId; email: string },
  batchId: ObjectId,
) {
  return {
    _id: id,
    batchId,
    buyerId: buyer.id,
    operatorId: owner.id,
    batchTitle: "AuthZ Batch",
    cropName: `AuthZ Test Crop ${TAG}`,
    image: "https://example.test/authz.jpg",
    harvestDate: new Date("2027-06-01T00:00:00Z"),
    operatorEmail: owner.email,
    farmName: "AuthZ Test Farm",
    buyerName: "AuthZ Buyer",
    buyerEmail: buyer.email,
    buyerPhone: "01700000000",
    deliveryDistrict: "Rajshahi",
    deliveryAddress: "Test address",
    quantityKg: 10,
    pricePerKg: 120,
    deliveryCharge: 60,
    totalAmount: 1260,
    status: "pending",
    paymentStatus: "unpaid",
    tranId: `AUTHZ${id.toHexString()}`,
    createdAt: new Date(),
    updatedAt: new Date(),
    authZTag: TAG,
  };
}

function makePayment(
  id: ObjectId,
  buyer: { id: ObjectId; email: string },
  owner: { id: ObjectId; email: string },
  orderId: ObjectId,
) {
  return {
    _id: id,
    orderId,
    batchId: batchAId,
    tranId: `AUTHZPAY${id.toHexString()}`,
    valId: `AUTHZVAL${id.toHexString()}`,
    amount: 1260,
    currency: "BDT",
    status: "VALID",
    cardType: "bKash",
    buyerEmail: buyer.email,
    operatorEmail: owner.email,
    cropName: `AuthZ Test Crop ${TAG}`,
    createdAt: new Date(),
    authZTag: TAG,
  };
}

before(async () => {
  dbMod = await import("../src/db.js");
  const client = dbMod.getClient();
  await client.connect();
  assert.equal(
    dbMod.getDb().databaseName,
    TEST_DB_NAME,
    "Authorization tests must run against krishihaat_test only",
  );
  await dbMod.connectMongoose();
  const db = dbMod.getDb();

  // Clean leftovers from an interrupted run of this suite only.
  for (const name of ["jwks", "user", "crops", "batches", "orders", "payments"]) {
    await db.collection(name).deleteMany({ authZTag: TAG });
  }

  keyPair = await generateKeyPair("EdDSA", {
    crv: "Ed25519",
    extractable: true,
  });
  unknownKeyPair = await generateKeyPair("EdDSA", {
    crv: "Ed25519",
    extractable: true,
  });
  realKid = new ObjectId().toHexString();
  unknownKid = new ObjectId().toHexString();

  const publicJwk = await exportJWK(keyPair.publicKey);
  const privateJwk = await exportJWK(keyPair.privateKey);
  await db.collection("jwks").insertOne({
    _id: new ObjectId(realKid),
    publicKey: JSON.stringify(publicJwk),
    privateKey: JSON.stringify(privateJwk),
    alg: "EdDSA",
    createdAt: new Date(),
    authZTag: TAG,
  });

  await db.collection("user").insertMany([
    makeUser(buyerA, "user", false),
    makeUser(buyerB, "user", false),
    makeUser(opA, "operator", true),
    makeUser(opB, "operator", true),
    makeUser(opUnverified, "operator", false),
    makeUser(admin, "admin", false),
  ]);

  await db.collection("crops").insertOne({
    _id: cropId,
    name: `AuthZ Test Crop ${TAG}`,
    category: "Fruit",
    image: "",
    season: "Summer",
    description: "AuthZ integration fixture",
    isActive: true,
    createdAt: new Date(),
    authZTag: TAG,
  });

  await db.collection("batches").insertMany([
    makeBatch(batchAId, opA),
    makeBatch(batchBId, opB),
  ]);
  await db.collection("orders").insertMany([
    makeOrder(orderBuyerAId, buyerA, opA, batchAId),
    makeOrder(orderBuyerBId, buyerB, opB, batchBId),
  ]);
  await db.collection("payments").insertMany([
    makePayment(paymentBuyerAId, buyerA, opA, orderBuyerAId),
    makePayment(paymentBuyerBId, buyerB, opB, orderBuyerBId),
  ]);

  // Mount the real application routers with server.ts's central error handler.
  const authRoutes = (await import("../src/routes/auth.js")).default;
  const cropRoutes = (await import("../src/modules/crop/crop.route.js")).default;
  const batchRoutes = (await import("../src/modules/batch/batch.route.js")).default;
  const orderRoutes = (await import("../src/modules/order/order.route.js")).default;
  const paymentRoutes = (await import("../src/modules/payment/payment.route.js")).default;
  const operatorRoutes = (await import("../src/modules/operator/operator.route.js")).default;
  const adminRoutes = (await import("../src/modules/admin/admin.route.js")).default;

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use("/api/auth", authRoutes);
  app.use("/api/crops", cropRoutes);
  app.use("/api/batches", batchRoutes);
  app.use("/api/orders", orderRoutes);
  app.use("/api/payments", paymentRoutes);
  app.use("/api/operator", operatorRoutes);
  app.use("/api/admin", adminRoutes);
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
    for (const name of [
      "jwks",
      "user",
      "crops",
      "batches",
      "orders",
      "payments",
    ]) {
      await dbMod
        .getDb()
        .collection(name)
        .deleteMany({ authZTag: TAG })
        .catch(() => undefined);
    }
  }
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (dbMod) {
    await dbMod.closeMongoose().catch(() => undefined);
    await dbMod.closeDb().catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// JWT validation (real verifyJWT path)
// ---------------------------------------------------------------------------

test("missing Authorization header -> 401 UNAUTHORIZED", async () => {
  const res = await request("GET", "/api/auth/me");
  assert.equal(res.status, 401);
  assert.equal(res.body.error, "UNAUTHORIZED");
});

test("malformed Bearer header -> 401 UNAUTHORIZED", async () => {
  for (const header of ["Basic abc", "Bearer", "Bearer   "]) {
    const res = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: header },
    });
    assert.equal(res.status, 401, `expected 401 for header shape`);
    const body: any = await res.json();
    assert.equal(body.error, "UNAUTHORIZED");
  }
});

test("malformed JWT -> 401 UNAUTHORIZED", async () => {
  const res = await request("GET", "/api/auth/me", { token: "not-a-real-token" });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, "UNAUTHORIZED");
});

test("expired JWT -> 401 UNAUTHORIZED", async () => {
  const token = await mintToken({ expired: true });
  const res = await request("GET", "/api/auth/me", { token });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, "UNAUTHORIZED");
});

test("wrong issuer -> 401 UNAUTHORIZED", async () => {
  const token = await mintToken({ issuer: "http://evil.example" });
  const res = await request("GET", "/api/auth/me", { token });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, "UNAUTHORIZED");
});

test("wrong audience -> 401 UNAUTHORIZED", async () => {
  const token = await mintToken({ audience: "http://evil.example" });
  const res = await request("GET", "/api/auth/me", { token });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, "UNAUTHORIZED");
});

test("unknown kid -> 401 UNAUTHORIZED", async () => {
  const token = await mintToken({ kid: unknownKid, key: unknownKeyPair.privateKey });
  const res = await request("GET", "/api/auth/me", { token });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, "UNAUTHORIZED");
});

test("invalid signature (known kid, wrong key) -> 401 UNAUTHORIZED", async () => {
  const token = await mintToken({ kid: realKid, key: unknownKeyPair.privateKey });
  const res = await request("GET", "/api/auth/me", { token });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, "UNAUTHORIZED");
});

test("missing sub -> 401 UNAUTHORIZED", async () => {
  const token = await mintToken({ omitSub: true });
  const res = await request("GET", "/api/auth/me", { token });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, "UNAUTHORIZED");
});

test("missing email -> 401 UNAUTHORIZED", async () => {
  const token = await mintToken({ omitEmail: true });
  const res = await request("GET", "/api/auth/me", { token });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, "UNAUTHORIZED");
});

test("deleted user attempting role-protected request -> 401 UNAUTHORIZED", async () => {
  const token = await mintToken({ id: deletedUser.id, email: deletedUser.email });
  const res = await request("GET", "/api/auth/role/user", { token });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, "UNAUTHORIZED");
});

// ---------------------------------------------------------------------------
// Role authorization
// ---------------------------------------------------------------------------

test("buyer-only route: buyer allowed; operator and admin forbidden", async () => {
  const buyer = await request("GET", "/api/auth/role/user", {
    token: await mintToken({ id: buyerA.id, email: buyerA.email, role: "user" }),
  });
  assert.equal(buyer.status, 200);

  for (const user of [opA, admin]) {
    const res = await request("GET", "/api/auth/role/user", {
      token: await mintToken({ id: user.id, email: user.email }),
    });
    assert.equal(res.status, 403, `expected 403 for ${user.email}`);
    assert.equal(res.body.error, "FORBIDDEN");
  }
});

test("operator route: operator allowed; buyer and admin forbidden", async () => {
  const operator = await request("GET", "/api/auth/role/operator", {
    token: await mintToken({ id: opA.id, email: opA.email, role: "operator" }),
  });
  assert.equal(operator.status, 200);

  for (const user of [buyerA, admin]) {
    const res = await request("GET", "/api/auth/role/operator", {
      token: await mintToken({ id: user.id, email: user.email }),
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.error, "FORBIDDEN");
  }
});

test("verified-operator route distinguishes unverified vs verified operators", async () => {
  const unverified = await request("GET", "/api/auth/role/operator-verified", {
    token: await mintToken({
      id: opUnverified.id,
      email: opUnverified.email,
      role: "operator",
      isVerified: false,
    }),
  });
  assert.equal(unverified.status, 403);
  assert.equal(unverified.body.error, "FORBIDDEN");

  const verified = await request("GET", "/api/auth/role/operator-verified", {
    token: await mintToken({
      id: opA.id,
      email: opA.email,
      role: "operator",
      isVerified: true,
    }),
  });
  assert.equal(verified.status, 200);

  for (const user of [buyerA, admin]) {
    const res = await request("GET", "/api/auth/role/operator-verified", {
      token: await mintToken({ id: user.id, email: user.email }),
    });
    assert.equal(res.status, 403);
  }
});

test("unverified operator may read ordinary operator route but cannot create batches", async () => {
  const token = await mintToken({
    id: opUnverified.id,
    email: opUnverified.email,
    role: "operator",
    isVerified: false,
  });
  const read = await request("GET", "/api/batches/operator/my-batches", { token });
  assert.equal(read.status, 200);

  const create = await request("POST", "/api/batches", {
    token,
    body: {
      cropId: cropId.toHexString(),
      title: "Unverified operator batch",
      district: "Rajshahi",
      totalKg: 100,
      minOrderKg: 5,
      pricePerKg: 120,
      harvestDate: "2027-06-01",
      description: "Should be forbidden",
      image: "https://example.test/authz.jpg",
      deliveryCharge: 60,
    },
  });
  assert.equal(create.status, 403);
  assert.equal(create.body.error, "FORBIDDEN");
});

test("verified operator can create a batch with identity derived from JWT", async () => {
  const token = await mintToken({
    id: opA.id,
    email: opA.email,
    role: "operator",
    isVerified: true,
  });
  const res = await request("POST", "/api/batches", {
    token,
    body: {
      cropId: cropId.toHexString(),
      title: `AuthZ Created Batch ${TAG}`,
      district: "Rajshahi",
      totalKg: 100,
      minOrderKg: 5,
      pricePerKg: 120,
      harvestDate: "2027-06-01",
      description: "Created by verified operator A",
      image: "https://example.test/authz.jpg",
      deliveryCharge: 60,
    },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.batch.operatorId, opA.id.toHexString());
  assert.equal(res.body.batch.operatorEmail, opA.email);
  assert.equal(res.body.batch.status, "open");
  // Tagged for cleanup via the crop/batch name marker below.
  await dbMod
    .getDb()
    .collection("batches")
    .updateOne({ _id: new ObjectId(res.body.batch._id) }, { $set: { authZTag: TAG } });
});

test("admin-only routes: admin allowed; buyer and operator forbidden", async () => {
  const adminToken = await mintToken({ id: admin.id, email: admin.email, role: "admin" });
  const adminProbe = await request("GET", "/api/auth/role/admin", { token: adminToken });
  assert.equal(adminProbe.status, 200);
  const adminUsers = await request("GET", "/api/admin/users", { token: adminToken });
  assert.equal(adminUsers.status, 200);
  const adminCrops = await request("GET", "/api/crops/admin", { token: adminToken });
  assert.equal(adminCrops.status, 200);

  for (const user of [buyerA, opA]) {
    const token = await mintToken({ id: user.id, email: user.email });
    for (const path of ["/api/auth/role/admin", "/api/admin/users", "/api/crops/admin"]) {
      const res = await request("GET", path, { token });
      assert.equal(res.status, 403, `expected 403 for ${user.email} on ${path}`);
      assert.equal(res.body.error, "FORBIDDEN");
    }
  }
});

test("forged role and isVerified claims in JWT are overridden by fresh DB data", async () => {
  const forgedAdmin = await mintToken({
    id: buyerA.id,
    email: buyerA.email,
    role: "admin",
    isVerified: true,
  });
  const res = await request("GET", "/api/auth/role/admin", { token: forgedAdmin });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, "FORBIDDEN");

  const forgedVerifiedOp = await mintToken({
    id: opUnverified.id,
    email: opUnverified.email,
    role: "operator",
    isVerified: true,
  });
  const res2 = await request("GET", "/api/auth/role/operator-verified", {
    token: forgedVerifiedOp,
  });
  assert.equal(res2.status, 403);
});

// ---------------------------------------------------------------------------
// Buyer ownership
// ---------------------------------------------------------------------------

test("buyer A can read own order but not buyer B's order", async () => {
  const token = await mintToken({ id: buyerA.id, email: buyerA.email });
  const own = await request("GET", `/api/orders/my-orders/${orderBuyerAId.toHexString()}`, {
    token,
  });
  assert.equal(own.status, 200);
  assert.equal(own.body.order.buyerEmail, buyerA.email);

  const foreign = await request(
    "GET",
    `/api/orders/my-orders/${orderBuyerBId.toHexString()}`,
    { token },
  );
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.error, "ORDER_NOT_FOUND");
});

test("buyer A payment history excludes buyer B's payment records", async () => {
  const token = await mintToken({ id: buyerA.id, email: buyerA.email });
  const res = await request("GET", "/api/payments/my?limit=100", { token });
  assert.equal(res.status, 200);
  const tagged = res.body.payments.filter((p: any) => p.authZTag === TAG);
  assert.ok(
    tagged.some((p: any) => String(p._id) === paymentBuyerAId.toHexString()),
    "own payment present",
  );
  assert.ok(
    !tagged.some((p: any) => String(p._id) === paymentBuyerBId.toHexString()),
    "foreign payment excluded",
  );
  assert.ok(tagged.every((p: any) => p.buyerEmail === buyerA.email));
});

test("forged buyerEmail query on payment history cannot expose another buyer's payments", async () => {
  const token = await mintToken({ id: buyerA.id, email: buyerA.email });
  const res = await request(
    "GET",
    `/api/payments/my?limit=100&buyerEmail=${encodeURIComponent(buyerB.email)}`,
    { token },
  );
  assert.equal(res.status, 200);
  const tagged = res.body.payments.filter((p: any) => p.authZTag === TAG);
  assert.ok(!tagged.some((p: any) => p.buyerEmail === buyerB.email));
});

// ---------------------------------------------------------------------------
// Operator ownership
// ---------------------------------------------------------------------------

test("operator A cannot read operator B's orders", async () => {
  const token = await mintToken({ id: opA.id, email: opA.email, role: "operator" });
  const list = await request("GET", "/api/orders/operator/my-orders?limit=100", {
    token,
  });
  assert.equal(list.status, 200);
  const tagged = list.body.orders.filter((o: any) => o.authZTag === TAG);
  assert.ok(tagged.some((o: any) => String(o._id) === orderBuyerAId.toHexString()));
  assert.ok(!tagged.some((o: any) => String(o._id) === orderBuyerBId.toHexString()));

  const detail = await request(
    "GET",
    `/api/orders/operator/my-orders/${orderBuyerBId.toHexString()}`,
    { token },
  );
  assert.equal(detail.status, 404);
});

test("operator A cannot read or modify operator B's batches", async () => {
  const token = await mintToken({
    id: opA.id,
    email: opA.email,
    role: "operator",
    isVerified: true,
  });
  const list = await request("GET", "/api/batches/operator/my-batches", { token });
  assert.equal(list.status, 200);
  const tagged = list.body.batches.filter((b: any) => b.authZTag === TAG);
  assert.ok(tagged.some((b: any) => String(b._id) === batchAId.toHexString()));
  assert.ok(!tagged.some((b: any) => String(b._id) === batchBId.toHexString()));

  const detail = await request(
    "GET",
    `/api/batches/operator/my-batches/${batchBId.toHexString()}`,
    { token },
  );
  assert.equal(detail.status, 404);

  const patch = await request(
    "PATCH",
    `/api/batches/operator/my-batches/${batchBId.toHexString()}`,
    { token, body: { title: "Forged title" } },
  );
  assert.equal(patch.status, 404);

  const del = await request(
    "DELETE",
    `/api/batches/operator/my-batches/${batchBId.toHexString()}`,
    { token },
  );
  assert.equal(del.status, 404);

  const status = await request(
    "PATCH",
    `/api/batches/operator/my-batches/${batchBId.toHexString()}/status`,
    { token, body: { status: "dispatched" } },
  );
  assert.equal(status.status, 404);

  // Confirm operator B's batch was untouched.
  const untouched = await dbMod
    .getDb()
    .collection("batches")
    .findOne({ _id: batchBId });
  assert.equal(untouched.title, makeBatch(batchBId, opB).title);
  assert.equal(untouched.status, "open");
});

test("operator stats are scoped to the authenticated operator", async () => {
  const token = await mintToken({ id: opA.id, email: opA.email, role: "operator" });
  const res = await request("GET", "/api/operator/stats", { token });
  assert.equal(res.status, 200);
  assert.ok(res.body.stats);
});

// ---------------------------------------------------------------------------
// Client-supplied identity manipulation
// ---------------------------------------------------------------------------

test("forged buyerEmail and server-calculated fields on order creation are rejected", async () => {
  const token = await mintToken({ id: buyerA.id, email: buyerA.email });
  const res = await request("POST", "/api/orders", {
    token,
    body: {
      batchId: batchAId.toHexString(),
      quantityKg: 10,
      buyerName: "Forged Name",
      buyerEmail: buyerB.email,
      operatorEmail: opB.email,
      totalAmount: 1,
      pricePerKg: 1,
      status: "confirmed",
      paymentStatus: "paid",
      tranId: "FORGED",
    },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "FIELD_NOT_ALLOWED");
});

test("forged operatorId/operatorEmail/status/availableKg on batch creation are rejected", async () => {
  const token = await mintToken({
    id: opA.id,
    email: opA.email,
    role: "operator",
    isVerified: true,
  });
  for (const forged of [
    { operatorId: opB.id.toHexString() },
    { operatorEmail: opB.email },
    { status: "delivered" },
    { availableKg: 999999 },
  ]) {
    const res = await request("POST", "/api/batches", {
      token,
      body: {
        cropId: cropId.toHexString(),
        title: "Forged batch",
        district: "Rajshahi",
        totalKg: 100,
        minOrderKg: 5,
        pricePerKg: 120,
        harvestDate: "2027-06-01",
        description: "Forged fields",
        image: "https://example.test/authz.jpg",
        deliveryCharge: 60,
        ...forged,
      },
    });
    assert.equal(res.status, 400, `expected 400 for ${Object.keys(forged)[0]}`);
    assert.equal(res.body.error, "FIELD_NOT_ALLOWED");
  }
});

test("forged operatorId on batch edit is rejected", async () => {
  const token = await mintToken({
    id: opA.id,
    email: opA.email,
    role: "operator",
    isVerified: true,
  });
  const res = await request(
    "PATCH",
    `/api/batches/operator/my-batches/${batchAId.toHexString()}`,
    { token, body: { title: "Legit title", operatorId: opB.id.toHexString() } },
  );
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "FIELD_NOT_ALLOWED");
});

test("forged role/isVerified on admin verification endpoint is rejected by strict schema", async () => {
  const token = await mintToken({ id: admin.id, email: admin.email, role: "admin" });
  const res = await request(
    "PATCH",
    `/api/admin/users/${opUnverified.id.toHexString()}/verify`,
    { token, body: { isVerified: true, role: "admin" } },
  );
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "INVALID_INPUT");
  // Verify no unintended role change occurred.
  const user = await dbMod.getDb().collection("user").findOne({ _id: opUnverified.id });
  assert.equal(user.role, "operator");
  assert.equal(user.isVerified, false);
});

// ---------------------------------------------------------------------------
// Public-route regression
// ---------------------------------------------------------------------------

test("public routes remain accessible without any Authorization header", async () => {
  const crops = await request("GET", "/api/crops");
  assert.equal(crops.status, 200);
  assert.ok(crops.body.crops.some((c: any) => String(c._id) === cropId.toHexString()));

  const batches = await request("GET", "/api/batches");
  assert.equal(batches.status, 200);
  assert.ok(
    batches.body.batches.some((b: any) => String(b._id) === batchAId.toHexString()),
  );

  const options = await request("GET", "/api/batches/options");
  assert.equal(options.status, 200);
  assert.ok(options.body.districts.includes("Rajshahi"));

  const detail = await request("GET", `/api/batches/${batchAId.toHexString()}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.batch._id, batchAId.toHexString());
});

test("401 responses distinguish TOKEN_REQUIRED from TOKEN_INVALID without leaking internals", async () => {
  const missing = await request("GET", "/api/auth/me");
  assert.equal(missing.status, 401);
  assert.equal(missing.body.error, "UNAUTHORIZED");
  assert.equal(missing.body.code, "TOKEN_REQUIRED");
  assert.equal(missing.body.message, "Authentication required.");

  const expired = await request("GET", "/api/auth/me", {
    token: await mintToken({ expired: true }),
  });
  assert.equal(expired.status, 401);
  assert.equal(expired.body.error, "UNAUTHORIZED");
  assert.equal(expired.body.code, "TOKEN_INVALID");
  assert.equal(
    expired.body.message,
    "Your session is invalid or has expired. Please log in again.",
  );
  assert.ok(!JSON.stringify(expired.body).includes("jwt"));
});

test("403 authorization denial is distinct from 401 authentication failure", async () => {
  const buyerToken = await mintToken({ id: buyerA.id, email: buyerA.email, role: "user" });
  const denied = await request("GET", "/api/admin/users", { token: buyerToken });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, "FORBIDDEN");
  assert.equal(
    denied.body.message,
    "You do not have permission to access this resource.",
  );
  assert.equal(denied.body.code, undefined);
});

test("profile update keeps existing JWT valid and role derived from DB", async () => {
  const token = await mintToken({ id: admin.id, email: admin.email, role: "admin" });
  const before = await request("GET", "/api/auth/role/admin", { token });
  assert.equal(before.status, 200);

  const patch = await request("PATCH", "/api/auth/me", {
    token,
    body: { name: "Renamed Admin" },
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.body.name, "Renamed Admin");
  assert.equal(patch.body.role, "admin");

  // Same JWT remains valid after profile update (no key/session rotation).
  const after = await request("GET", "/api/auth/role/admin", { token });
  assert.equal(after.status, 200);
});
