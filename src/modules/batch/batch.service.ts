import { isValidObjectId, type QueryFilter } from "mongoose";
import { Batch } from "./batch.model.js";
import { Crop } from "../crop/crop.model.js";
import {
  ALLOWED_TRANSITIONS,
  type BatchCreateInput,
  type BatchStatus,
  type BatchUpdateInput,
  type IBatch,
} from "./batch.interface.js";
import {
  PUBLIC_BATCH_PAGE_SIZE,
  type BatchListQuery,
} from "./batch.validation.js";
import { getDb, idToMongoId, ObjectId } from "../../db.js";
import { HttpError } from "../../errors.js";

/**
 * Batch business logic. Controllers stay HTTP-only and routes stay
 * middleware-only (same feature-module pattern as the crop module).
 *
 * Ownership: every query is filtered by `operatorId`, derived from the
 * VERIFIED JWT subject (`req.user.id`) — never from request bodies.
 * `operatorEmail` / snapshots are copied from the fresh `user` document
 * at create time, so clients cannot spoof identity fields.
 *
 * The Order module does not exist yet — order side-effects and the
 * deletion guard query the future `batches`-referencing `orders`
 * collection directly through the shared raw driver. A missing
 * collection simply matches nothing. No Order model or module is created
 * here; see `syncOrders` for the documented field contract.
 */

/** The future Order module will own this collection. */
const ORDERS_COLLECTION = "orders";

/** Authoritative operator profile — read fresh from the `user` collection. */
type OperatorProfile = {
  id: string;
  email: string;
  name: string;
  farmName: string;
};

async function loadOperatorProfile(
  operatorId: string,
): Promise<OperatorProfile> {
  // Same `_id` query form as middleware/auth.ts (ObjectId for 24-hex ids).
  const filter = { _id: idToMongoId(operatorId) } as { _id: ObjectId };
  const doc = await getDb().collection("user").findOne(filter);
  const email = typeof doc?.email === "string" ? doc.email : "";
  if (!doc || !email) {
    throw new HttpError(401, "UNAUTHORIZED", "Your account no longer exists.");
  }
  return {
    id: operatorId,
    email,
    name: typeof doc.name === "string" ? doc.name : "",
    farmName: typeof doc.farmName === "string" ? doc.farmName : "",
  };
}

/** Validate a path id → 400 INVALID_ID, else the id string. */
function requireBatchId(id: string | undefined): string {
  if (!id || !isValidObjectId(id)) {
    throw new HttpError(400, "INVALID_ID", "Invalid batch id.");
  }
  return id;
}

/**
 * Authenticated user id → ObjectId for document writes. Better Auth's
 * Mongo adapter always issues 24-hex ids; anything else means the token
 * subject does not match a real account.
 */
function ownerObjectId(authId: string): ObjectId {
  if (!isValidObjectId(authId)) {
    throw new HttpError(401, "UNAUTHORIZED", "Your account no longer exists.");
  }
  return new ObjectId(authId);
}

/**
 * Crop gate for create/update: valid id → exists → active.
 * Snapshot fields (cropName/category) are taken from the returned doc.
 */
async function requireActiveCrop(cropId: string) {
  if (!isValidObjectId(cropId)) {
    throw new HttpError(400, "INVALID_ID", "Invalid crop id.");
  }
  const crop = await Crop.findById(cropId).lean();
  if (!crop) {
    throw new HttpError(404, "CROP_NOT_FOUND", "Crop not found.");
  }
  if (!crop.isActive) {
    throw new HttpError(
      409,
      "CROP_INACTIVE",
      "This crop is inactive and cannot be used for batches.",
    );
  }
  return crop;
}

/** 404 when the batch does not exist OR belongs to another operator. */
function notFound(): HttpError {
  return new HttpError(404, "BATCH_NOT_FOUND", "Batch not found.");
}

// ---------------------------------------------------------------------------
// Public (unauthenticated) reads — open batches only.
// ---------------------------------------------------------------------------

/** Escape regex metacharacters so user search text is always literal. */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Deterministic MongoDB sort documents for each public sort option. */
const PUBLIC_BATCH_SORTS = {
  "price-asc": { pricePerKg: 1 as const, createdAt: -1 as const },
  "price-desc": { pricePerKg: -1 as const, createdAt: -1 as const },
  earliest: { harvestDate: 1 as const, createdAt: -1 as const },
  newest: { harvestDate: -1 as const, createdAt: -1 as const },
} as const;

/** Build the Challenge 1 open-batch filter (shared by count and page query). */
function buildOpenBatchFilter(query: Partial<BatchListQuery>): QueryFilter<IBatch> {
  const filter: QueryFilter<IBatch> = { status: "open" };

  if (query.category) {
    filter.category = query.category;
  }
  if (query.district) {
    filter.district = query.district;
  }
  if (query.search) {
    const rx = new RegExp(escapeRegex(query.search), "i");
    filter.$or = [{ title: rx }, { cropName: rx }, { farmName: rx }];
  }
  return filter;
}

/** Resolve the Challenge 1 deterministic sort document. */
function resolveOpenBatchSort(query: Partial<BatchListQuery>) {
  return query.sort
    ? PUBLIC_BATCH_SORTS[query.sort]
    : { createdAt: -1 as const };
}

/**
 * Server-side search, filter, sort and pagination for public open batches.
 *
 * `status: "open"` is always enforced here — query parameters can never
 * expose dispatched/delivered/cancelled batches. All criteria are applied
 * in MongoDB; no client-side filtering, sorting or slicing is needed.
 */
export async function listOpenBatches(query: Partial<BatchListQuery> = {}) {
  const filter = buildOpenBatchFilter(query);
  const sort = resolveOpenBatchSort(query);
  const page = query.page ?? 1;

  const [total, batches] = await Promise.all([
    Batch.countDocuments(filter),
    Batch.find(filter)
      .sort(sort)
      .skip((page - 1) * PUBLIC_BATCH_PAGE_SIZE)
      .limit(PUBLIC_BATCH_PAGE_SIZE)
      .lean(),
  ]);

  return {
    batches,
    total,
    page,
    totalPages: Math.max(1, Math.ceil(total / PUBLIC_BATCH_PAGE_SIZE)),
  };
}

/**
 * Read-only metadata for public filter dropdowns: distinct districts and
 * categories plus the total count of open batches. Lets the frontend keep
 * complete filter options after the main endpoint becomes paginated.
 */
export async function getOpenBatchOptions() {
  const filter: QueryFilter<IBatch> = { status: "open" };
  const [districts, categories, totalPublished] = await Promise.all([
    Batch.distinct("district", filter),
    Batch.distinct("category", filter),
    Batch.countDocuments(filter),
  ]);
  return {
    districts: (districts as string[]).sort(),
    categories: (categories as string[]).sort(),
    totalPublished,
  };
}

export async function getOpenBatch(id: string) {
  const _id = requireBatchId(id);
  const batch = await Batch.findOne({ _id, status: "open" }).lean();
  if (!batch) throw notFound();
  return batch;
}

// ---------------------------------------------------------------------------
// Operator reads — own batches only.
// ---------------------------------------------------------------------------

export async function listOperatorBatches(operatorAuthId: string) {
  const operatorId = idToMongoId(operatorAuthId);
  return Batch.find({ operatorId }).sort({ createdAt: -1 }).lean();
}

export async function getOperatorBatch(operatorAuthId: string, id: string) {
  const _id = requireBatchId(id);
  const operatorId = idToMongoId(operatorAuthId);
  const batch = await Batch.findOne({ _id, operatorId }).lean();
  if (!batch) throw notFound();
  return batch;
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export async function createBatch(
  operatorAuthId: string,
  input: BatchCreateInput,
) {
  const profile = await loadOperatorProfile(operatorAuthId);
  const crop = await requireActiveCrop(input.cropId);

  return Batch.create({
    title: input.title,
    cropId: crop._id,
    cropName: crop.name,
    category: crop.category,
    // Ownership + snapshots from the authenticated record — NOT the body.
    operatorId: ownerObjectId(operatorAuthId),
    operatorEmail: profile.email,
    operatorName: profile.name,
    farmName: profile.farmName,
    district: input.district,
    totalKg: input.totalKg,
    // Server-initialized inventory: a fresh batch is fully available.
    availableKg: input.totalKg,
    minOrderKg: input.minOrderKg,
    pricePerKg: input.pricePerKg,
    harvestDate: input.harvestDate,
    description: input.description,
    image: input.image,
    imageAlt: input.imageAlt ?? "",
    deliveryCharge: input.deliveryCharge,
    // Server-set status — clients may not choose it.
    status: "open" as BatchStatus,
  });
}

// ---------------------------------------------------------------------------
// Edit (open batches only, owner only)
// ---------------------------------------------------------------------------

export async function updateBatch(
  operatorAuthId: string,
  id: string,
  patch: BatchUpdateInput,
) {
  const _id = requireBatchId(id);
  const operatorId = idToMongoId(operatorAuthId);
  const batch = await Batch.findOne({ _id, operatorId });
  if (!batch) throw notFound();
  if (batch.status !== "open") {
    throw new HttpError(
      409,
      "BATCH_NOT_EDITABLE",
      "Only open batches can be edited.",
    );
  }

  const { cropId, ...rest } = patch;

  // Optional crop change — same exists+active gate as create; snapshots
  // are refreshed so the frontend never shows stale crop information.
  if (cropId !== undefined) {
    const crop = await requireActiveCrop(cropId);
    batch.cropId = crop._id;
    batch.cropName = crop.name;
    batch.category = crop.category;
  }

  // Inventory consistency: sold/committed = total - available. The total
  // may never drop below it, and when the total changes the available
  // amount is rebalanced so the invariant is preserved.
  const sold = Math.max(0, batch.totalKg - batch.availableKg);
  if (rest.totalKg !== undefined && rest.totalKg < sold) {
    throw new HttpError(
      409,
      "BATCH_INVENTORY_CONFLICT",
      `Total quantity cannot be lower than the ${sold} kg already sold or committed.`,
    );
  }

  // `rest` only contains editable fields — zod stripped everything else
  // and `rejectServerManagedFields` already rejected sensitive attempts.
  Object.assign(batch, rest);
  if (rest.totalKg !== undefined) {
    batch.availableKg = batch.totalKg - sold;
  }

  // Cross-field rule against the MERGED document (covers patches that
  // change only one of the two quantities).
  if (batch.minOrderKg > batch.totalKg) {
    throw new HttpError(
      400,
      "INVALID_INPUT",
      "Minimum order quantity cannot exceed the total quantity.",
    );
  }

  await batch.save(); // runs schema validators (required, enum, URL)
  return batch;
}

// ---------------------------------------------------------------------------
// Delete (owner, open only, no confirmed orders)
// ---------------------------------------------------------------------------

export async function deleteBatch(operatorAuthId: string, id: string) {
  const _id = requireBatchId(id);
  const operatorId = idToMongoId(operatorAuthId);
  const batch = await Batch.findOne({ _id, operatorId });
  if (!batch) throw notFound();
  if (batch.status !== "open") {
    throw new HttpError(
      409,
      "BATCH_NOT_EDITABLE",
      "Only open batches can be deleted.",
    );
  }

  const referenced = await confirmedOrdersReference(_id);
  if (referenced) {
    throw new HttpError(
      409,
      "BATCH_HAS_ORDERS",
      "This batch has confirmed orders and cannot be deleted. Cancel the batch instead — cancelling also moves its orders to cancelled.",
    );
  }

  await Batch.deleteOne({ _id });
  return { id: String(_id), title: batch.title };
}

/**
 * True when a confirmed order references this batch. Matches both the
 * ObjectId and string form and is safe when the `orders` collection does
 * not exist yet (the Order module is a later task — nothing is created).
 */
async function confirmedOrdersReference(batchId: string): Promise<boolean> {
  const oid = new ObjectId(batchId);
  const order = await getDb()
    .collection(ORDERS_COLLECTION)
    .findOne({
      batchId: { $in: [oid, batchId] },
      status: "confirmed",
    });
  return order !== null;
}

// ---------------------------------------------------------------------------
// Status transitions (owner only, controlled state machine)
// ---------------------------------------------------------------------------

export async function changeBatchStatus(
  operatorAuthId: string,
  id: string,
  target: BatchStatus,
) {
  const _id = requireBatchId(id);
  const operatorId = idToMongoId(operatorAuthId);
  const batch = await Batch.findOne({ _id, operatorId });
  if (!batch) throw notFound();

  const allowed = ALLOWED_TRANSITIONS[batch.status];
  if (!allowed.includes(target)) {
    throw new HttpError(
      409,
      "INVALID_STATUS_TRANSITION",
      `Cannot change batch status from "${batch.status}" to "${target}".`,
    );
  }

  // Conditional write: the filter re-checks the status we validated
  // against, so two racing transitions cannot both apply.
  const result = await Batch.updateOne(
    { _id, operatorId, status: batch.status },
    { $set: { status: target } },
  );
  if (result.matchedCount === 0) {
    throw new HttpError(
      409,
      "INVALID_STATUS_TRANSITION",
      `Cannot change batch status from "${batch.status}" to "${target}".`,
    );
  }

  // Order side-effects — see syncOrders for the documented field
  // contract with the future Order module. Each sync touches ONLY
  // orders of this batch in the expected source status.
  if (target === "dispatched") {
    await syncOrders(_id, "confirmed", { status: "dispatched" });
  } else if (target === "cancelled") {
    await syncOrders(_id, "confirmed", {
      status: "cancelled",
      paymentStatus: "refund_pending",
    });
  } else if (target === "delivered") {
    await syncOrders(_id, "dispatched", { status: "delivered" });
  }

  return Batch.findOne({ _id, operatorId }).lean();
}

/**
 * Best-effort order synchronization for the future Order module.
 *
 * ── Documented field contract (the Order module must honor it) ────────
 * - `batchId`  — ObjectId referencing the batch. The string form is
 *                also matched for tolerance.
 * - `status`   — order lifecycle. Only orders of THIS batch in
 *                `fromStatus` are modified; orders in any other status
 *                and orders of other batches are never touched:
 *                  batch dispatched: "confirmed"  → "dispatched"
 *                  batch cancelled:  "confirmed"  → "cancelled"
 *                                     + `paymentStatus: "refund_pending"`
 *                  batch delivered:  "dispatched" → "delivered"
 *                No fake order records are ever written.
 * - `paymentStatus` — payment/refund state. Cancellation sets
 *                "refund_pending" here; actual refund processing belongs
 *                to the future Payment module (out of scope until then).
 *
 * ── Reliability limitation (to be fixed during Order/Payment
 *    integration) ─────────────────────────────────────────────────────
 * The sync runs AFTER the batch transition has already been persisted
 * and is intentionally best-effort: no transactions are used, and the
 * `orders` collection may not exist yet (updateMany then matches
 * nothing and creates nothing). Failures are NEVER silently swallowed —
 * they are logged with context (message only, no payloads) — but they
 * do not roll the batch state back. The Order module must therefore be
 * able to reconcile order state against batch status when it lands.
 */
async function syncOrders(
  batchId: string,
  fromStatus: string,
  update: Record<string, unknown>,
): Promise<void> {
  try {
    const oid = new ObjectId(batchId);
    await getDb()
      .collection(ORDERS_COLLECTION)
      .updateMany(
        {
          batchId: { $in: [oid, batchId] },
          status: fromStatus,
        },
        { $set: update },
      );
  } catch (err) {
    console.error(
      `Batch order sync (${fromStatus} → ${String(update.status ?? "?")}) failed:`,
      err instanceof Error ? err.message : err,
    );
  }
}
