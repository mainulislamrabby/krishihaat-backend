import "./helpers/env.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ObjectId } from "mongodb";
import { normalizeError } from "../src/errors.js";

/**
 * Server-side batch search/filter/sort integration tests (Challenge 1).
 *
 * - Boots the REAL batch router's public GET /api/batches handler with
 *   server.ts's central error mapping.
 * - Uses only the isolated `krishihaat_test` database (asserted in before()).
 * - All seeded records carry a unique run tag and are deleted in after();
 *   no production data is read or written.
 */

const TEST_DB_NAME = "krishihaat_test";
const TAG = `batchSearch${Date.now()}`;

let server: any = null;
let baseUrl = "";
let dbMod: any = null;

/** Build one complete synthetic batch document for the `batches` collection. */
function makeBatch(overrides: Record<string, unknown>) {
  const cropId = new ObjectId();
  return {
    title: "Synthetic Batch",
    cropId,
    cropName: "Synthetic Crop",
    category: "Fruit",
    operatorId: new ObjectId(),
    operatorEmail: `batch-search-${TAG}@example.test`,
    operatorName: "Test Operator",
    farmName: "Test Farm",
    district: "Rajshahi",
    totalKg: 1000,
    availableKg: 500,
    minOrderKg: 5,
    pricePerKg: 120,
    harvestDate: new Date("2027-06-10T00:00:00Z"),
    description: "Batch-search integration fixture",
    image: "https://example.test/batch.jpg",
    imageAlt: "",
    deliveryCharge: 60,
    status: "open",
    createdAt: new Date("2027-01-01T00:00:00Z"),
    updatedAt: new Date("2027-01-01T00:00:00Z"),
    batchSearchTag: TAG,
    ...overrides,
  };
}

const FIXTURES = [
  // Two equal-priced Rajshahi Mango batches to assert createdAt:-1 tie-break.
  makeBatch({
    title: "Mango Harvest A",
    cropName: "Himsagar Mango",
    farmName: "Rajshahi Farm",
    pricePerKg: 120,
    harvestDate: new Date("2027-06-10T00:00:00Z"),
    createdAt: new Date("2027-01-01T00:00:00Z"),
    updatedAt: new Date("2027-01-01T00:00:00Z"),
  }),
  makeBatch({
    title: "Mango Harvest B",
    cropName: "Himsagar Mango",
    farmName: "Chapainawabganj Farm",
    pricePerKg: 120,
    harvestDate: new Date("2027-06-20T00:00:00Z"),
    createdAt: new Date("2027-01-02T00:00:00Z"),
    updatedAt: new Date("2027-01-02T00:00:00Z"),
  }),
  makeBatch({
    title: "Litchi Harvest",
    cropName: "Litchi",
    category: "Fruit",
    farmName: "Dinajpur Orchard",
    district: "Dinajpur",
    pricePerKg: 220,
    harvestDate: new Date("2027-05-01T00:00:00Z"),
    createdAt: new Date("2027-01-03T00:00:00Z"),
    updatedAt: new Date("2027-01-03T00:00:00Z"),
  }),
  makeBatch({
    title: "Chinigura Rice Harvest",
    cropName: "Chinigura Rice",
    category: "Rice & Grain",
    farmName: "Bogura Growers",
    district: "Bogura",
    pricePerKg: 90,
    harvestDate: new Date("2027-04-15T00:00:00Z"),
    createdAt: new Date("2027-01-04T00:00:00Z"),
    updatedAt: new Date("2027-01-04T00:00:00Z"),
  }),
  makeBatch({
    title: "Regex.* Mango",
    cropName: "Special.*Crop",
    category: "Fruit",
    farmName: "Regex Farm",
    district: "Rajshahi",
    pricePerKg: 180,
    harvestDate: new Date("2027-06-05T00:00:00Z"),
    createdAt: new Date("2027-01-05T00:00:00Z"),
    updatedAt: new Date("2027-01-05T00:00:00Z"),
  }),
  // Non-open batch — must never be returned by GET /api/batches.
  makeBatch({
    title: "Dispatched Mango",
    cropName: "Himsagar Mango",
    farmName: "Rajshahi Farm",
    pricePerKg: 999,
    status: "dispatched",
    createdAt: new Date("2027-01-06T00:00:00Z"),
    updatedAt: new Date("2027-01-06T00:00:00Z"),
  }),
];

/** Only fixtures belonging to this test run (other test DB docs are ignored). */
function seeded(body: any) {
  return (body.batches ?? []).filter((b: any) => b.batchSearchTag === TAG);
}

function titles(body: any) {
  return seeded(body).map((b: any) => b.title);
}

async function get(query = "") {
  const res = await fetch(`${baseUrl}/api/batches${query}`);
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
    "Batch search tests must run against krishihaat_test only",
  );
  await dbMod.connectMongoose();

  // Remove leftovers from an interrupted run of this test only.
  await dbMod.getDb().collection("batches").deleteMany({ batchSearchTag: TAG });
  await dbMod.getDb().collection("batches").insertMany(FIXTURES);

  const routeMod = await import("../src/modules/batch/batch.route.js");
  const app = express();
  app.use(express.json());
  app.use("/api/batches", routeMod.default);
  app.use((err: unknown, _req: any, res: any, next: any) => {
    if (res.headersSent) return next(err);
    const mapped = normalizeError(err);
    if (mapped) {
      res.status(mapped.status).json({ error: mapped.code, message: mapped.message });
      return;
    }
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Something went wrong." });
  });

  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (dbMod) {
    const result = await dbMod
      .getDb()
      .collection("batches")
      .deleteMany({ batchSearchTag: TAG });
    assert.equal(result.deletedCount, FIXTURES.length, "all tagged fixtures cleaned up");
  }
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (dbMod) {
    await dbMod.closeMongoose().catch(() => undefined);
    await dbMod.closeDb().catch(() => undefined);
  }
});

test("default query returns only open batches in createdAt:-1 order with pagination metadata", async () => {
  const res = await get();
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), [
    "batches",
    "page",
    "total",
    "totalPages",
  ]);
  assert.equal(res.body.page, 1);
  assert.ok(res.body.total >= 5);
  assert.ok(res.body.totalPages >= 1);
  assert.deepEqual(titles(res.body), [
    "Regex.* Mango",
    "Chinigura Rice Harvest",
    "Litchi Harvest",
    "Mango Harvest B",
    "Mango Harvest A",
  ]);
  assert.ok(
    !seeded(res.body).some((b: any) => b.status !== "open"),
    "non-open batch excluded",
  );
});

test("search matches title, cropName and farmName case-insensitively", async () => {
  const byTitle = await get("?search=chinigura");
  assert.deepEqual(titles(byTitle.body), ["Chinigura Rice Harvest"]);

  const byCrop = await get("?search=lItChI");
  assert.deepEqual(titles(byCrop.body), ["Litchi Harvest"]);

  const byFarm = await get("?search=CHAPAINAWABGANJ");
  assert.deepEqual(titles(byFarm.body), ["Mango Harvest B"]);

  const mango = await get("?search=mAnGo");
  assert.deepEqual(titles(mango.body), [
    "Regex.* Mango",
    "Mango Harvest B",
    "Mango Harvest A",
  ]);
});

test("regex metacharacters in search are treated literally", async () => {
  const dotStar = await get("?search=.*");
  assert.equal(dotStar.status, 200);
  assert.deepEqual(titles(dotStar.body), ["Regex.* Mango"]);

  const bracket = await get("?search=%5Bbad");
  assert.equal(bracket.status, 200);
  assert.deepEqual(titles(bracket.body), []);
});

test("category filter returns only exact category matches", async () => {
  const res = await get("?category=Rice%20%26%20Grain");
  assert.equal(res.status, 200);
  assert.deepEqual(titles(res.body), ["Chinigura Rice Harvest"]);
});

test("district filter returns only exact district matches", async () => {
  const res = await get("?district=Dinajpur");
  assert.equal(res.status, 200);
  assert.deepEqual(titles(res.body), ["Litchi Harvest"]);
});

test("all four sort options use MongoDB ordering with createdAt:-1 tie-breaking", async () => {
  const priceAsc = await get("?sort=price-asc");
  assert.deepEqual(
    seeded(priceAsc.body).map((b: any) => b.pricePerKg),
    [90, 120, 120, 180, 220],
  );
  assert.equal(titles(priceAsc.body)[1], "Mango Harvest B", "newer tie first");
  assert.equal(titles(priceAsc.body)[2], "Mango Harvest A");

  const priceDesc = await get("?sort=price-desc");
  assert.deepEqual(
    seeded(priceDesc.body).map((b: any) => b.pricePerKg),
    [220, 180, 120, 120, 90],
  );
  assert.equal(titles(priceDesc.body)[2], "Mango Harvest B", "newer tie first");

  const earliest = await get("?sort=earliest");
  assert.deepEqual(titles(earliest.body), [
    "Chinigura Rice Harvest",
    "Litchi Harvest",
    "Regex.* Mango",
    "Mango Harvest A",
    "Mango Harvest B",
  ]);

  const newest = await get("?sort=newest");
  assert.deepEqual(titles(newest.body), [
    "Mango Harvest B",
    "Mango Harvest A",
    "Regex.* Mango",
    "Litchi Harvest",
    "Chinigura Rice Harvest",
  ]);
});

test("combined search, category, district and sort", async () => {
  const res = await get(
    "?search=mango&category=Fruit&district=Rajshahi&sort=price-asc",
  );
  assert.equal(res.status, 200);
  assert.deepEqual(titles(res.body), [
    "Mango Harvest B",
    "Mango Harvest A",
    "Regex.* Mango",
  ]);
});

test("invalid category and sort return 400 INVALID_INPUT", async () => {
  const badCategory = await get("?category=NotACategory");
  assert.equal(badCategory.status, 400);
  assert.equal(badCategory.body.error, "INVALID_INPUT");

  const badSort = await get("?sort=oldest");
  assert.equal(badSort.status, 400);
  assert.equal(badSort.body.error, "INVALID_INPUT");
});

test("overlong search and district return 400 INVALID_INPUT", async () => {
  const longSearch = await get(`?search=${"a".repeat(101)}`);
  assert.equal(longSearch.status, 400);
  assert.equal(longSearch.body.error, "INVALID_INPUT");

  const longDistrict = await get(`?district=${"a".repeat(81)}`);
  assert.equal(longDistrict.status, 400);
  assert.equal(longDistrict.body.error, "INVALID_INPUT");
});

test("repeated query parameters return 400 INVALID_INPUT", async () => {
  for (const query of [
    "?search=a&search=b",
    "?category=Fruit&category=Fruit",
    "?district=Rajshahi&district=Dhaka",
    "?sort=price-asc&sort=price-desc",
  ]) {
    const res = await get(query);
    assert.equal(res.status, 400, `expected 400 for ${query}`);
    assert.equal(res.body.error, "INVALID_INPUT");
  }
});

test("empty query values behave like omitted values", async () => {
  const res = await get("?search=&category=&district=&sort=");
  assert.equal(res.status, 200);
  assert.deepEqual(titles(res.body), [
    "Regex.* Mango",
    "Chinigura Rice Harvest",
    "Litchi Harvest",
    "Mango Harvest B",
    "Mango Harvest A",
  ]);
});

test("unknown status params cannot expose non-open batches", async () => {
  for (const query of [
    "?status=dispatched",
    "?status=delivered",
    "?status=cancelled",
    "?status=delivered&foo=bar",
  ]) {
    const res = await get(query);
    assert.equal(res.status, 200, `expected 200 for ${query}`);
    assert.deepEqual(Object.keys(res.body).sort(), [
      "batches",
      "page",
      "total",
      "totalPages",
    ]);
    assert.equal(seeded(res.body).length, 5, `open fixtures for ${query}`);
    assert.equal(res.body.page, 1);
    assert.ok(
      !seeded(res.body).some((b: any) => b.status !== "open"),
      `non-open batch exposed for ${query}`,
    );
  }
});

test("limit=9 is accepted for compatibility without changing page size", async () => {
  const res = await get("?limit=9");
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), [
    "batches",
    "page",
    "total",
    "totalPages",
  ]);
  assert.equal(res.body.page, 1);
  assert.equal(seeded(res.body).length, 5);
});
