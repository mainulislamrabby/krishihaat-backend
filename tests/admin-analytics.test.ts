import "./helpers/env.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ObjectId } from "mongodb";
import { SignJWT, generateKeyPair, exportJWK } from "jose";
import { normalizeError } from "../src/errors.js";

/**
 * Admin analytics aggregation tests.
 *
 * Boots the REAL admin router with verifyToken + verifyAdmin and server.ts's
 * central error handler. Uses synthetic EdDSA JWTs/JWKS and tagged fixtures in
 * the isolated `krishihaat_test` database; after() deletes only tagged docs.
 */

const TEST_DB_NAME = "krishihaat_test";
const AUTH_ORIGIN = "http://localhost:3000"; // pinned by helpers/env.ts
const TAG = `adminAnalytics${Date.now()}`;

let server: any = null;
let baseUrl = "";
let dbMod: any = null;
let keyPair: any = null;
let kid = "";

const admin = { id: new ObjectId(), email: `aa-admin-${TAG}@example.test` };
const buyer = { id: new ObjectId(), email: `aa-buyer-${TAG}@example.test` };
const operator = { id: new ObjectId(), email: `aa-op-${TAG}@example.test` };

function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function utcMonthDate(offsetMonths: number, day = 10): Date {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offsetMonths, day, 12),
  );
}

async function mintToken(user: { id: ObjectId; email: string }): Promise<string> {
  return new SignJWT({ email: user.email })
    .setProtectedHeader({ alg: "EdDSA", kid })
    .setSubject(user.id.toHexString())
    .setIssuer(AUTH_ORIGIN)
    .setAudience(AUTH_ORIGIN)
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(keyPair.privateKey);
}

async function getStats(query = "", token?: string) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}/api/admin/stats${query}`, { headers });
  const body: any = await res.json();
  return { status: res.status, body };
}

before(async () => {
  dbMod = await import("../src/db.js");
  await dbMod.getClient().connect();
  assert.equal(
    dbMod.getDb().databaseName,
    TEST_DB_NAME,
    "Admin analytics tests must run against krishihaat_test only",
  );
  await dbMod.connectMongoose();
  const db = dbMod.getDb();

  for (const name of ["user", "jwks", "orders", "payments"]) {
    await db.collection(name).deleteMany({ analyticsTag: TAG });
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
    analyticsTag: TAG,
  });
  await db.collection("user").insertMany([
    {
      _id: admin.id,
      name: "Analytics Admin",
      email: admin.email,
      role: "admin",
      isVerified: false,
      createdAt: new Date(),
      analyticsTag: TAG,
    },
    {
      _id: buyer.id,
      name: "Analytics Buyer",
      email: buyer.email,
      role: "user",
      isVerified: false,
      createdAt: new Date(),
      analyticsTag: TAG,
    },
    {
      _id: operator.id,
      name: "Analytics Operator",
      email: operator.email,
      role: "operator",
      isVerified: true,
      createdAt: new Date(),
      analyticsTag: TAG,
    },
  ]);

  // Past months (-3, -4) avoid overlap with other suites that seed orders
  // and payments into the current UTC month of the shared test database.
  const current = utcMonthDate(-3);
  const previous = utcMonthDate(-4);
  const old = utcMonthDate(-14);

  const makeOrder = (createdAt: Date) => ({
    _id: new ObjectId(),
    batchId: new ObjectId(),
    buyerEmail: buyer.email,
    operatorEmail: operator.email,
    buyerName: "Analytics Buyer",
    buyerPhone: "01700000000",
    deliveryAddress: "Address",
    deliveryDistrict: "Rajshahi",
    quantityKg: 2,
    pricePerKg: 100,
    deliveryCharge: 0,
    totalAmount: 200,
    status: "confirmed",
    paymentStatus: "paid",
    tranId: `AAT${new ObjectId().toHexString()}`,
    createdAt,
    updatedAt: createdAt,
    analyticsTag: TAG,
  });

  const makePayment = (order: any, status: string, amount: number) => ({
    _id: new ObjectId(),
    orderId: order._id,
    batchId: order.batchId,
    tranId: `${order.tranId}-${status}-${amount}`,
    amount,
    currency: "BDT",
    status,
    buyerEmail: order.buyerEmail,
    operatorEmail: order.operatorEmail,
    cropName: "Mango",
    createdAt: order.createdAt,
    analyticsTag: TAG,
  });

  const o1 = makeOrder(current);
  const o2 = makeOrder(current);
  const o3 = makeOrder(previous);
  const oOld = makeOrder(old);
  await db.collection("orders").insertMany([o1, o2, o3, oOld]);
  await db.collection("payments").insertMany([
    makePayment(o1, "VALID", 200),
    makePayment(o2, "VALID", 350),
    makePayment(o2, "FAILED", 999),
    makePayment(o3, "VALID", 500),
    makePayment(o3, "CANCELLED", 777),
    makePayment(oOld, "VALID", 8000),
  ]);

  const adminRoutes = (await import("../src/modules/admin/admin.route.js")).default;
  const app = express();
  app.use(express.json());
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
    for (const name of ["user", "jwks", "orders", "payments"]) {
      await dbMod
        .getDb()
        .collection(name)
        .deleteMany({ analyticsTag: TAG })
        .catch(() => undefined);
    }
  }
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (dbMod) {
    await dbMod.closeMongoose().catch(() => undefined);
    await dbMod.closeDb().catch(() => undefined);
  }
});

test("admin stats rejects unauthenticated, buyer and operator requests", async () => {
  const missing = await getStats();
  assert.equal(missing.status, 401);
  assert.equal(missing.body.error, "UNAUTHORIZED");

  const buyerRes = await getStats("", await mintToken(buyer));
  assert.equal(buyerRes.status, 403);
  assert.equal(buyerRes.body.error, "FORBIDDEN");

  const opRes = await getStats("", await mintToken(operator));
  assert.equal(opRes.status, 403);
  assert.equal(opRes.body.error, "FORBIDDEN");
});

test("admin monthly aggregation returns 12 real UTC months with valid revenue only", async () => {
  const res = await getStats("", await mintToken(admin));
  assert.equal(res.status, 200);
  assert.ok(res.body.stats);
  assert.equal(Array.isArray(res.body.monthly), true);
  assert.equal(res.body.monthly.length, 12);
  assert.deepEqual(res.body.chartBasis, {
    orders: "orders.createdAt",
    revenue: "valid_payments_only",
    timezone: "UTC",
  });

  const byMonth = new Map<string, any>(
    res.body.monthly.map((point: any) => [point.month, point]),
  );
  const seededKey = monthKey(utcMonthDate(-3));
  const previousKey = monthKey(utcMonthDate(-4));

  assert.deepEqual(byMonth.get(seededKey), {
    month: seededKey,
    orders: 2,
    validRevenueBdt: 550,
  });
  assert.deepEqual(byMonth.get(previousKey), {
    month: previousKey,
    orders: 1,
    validRevenueBdt: 500,
  });
  // Older-than-window and zero-data months are honestly represented.
  for (const point of res.body.monthly) {
    assert.ok(point.orders >= 0);
    assert.ok(point.validRevenueBdt >= 0);
    assert.deepEqual(Object.keys(point).sort(), [
      "month",
      "orders",
      "validRevenueBdt",
    ]);
  }
  assert.equal(byMonth.size, 12);
  assert.ok(!byMonth.has(monthKey(utcMonthDate(-14))));
});

test("months query parameter is validated and bounded", async () => {
  const token = await mintToken(admin);
  const six = await getStats("?months=6", token);
  assert.equal(six.status, 200);
  assert.equal(six.body.monthly.length, 6);

  const twentyFour = await getStats("?months=24", token);
  assert.equal(twentyFour.status, 200);
  assert.equal(twentyFour.body.monthly.length, 24);

  for (const query of ["?months=0", "?months=25", "?months=abc", "?months=6&months=12"]) {
    const res = await getStats(query, token);
    assert.equal(res.status, 400, `expected 400 for ${query}`);
    assert.equal(res.body.error, "INVALID_INPUT");
  }
});
