import "./helpers/env.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ObjectId } from "mongodb";
import { normalizeError } from "../src/errors.js";

/**
 * Server-side batch pagination integration tests (Challenge 3).
 *
 * - Boots the REAL batch router (public GET /api/batches and
 *   GET /api/batches/options) with server.ts's central error mapping.
 * - Uses only the isolated `krishihaat_test` database (asserted in before()).
 * - 20 open + 2 non-open tagged fixtures; after() deletes only those fixtures.
 */

const TEST_DB_NAME = "krishihaat_test";
const TAG = `batchPagination${Date.now()}`;
const PAGE_SIZE = 9;

const OPEN_COUNT = 20;
const FIXTURES: any[] = [];

/** Build one complete synthetic batch document for the `batches` collection. */
function makeBatch(overrides: Record<string, unknown>) {
  return {
    title: "Pagination Fixture",
    cropId: new ObjectId(),
    cropName: "Test Crop",
    category: "Fruit",
    operatorId: new ObjectId(),
    operatorEmail: `batch-pagination-${TAG}@example.test`,
    operatorName: "Test Operator",
    // Unique search token keeps these fixtures isolated from other suites
    // that run concurrently against krishihaat_test.
    farmName: `${TAG} Farm`,
    district: "Rajshahi",
    totalKg: 1000,
    availableKg: 500,
    minOrderKg: 5,
    pricePerKg: 100,
    harvestDate: new Date("2027-06-01T00:00:00Z"),
    description: "Batch-pagination integration fixture",
    image: "https://example.test/batch.jpg",
    imageAlt: "",
    deliveryCharge: 60,
    status: "open",
    createdAt: new Date("2027-01-01T00:00:00Z"),
    updatedAt: new Date("2027-01-01T00:00:00Z"),
    batchPaginationTag: TAG,
    ...overrides,
  };
}

for (let i = 1; i <= OPEN_COUNT; i += 1) {
  const created = new Date(Date.UTC(2027, 0, 1, 0, i, 0));
  const harvest = new Date(Date.UTC(2027, 5, i, 0, 0, 0));
  FIXTURES.push(
    makeBatch({
      title: `Page Test Batch ${String(i).padStart(2, "0")}`,
      cropName: i <= 10 ? "Himsagar Mango" : "Litchi",
      category: i <= 12 ? "Fruit" : "Rice & Grain",
      district: i <= 10 ? "Rajshahi" : "Dinajpur",
      pricePerKg: 100 + i * 10,
      harvestDate: harvest,
      createdAt: created,
      updatedAt: created,
    }),
  );
}

// Non-open fixtures must never appear in results, total, or options.
FIXTURES.push(
  makeBatch({
    title: "Hidden Dispatched Batch",
    category: "Spice",
    district: "HiddenDistrict",
    status: "dispatched",
    pricePerKg: 9999,
    createdAt: new Date(Date.UTC(2027, 0, 2, 0, 0, 0)),
    updatedAt: new Date(Date.UTC(2027, 0, 2, 0, 0, 0)),
  }),
  makeBatch({
    title: "Hidden Cancelled Batch",
    category: "Spice",
    district: "HiddenDistrict",
    status: "cancelled",
    pricePerKg: 9999,
    createdAt: new Date(Date.UTC(2027, 0, 2, 1, 0, 0)),
    updatedAt: new Date(Date.UTC(2027, 0, 2, 1, 0, 0)),
  }),
);

let server: any = null;
let baseUrl = "";
let dbMod: any = null;

function seeded(body: any) {
  return (body.batches ?? []).filter(
    (b: any) => b.batchPaginationTag === TAG,
  );
}

function titles(body: any) {
  return seeded(body).map((b: any) => b.title);
}

const TAGGED = `?search=${TAG}`;

async function get(query = "") {
  const res = await fetch(`${baseUrl}/api/batches${query}`);
  const body: any = await res.json();
  return { status: res.status, body };
}

async function getOptions() {
  const res = await fetch(`${baseUrl}/api/batches/options`);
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
    "Pagination tests must run against krishihaat_test only",
  );
  await dbMod.connectMongoose();

  await dbMod
    .getDb()
    .collection("batches")
    .deleteMany({ batchPaginationTag: TAG });
  await dbMod.getDb().collection("batches").insertMany(FIXTURES);

  const routeMod = await import("../src/modules/batch/batch.route.js");
  const app = express();
  app.use(express.json());
  app.use("/api/batches", routeMod.default);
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
    const result = await dbMod
      .getDb()
      .collection("batches")
      .deleteMany({ batchPaginationTag: TAG });
    assert.equal(
      result.deletedCount,
      FIXTURES.length,
      "all tagged pagination fixtures cleaned up",
    );
  }
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (dbMod) {
    await dbMod.closeMongoose().catch(() => undefined);
    await dbMod.closeDb().catch(() => undefined);
  }
});

test("default page request returns 9 batches, total 20, page 1, totalPages 3 with exact response keys", async () => {
  const res = await get(TAGGED);
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), [
    "batches",
    "page",
    "total",
    "totalPages",
  ]);
  assert.equal(res.body.total, OPEN_COUNT);
  assert.equal(res.body.page, 1);
  assert.equal(res.body.totalPages, 3);
  assert.equal(seeded(res.body).length, PAGE_SIZE);
  assert.deepEqual(titles(res.body), [
    "Page Test Batch 20",
    "Page Test Batch 19",
    "Page Test Batch 18",
    "Page Test Batch 17",
    "Page Test Batch 16",
    "Page Test Batch 15",
    "Page Test Batch 14",
    "Page Test Batch 13",
    "Page Test Batch 12",
  ]);
});

test("pages 1, 2 and 3 contain 9, 9 and 2 non-overlapping records in default order", async () => {
  const p1 = await get(`${TAGGED}&page=1`);
  const p2 = await get(`${TAGGED}&page=2`);
  const p3 = await get(`${TAGGED}&page=3`);

  assert.equal(p1.body.total, OPEN_COUNT);
  assert.equal(p2.body.total, OPEN_COUNT);
  assert.equal(p3.body.total, OPEN_COUNT);
  assert.equal(p2.body.page, 2);
  assert.equal(p3.body.page, 3);
  assert.equal(p2.body.totalPages, 3);
  assert.equal(p3.body.totalPages, 3);

  assert.equal(seeded(p1.body).length, 9);
  assert.equal(seeded(p2.body).length, 9);
  assert.equal(seeded(p3.body).length, 2);

  const all = [...titles(p1.body), ...titles(p2.body), ...titles(p3.body)];
  assert.equal(new Set(all).size, OPEN_COUNT, "pages must not overlap");
  assert.equal(all.length, OPEN_COUNT);
  assert.deepEqual(titles(p3.body), [
    "Page Test Batch 02",
    "Page Test Batch 01",
  ]);
});

test("behavior beyond the final page returns empty batches with accurate metadata", async () => {
  const res = await get(`${TAGGED}&page=4`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.batches, []);
  assert.equal(res.body.total, OPEN_COUNT);
  assert.equal(res.body.page, 4);
  assert.equal(res.body.totalPages, 3);
});

test("combined search/category/district/sort/page works with accurate metadata", async () => {
  // Batches 1..10 are Rajshahi Fruit; price-asc sorts by 110..200.
  const p1 = await get(
    `${TAGGED}&category=Fruit&district=Rajshahi&sort=price-asc&page=1`,
  );
  const p2 = await get(
    `${TAGGED}&category=Fruit&district=Rajshahi&sort=price-asc&page=2`,
  );

  assert.equal(p1.status, 200);
  assert.equal(p1.body.total, 10);
  assert.equal(p1.body.totalPages, 2);
  assert.equal(seeded(p1.body).length, 9);
  assert.equal(
    seeded(p1.body)[0].title,
    "Page Test Batch 01",
    "price-asc preserved",
  );
  assert.equal(p2.body.total, 10);
  assert.equal(p2.body.totalPages, 2);
  assert.deepEqual(titles(p2.body), ["Page Test Batch 10"]);

  const combined = await get(
    `${TAGGED}&category=Fruit&sort=price-desc&page=2`,
  );
  assert.equal(combined.status, 200);
  assert.equal(combined.body.total, 12);
  assert.equal(combined.body.totalPages, 2);
  assert.equal(seeded(combined.body).length, 3);
});

test("zero matching results return total 0, totalPages 1 and empty batches", async () => {
  const res = await get("?search=nonexistent-batch-search-token");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.batches, []);
  assert.equal(res.body.total, 0);
  assert.equal(res.body.page, 1);
  assert.equal(res.body.totalPages, 1);
});

test("invalid page values return 400 INVALID_INPUT", async () => {
  for (const query of [
    "?page=0",
    "?page=-1",
    "?page=1.5",
    "?page=abc",
    "?page=1&page=2",
  ]) {
    const res = await get(query);
    assert.equal(res.status, 400, `expected 400 for ${query}`);
    assert.equal(res.body.error, "INVALID_INPUT");
  }
});

test("unsupported limit values return 400 INVALID_INPUT", async () => {
  for (const query of [
    "?limit=10",
    "?limit=20",
    "?limit=all",
    "?limit=0",
    "?limit=9&limit=9",
  ]) {
    const res = await get(query);
    assert.equal(res.status, 400, `expected 400 for ${query}`);
    assert.equal(res.body.error, "INVALID_INPUT");
  }
});

test("limit=9 remains compatible with Challenge 1 callers", async () => {
  const res = await get(`${TAGGED}&limit=9&page=2`);
  assert.equal(res.status, 200);
  assert.equal(res.body.page, 2);
  assert.equal(res.body.total, OPEN_COUNT);
  assert.equal(res.body.totalPages, 3);
  assert.equal(seeded(res.body).length, 9);
});

test("non-open batches are excluded from results, counts and options", async () => {
  for (const query of [
    TAGGED,
    `${TAGGED}&page=1`,
    `${TAGGED}&page=2`,
    `${TAGGED}&page=3`,
    "?search=Hidden",
  ]) {
    const res = await get(query);
    assert.equal(res.status, 200);
    assert.equal(
      res.body.total,
      query === "?search=Hidden" ? 0 : OPEN_COUNT,
    );
    assert.ok(
      !titles(res.body).some((title: string) => title.includes("Hidden")),
      `non-open batch appeared for ${query}`,
    );
  }

  const opts = await getOptions();
  assert.equal(opts.status, 200);
  assert.deepEqual(Object.keys(opts.body).sort(), [
    "categories",
    "districts",
    "totalPublished",
  ]);
  assert.ok(opts.body.districts.includes("Rajshahi"));
  assert.ok(opts.body.districts.includes("Dinajpur"));
  assert.ok(opts.body.categories.includes("Fruit"));
  assert.ok(opts.body.categories.includes("Rice & Grain"));
  assert.ok(!opts.body.districts.includes("HiddenDistrict"));
  assert.ok(!opts.body.categories.includes("Spice"));
  assert.ok(opts.body.totalPublished >= OPEN_COUNT);
});
