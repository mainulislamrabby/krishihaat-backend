import "./env.js";
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import express from "express";

/**
 * Shared test harness for the payment callback suites.
 *
 * - Boots the REAL payment router on an ephemeral port with the same
 *   body parsers as `src/server.ts` (express.json() global +
 *   express.urlencoded({ extended: true }) on /api/payments), so tests
 *   exercise genuine body-parsing behaviour (duplicate form keys
 *   become arrays, nested keys become objects).
 * - All writes go to the isolated `krishihaat_test` database
 *   (enforced by ./env.js + connect-time assertions here).
 * - Production `krishihaat` is read ONLY to compute canonical
 *   full-document SHA-256 digests of the five application collections
 *   (physical names: user, crops, batches, orders, payments) before
 *   and after the suite; any change fails the suite.
 * - SSLCommerz SDK calls are stubbed at the prototype level (the SDK
 *   is a CommonJS singleton) — no network traffic, deterministic
 *   responses, test-only credentials.
 */

export const TEST_DB_NAME = "krishihaat_test";
export const PRODUCTION_DB_NAME = "krishihaat";
export const APP_COLLECTIONS = ["user", "crops", "batches", "orders", "payments"] as const;

type AnyRecord = Record<string, any>;

let started = false;
let baseUrl = "";
let server: any = null;
let productionDigestBefore: string | null = null;
let dbModule: any = null;
let mongooseModels: { Payment: any; Order: any; Batch: any } | null = null;

// ---------------------------------------------------------------------------
// Canonical production digest (read-only)
// ---------------------------------------------------------------------------

function isObjectId(v: any): boolean {
  return (
    v != null &&
    typeof v === "object" &&
    !(v instanceof Date) &&
    !Array.isArray(v) &&
    (v._bsontype === "ObjectId" || v.constructor?.name === "ObjectId") &&
    typeof v.toString === "function" &&
    /^[0-9a-f]{24}$/i.test(v.toString())
  );
}

function canon(v: any): string {
  if (v === null || v === undefined) return "null";
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (isObjectId(v)) return JSON.stringify("oid:" + v.toString());
  if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
  if (typeof v === "object") {
    if (v._bsontype === "Decimal128") return JSON.stringify("dec:" + v.toString());
    if (v._bsontype === "Binary" || v._bsontype === "BSONRegExp" || v instanceof RegExp) {
      return JSON.stringify("bin:" + v.toString());
    }
    const keys = Object.keys(v).sort();
    return (
      "{" +
      keys.map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",") +
      "}"
    );
  }
  return JSON.stringify(v);
}

function idSortKey(id: any): string {
  let rank = 4;
  if (isObjectId(id)) rank = 0;
  else if (typeof id === "string") rank = 1;
  else if (typeof id === "number") rank = 2;
  else if (typeof id === "boolean") rank = 3;
  return String(rank) + ":" + canon(id);
}

async function digestProduction(client: any): Promise<string> {
  const db = client.db(PRODUCTION_DB_NAME);
  const perCollection: string[] = [];
  for (const name of APP_COLLECTIONS) {
    const docs = await db.collection(name).find({}).toArray();
    const sorted = [...docs].sort((a: AnyRecord, b: AnyRecord) => {
      const ka = idSortKey(a._id);
      const kb = idSortKey(b._id);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    const joined = sorted.map((d: AnyRecord) => canon(d)).join("\n");
    perCollection.push(
      createHash("sha256").update(joined, "utf8").digest("hex"),
    );
  }
  return createHash("sha256")
    .update(perCollection.join(":"), "utf8")
    .digest("hex");
}

export async function verifyProductionUnchanged(): Promise<void> {
  if (!dbModule || productionDigestBefore === null) return;
  const after = await digestProduction(dbModule.getClient());
  if (after !== productionDigestBefore) {
    throw new Error(
      "[harness] Production database digest changed during tests — " +
        "test isolation violated (krishihaat must never be written).",
    );
  }
}
export function productionDigest(): string | null {
  return productionDigestBefore;
}

// ---------------------------------------------------------------------------
// SDK stubs (deterministic, no network)
// ---------------------------------------------------------------------------

type ValidateResponder = (valId: string) => Promise<AnyRecord> | AnyRecord;
type QueryResponder = (tranId: string) => Promise<AnyRecord> | AnyRecord;

const defaultValidate: ValidateResponder = () => ({
  status: "INVALID_TRANSACTION",
});
const defaultQuery: QueryResponder = () => ({
  APIConnect: "DONE",
  no_of_trans_found: 0,
  element: [],
});

let validateResponder: ValidateResponder = defaultValidate;
let queryResponder: QueryResponder = defaultQuery;

export function setValidateResponder(fn: ValidateResponder): void {
  validateResponder = fn;
}
export function setQueryResponder(fn: QueryResponder): void {
  queryResponder = fn;
}
export function resetGatewayStubs(): void {
  validateResponder = defaultValidate;
  queryResponder = defaultQuery;
}

/** A Validation API response that Step 5 accepts for this order.
 *  Documented shape (order-validation.html): status VALID (first call)
 *  or VALIDATED (repeat call), tran_id, echoed val_id, amount, currency.
 *  `valId` must be the actually-submitted id; `status` lets repeat-
 *  validation tests simulate the VALIDATED response. */
export function validateSuccess(
  order: AnyRecord,
  valId: string,
  status: "VALID" | "VALIDATED" = "VALID",
): AnyRecord {
  return {
    status,
    tran_id: order.tranId,
    val_id: valId,
    amount: String(order.totalAmount),
    currency: "BDT",
  };
}

/** Order Query API elements for a gateway FAILED transaction. */
export function queryFailed(order: AnyRecord): AnyRecord {
  return {
    APIConnect: "DONE",
    no_of_trans_found: 1,
    element: [
      {
        status: "FAILED",
        tran_id: order.tranId,
        amount: String(order.totalAmount),
        currency: "BDT",
        card_type: "VISA-Test",
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// IPN signing (independent transcription of the official algorithm)
// ---------------------------------------------------------------------------

export const TEST_STORE_ID = "testbox";
export const TEST_STORE_PASSWORD = "test-only-store-password-for-tests";

function md5Hex(s: string): string {
  return createHash("md5").update(s, "utf8").digest("hex");
}

/**
 * Sign IPN fields exactly as SSLCommerz describes (verify_key = the
 * field names, store_passwd = md5(password), sorted keys,
 * key=value&... md5). Implemented independently of the production
 * verifier so a bug in one cannot mask a bug in the other.
 */
export function signIpn(
  fields: Record<string, string>,
  opts: { storeId?: string; storePassword?: string } = {},
): Record<string, string> {
  const password = opts.storePassword ?? TEST_STORE_PASSWORD;
  const data: Record<string, string> = { ...fields, store_passwd: md5Hex(password) };
  const keys = Object.keys(data).sort();
  const hashString = keys.map((k) => `${k}=${data[k]}`).join("&");
  return {
    ...fields,
    verify_sign: md5Hex(hashString),
    verify_key: Object.keys(fields).join(","),
  };
}

/** Base IPN fields for an order; override per test. */
export function ipnFields(
  order: AnyRecord,
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    status: "VALID",
    tran_id: order.tranId,
    val_id: "TESTVAL" + order.tranId,
    amount: String(order.totalAmount),
    currency: "BDT",
    store_id: TEST_STORE_ID,
    card_type: "VISA-Test",
    tran_date: "2026-01-01 10:00:00",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export async function startHarness(): Promise<void> {
  if (started) return;
  started = true;

  dbModule = await import("../../src/db.js");
  // Connect-time isolation assertions (in addition to env.ts fail-fast).
  const client = dbModule.getClient();
  await client.connect();
  const resolvedTest = dbModule.getDb().databaseName;
  if (resolvedTest === PRODUCTION_DB_NAME || resolvedTest !== TEST_DB_NAME) {
    throw new Error(
      "[harness] Refusing to run against database '" +
        resolvedTest +
        "' — tests must use " +
        TEST_DB_NAME +
        ".",
    );
  }
  if (dbModule.getDb().databaseName !== TEST_DB_NAME) {
    throw new Error("[harness] getDb() did not resolve to the test database.");
  }

  // Snapshot production BEFORE anything runs (read-only).
  productionDigestBefore = await digestProduction(client);

  await dbModule.connectMongoose();

  const paymentMod = await import("../../src/modules/payment/payment.model.js");
  const orderMod = await import("../../src/modules/order/order.model.js");
  const batchMod = await import("../../src/modules/batch/batch.model.js");
  mongooseModels = {
    Payment: paymentMod.Payment,
    Order: orderMod.Order,
    Batch: batchMod.Batch,
  };
  await Promise.all([
    mongooseModels.Payment.createIndexes(),
    mongooseModels.Order.createIndexes(),
    mongooseModels.Batch.createIndexes(),
  ]);

  // Stub the SDK at the singleton prototype. The production code
  // constructs `new SSLCommerzPayment(...)` per call, so prototype
  // patching intercepts both validate() and the transaction query.
  const sdkMod: any = await import("sslcommerz-lts");
  const SslCommerzPaymentCtor: any = sdkMod?.default ?? sdkMod;
  SslCommerzPaymentCtor.prototype.validate = async function (data: {
    val_id: string;
  }) {
    return validateResponder(data.val_id);
  };
  SslCommerzPaymentCtor.prototype.transactionQueryByTransactionId =
    async function (data: { tran_id: string }) {
      return queryResponder(data.tran_id);
    };

  // Real router + the same parsers as src/server.ts.
  const routeMod = await import("../../src/modules/payment/payment.route.js");
  const app = express();
  app.use(express.json());
  app.use("/api/payments", express.urlencoded({ extended: true }));
  app.use("/api/payments", routeMod.default);
  app.use((err: any, _req: any, res: any, _next: any) => {
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Something went wrong." });
  });

  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;

  await cleanTestDb();
}

export async function stopHarness(): Promise<void> {
  if (!started) return;
  started = false;
  try {
    await verifyProductionUnchanged();
  } finally {
    if (server) await new Promise<void>((r) => server.close(() => r()));
    server = null;
    if (dbModule) {
      await dbModule.closeMongoose().catch(() => undefined);
      await dbModule.closeDb().catch(() => undefined);
    }
  }
}

export async function cleanTestDb(): Promise<void> {
  if (!mongooseModels) return;
  const { Payment, Order, Batch } = mongooseModels;
  await Payment.deleteMany({});
  await Order.deleteMany({});
  await Batch.deleteMany({});
  resetGatewayStubs();
}

// ---------------------------------------------------------------------------
// Seeding (test DB only)
// ---------------------------------------------------------------------------

/** Live Mongoose models (bound to the test database). */
export function getModels(): { Payment: any; Order: any; Batch: any } {
  if (!mongooseModels) throw new Error("harness not started");
  return mongooseModels;
}

/** Raw driver handle to the TEST database (krishihaat_test). */
export function testDb(): any {
  if (!dbModule) throw new Error("harness not started");
  return dbModule.getDb();
}

/** Raw driver client — used READ-ONLY against production (digest). */
export function rawClient(): any {
  if (!dbModule) throw new Error("harness not started");
  return dbModule.getClient();
}

let seedCounter = 0;

export async function seedBatch(
  overrides: AnyRecord = {},
): Promise<AnyRecord> {
  if (!mongooseModels) throw new Error("harness not started");
  const n = ++seedCounter;
  const doc = await mongooseModels.Batch.create({
    title: `Test Batch ${n}`,
    cropId: new ObjectId(),
    cropName: "Mango",
    category: "Fruit",
    operatorId: new ObjectId(),
    operatorEmail: `operator${n}@example.test`,
    operatorName: "Test Operator",
    farmName: "Test Farm",
    district: "Rajshahi",
    totalKg: 100,
    availableKg: 100,
    minOrderKg: 1,
    pricePerKg: 100,
    harvestDate: new Date("2026-06-01T00:00:00Z"),
    description: "test batch",
    image: "https://example.test/batch.jpg",
    deliveryCharge: 0,
    status: "open",
    ...overrides,
  });
  return doc.toObject();
}

export async function seedOrder(
  batch: AnyRecord,
  overrides: AnyRecord = {},
): Promise<AnyRecord> {
  if (!mongooseModels) throw new Error("harness not started");
  const n = ++seedCounter;
  const quantityKg = overrides.quantityKg ?? 2;
  const pricePerKg = overrides.pricePerKg ?? batch.pricePerKg ?? 100;
  const deliveryCharge = overrides.deliveryCharge ?? batch.deliveryCharge ?? 0;
  const doc = await mongooseModels.Order.create({
    batchId: batch._id,
    batchTitle: batch.title,
    cropName: batch.cropName,
    image: batch.image,
    harvestDate: batch.harvestDate,
    operatorEmail: batch.operatorEmail,
    farmName: batch.farmName,
    buyerName: "Test Buyer",
    buyerEmail: `buyer${n}@example.test`,
    buyerPhone: "01700000000",
    deliveryAddress: "Test Address",
    deliveryDistrict: "Rajshahi",
    quantityKg,
    pricePerKg,
    deliveryCharge,
    totalAmount: overrides.totalAmount ?? quantityKg * pricePerKg + deliveryCharge,
    status: overrides.status ?? "pending",
    paymentStatus: overrides.paymentStatus ?? "unpaid",
    tranId: overrides.tranId ?? `TESTTRAN${n}${Date.now()}`,
  });
  return doc.toObject();
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

export type CallbackResponse = {
  status: number;
  body: AnyRecord;
  headers: Headers;
};

export async function postCallback(
  path: string,
  fields: Record<string, string>,
  opts: { raw?: string; headers?: Record<string, string> } = {},
): Promise<CallbackResponse> {
  const body =
    opts.raw ??
    new URLSearchParams(fields).toString();
  const res = await fetch(`${baseUrl}/api/payments${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(opts.headers ?? {}),
    },
    body,
    redirect: "manual",
  });
  const text = await res.text();
  let parsed: AnyRecord = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

// ---------------------------------------------------------------------------
// State assertions
// ---------------------------------------------------------------------------

export type ObservedState = {
  order: AnyRecord;
  payments: [AnyRecord, ...AnyRecord[]];
  batch: AnyRecord;
};

export async function observeState(tranId: string): Promise<ObservedState> {
  if (!mongooseModels) throw new Error("harness not started");
  const order = await mongooseModels.Order.findOne({ tranId }).lean();
  const payments = await mongooseModels.Payment.find({ tranId })
    .sort({ createdAt: 1 })
    .lean();
  const batch = order
    ? await mongooseModels.Batch.findById(order.batchId).lean()
    : null;
  return { order, payments, batch } as unknown as ObservedState;
}
