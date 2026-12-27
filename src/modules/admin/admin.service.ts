import { getDb, idToMongoId, ObjectId } from "../../db.js";
import { HttpError } from "../../errors.js";
import type { BatchStatus } from "../batch/batch.interface.js";

/**
 * Admin dashboard data access (Task 19).
 *
 * Reads only the existing `user`, `crops`, `batches`, `orders` and `payments`
 * collections of the shared `krishihaat` database.
 * Better Auth's `user` collection IS the application's users collection;
 * every user response is mapped through an explicit field whitelist so no
 * password hash, token, or session field can ever leave the server.
 */

type AdminRole = "user" | "operator" | "admin";

export type AdminUserDto = {
  id: string;
  name: string;
  email: string;
  role: AdminRole;
  phone: string;
  district: string;
  address: string;
  farmName: string;
  isVerified: boolean;
  createdAt: Date | null;
  updatedAt: Date | null;
};

const USER_PROJECTION = {
  _id: 1,
  name: 1,
  email: 1,
  role: 1,
  phone: 1,
  district: 1,
  address: 1,
  farmName: 1,
  isVerified: 1,
  createdAt: 1,
  updatedAt: 1,
} as const;

function toUserDto(doc: Record<string, unknown>): AdminUserDto {
  const role: AdminRole =
    doc.role === "operator" || doc.role === "admin" ? doc.role : "user";
  return {
    id: String(doc._id),
    name: typeof doc.name === "string" ? doc.name : "",
    email: typeof doc.email === "string" ? doc.email : "",
    role,
    phone: typeof doc.phone === "string" ? doc.phone : "",
    district: typeof doc.district === "string" ? doc.district : "",
    address: typeof doc.address === "string" ? doc.address : "",
    farmName: typeof doc.farmName === "string" ? doc.farmName : "",
    isVerified: doc.isVerified === true,
    createdAt: doc.createdAt instanceof Date ? doc.createdAt : null,
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt : null,
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True only when Task 14's `payments` collection actually exists. */
async function paymentsCollectionExists(): Promise<boolean> {
  const collections = await getDb()
    .listCollections({ name: "payments" }, { nameOnly: true })
    .toArray();
  return collections.length > 0;
}

/**
 * Aggregate valid revenue from real payment records only (`status: "VALID"`).
 * Failed/cancelled payments never contribute. Returns honest zeros while
 * payment integration is deferred (no payments collection).
 */
async function validPaymentTotals(): Promise<{
  validRevenueBdt: number;
  validPaymentCount: number;
  paymentIntegrationPending: boolean;
}> {
  if (!(await paymentsCollectionExists())) {
    return {
      validRevenueBdt: 0,
      validPaymentCount: 0,
      paymentIntegrationPending: true,
    };
  }

  const agg = await getDb()
    .collection("payments")
    .aggregate<{
      _id: null;
      validRevenueBdt: number;
      validPaymentCount: number;
    }>([
      { $match: { status: "VALID" } },
      {
        $group: {
          _id: null,
          validRevenueBdt: { $sum: { $ifNull: ["$amount", 0] } },
          validPaymentCount: { $sum: 1 },
        },
      },
    ])
    .toArray();

  const totals = agg[0] ?? { validRevenueBdt: 0, validPaymentCount: 0 };
  return {
    validRevenueBdt: Number(totals.validRevenueBdt) || 0,
    validPaymentCount: Number(totals.validPaymentCount) || 0,
    paymentIntegrationPending: false,
  };
}

export type AdminMonthlyPoint = {
  month: string;
  orders: number;
  validRevenueBdt: number;
};

/**
 * Real monthly activity from MongoDB aggregations: order counts by
 * `createdAt` month and valid-payment revenue (BDT) by `createdAt` month.
 * Returns a continuous UTC month window with honest zeros for empty months.
 * Failed/cancelled payments never contribute to revenue.
 */
async function monthlyActivity(months: number): Promise<AdminMonthlyPoint[]> {
  const db = getDb();
  const now = new Date();
  const start = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1),
  );
  const monthFormat = {
    $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "UTC" },
  };

  const [orderAgg, paymentAgg] = await Promise.all([
    db
      .collection("orders")
      .aggregate<{ _id: string; orders: number }>([
        { $match: { createdAt: { $gte: start } } },
        { $group: { _id: monthFormat, orders: { $sum: 1 } } },
      ])
      .toArray(),
    db
      .collection("payments")
      .aggregate<{ _id: string; validRevenueBdt: number }>([
        { $match: { status: "VALID", createdAt: { $gte: start } } },
        {
          $group: {
            _id: monthFormat,
            validRevenueBdt: { $sum: { $ifNull: ["$amount", 0] } },
          },
        },
      ])
      .toArray(),
  ]);

  const orderByMonth = new Map(
    orderAgg.map((row) => [row._id, Number(row.orders) || 0]),
  );
  const revenueByMonth = new Map(
    paymentAgg.map((row) => [row._id, Number(row.validRevenueBdt) || 0]),
  );

  const points: AdminMonthlyPoint[] = [];
  for (let i = 0; i < months; i += 1) {
    const date = new Date(
      Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1),
    );
    const month = `${date.getUTCFullYear()}-${String(
      date.getUTCMonth() + 1,
    ).padStart(2, "0")}`;
    points.push({
      month,
      orders: orderByMonth.get(month) ?? 0,
      validRevenueBdt: revenueByMonth.get(month) ?? 0,
    });
  }
  return points;
}

/** Admin overview statistics backed by MongoDB aggregations. */
export async function getAdminStats(months = 12) {
  const db = getDb();

  const [userAgg, cropAgg, batchAgg, orderAgg, payments, monthly] = await Promise.all([
    db
      .collection("user")
      .aggregate<{
        _id: null;
        totalUsers: number;
        totalOperators: number;
        pendingOperatorVerifications: number;
      }>([
        {
          $group: {
            _id: null,
            totalUsers: { $sum: 1 },
            totalOperators: {
              $sum: { $cond: [{ $eq: ["$role", "operator"] }, 1, 0] },
            },
            pendingOperatorVerifications: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$role", "operator"] },
                      { $ne: ["$isVerified", true] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ])
      .toArray(),
    db
      .collection("crops")
      .aggregate<{ _id: null; totalCrops: number }>([
        { $group: { _id: null, totalCrops: { $sum: 1 } } },
      ])
      .toArray(),
    db
      .collection("batches")
      .aggregate<{ _id: null; totalBatches: number; openBatches: number }>([
        {
          $group: {
            _id: null,
            totalBatches: { $sum: 1 },
            openBatches: {
              $sum: { $cond: [{ $eq: ["$status", "open"] }, 1, 0] },
            },
          },
        },
      ])
      .toArray(),
    db
      .collection("orders")
      .aggregate<{ _id: null; totalOrders: number }>([
        { $group: { _id: null, totalOrders: { $sum: 1 } } },
      ])
      .toArray(),
    validPaymentTotals(),
    monthlyActivity(months),
  ]);

  const users = userAgg[0] ?? {
    totalUsers: 0,
    totalOperators: 0,
    pendingOperatorVerifications: 0,
  };
  const crops = cropAgg[0] ?? { totalCrops: 0 };
  const batches = batchAgg[0] ?? { totalBatches: 0, openBatches: 0 };
  const orders = orderAgg[0] ?? { totalOrders: 0 };

  return {
    stats: {
      totalUsers: Number(users.totalUsers) || 0,
      totalOperators: Number(users.totalOperators) || 0,
      pendingOperatorVerifications: Number(users.pendingOperatorVerifications) || 0,
      totalCrops: Number(crops.totalCrops) || 0,
      totalBatches: Number(batches.totalBatches) || 0,
      openBatches: Number(batches.openBatches) || 0,
      totalOrders: Number(orders.totalOrders) || 0,
      validPaymentRevenueBdt: payments.validRevenueBdt,
    },
    validPaymentCount: payments.validPaymentCount,
    revenueBasis: "valid_payments_only",
    paymentIntegrationPending: payments.paymentIntegrationPending,
    monthly,
    chartBasis: {
      orders: "orders.createdAt",
      revenue: "valid_payments_only",
      timezone: "UTC",
    },
  };
}

/** Paginated, safely projected list of registered Better Auth users. */
export async function listAdminUsers(opts: {
  page: number;
  limit: number;
  role?: AdminRole;
  verification?: "verified" | "unverified";
  search?: string;
}) {
  const filter: Record<string, unknown> = {};
  if (opts.role) filter.role = opts.role;
  // Verification filters are operator-specific, matching the UI labels.
  if (opts.verification === "verified") {
    filter.role = "operator";
    filter.isVerified = true;
  }
  if (opts.verification === "unverified") {
    filter.role = "operator";
    filter.isVerified = { $ne: true };
  }
  if (opts.search) {
    const rx = { $regex: escapeRegex(opts.search), $options: "i" };
    filter.$or = [
      { name: rx },
      { email: rx },
      { phone: rx },
      { district: rx },
      { farmName: rx },
    ];
  }

  const skip = (opts.page - 1) * opts.limit;
  const [docs, total] = await Promise.all([
    getDb()
      .collection("user")
      .find(filter, { projection: USER_PROJECTION })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(opts.limit)
      .toArray(),
    getDb().collection("user").countDocuments(filter),
  ]);

  return {
    users: docs.map((doc) => toUserDto(doc as Record<string, unknown>)),
    meta: {
      total,
      page: opts.page,
      limit: opts.limit,
      totalPages: Math.max(1, Math.ceil(total / opts.limit)),
    },
  };
}

/**
 * Verify or revoke verification for an eligible operator.
 * Never changes the target's role or any authentication field, and never
 * allows an admin to modify their own account.
 */
export async function setOperatorVerification(
  adminAuthId: string,
  targetId: string,
  isVerified: boolean,
) {
  if (!/^[0-9a-f]{24}$/i.test(targetId)) {
    throw new HttpError(400, "INVALID_ID", "Invalid user id.");
  }
  if (String(idToMongoId(adminAuthId)) === targetId) {
    throw new HttpError(
      403,
      "FORBIDDEN",
      "You cannot change your own verification status.",
    );
  }

  const users = getDb().collection("user");
  const filter = { _id: new ObjectId(targetId) };
  const existing = await users.findOne(filter);
  if (!existing) {
    throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
  }
  if (existing.role !== "operator") {
    throw new HttpError(
      409,
      "NOT_ELIGIBLE",
      "Only operator accounts can be verified or have verification revoked.",
    );
  }

  const updated = await users.findOneAndUpdate(
    filter,
    { $set: { isVerified, updatedAt: new Date() } },
    { projection: USER_PROJECTION, returnDocument: "after" },
  );
  if (!updated) {
    throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
  }
  return toUserDto(updated as Record<string, unknown>);
}

/** Paginated list of batches across all operators and all statuses. */
export async function listAdminBatches(opts: {
  page: number;
  limit: number;
  status?: BatchStatus;
  search?: string;
}) {
  const filter: Record<string, unknown> = {};
  if (opts.status) filter.status = opts.status;
  if (opts.search) {
    const rx = { $regex: escapeRegex(opts.search), $options: "i" };
    filter.$or = [
      { title: rx },
      { cropName: rx },
      { operatorName: rx },
      { operatorEmail: rx },
      { farmName: rx },
      { district: rx },
    ];
  }

  const skip = (opts.page - 1) * opts.limit;
  const [batches, total] = await Promise.all([
    getDb()
      .collection("batches")
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(opts.limit)
      .toArray(),
    getDb().collection("batches").countDocuments(filter),
  ]);

  return {
    batches,
    meta: {
      total,
      page: opts.page,
      limit: opts.limit,
      totalPages: Math.max(1, Math.ceil(total / opts.limit)),
    },
  };
}

type AdminPaymentDto = {
  id: string;
  tranId: string;
  orderId: string;
  buyerEmail: string;
  operatorEmail: string;
  cropName: string;
  amount: number;
  currency: string;
  status: string;
  createdAt: Date | null;
};

function toPaymentDto(doc: Record<string, unknown>): AdminPaymentDto {
  return {
    id: String(doc._id),
    tranId: typeof doc.tranId === "string" ? doc.tranId : "",
    orderId:
      typeof doc.orderId === "string"
        ? doc.orderId
        : doc.orderId
          ? String(doc.orderId)
          : "",
    buyerEmail: typeof doc.buyerEmail === "string" ? doc.buyerEmail : "",
    operatorEmail: typeof doc.operatorEmail === "string" ? doc.operatorEmail : "",
    cropName: typeof doc.cropName === "string" ? doc.cropName : "",
    amount: Number(doc.amount) || 0,
    currency: typeof doc.currency === "string" ? doc.currency : "BDT",
    status: typeof doc.status === "string" ? doc.status : "",
    createdAt: doc.createdAt instanceof Date ? doc.createdAt : null,
  };
}

/**
 * Real payment records only. Revenue aggregates over `status: "VALID"`
 * payments; while no `payments` collection exists yet this returns an
 * explicit integration-pending state with zero revenue and no fabricated
 * transactions.
 */
export async function listAdminPayments(opts: { page: number; limit: number }) {
  const totals = await validPaymentTotals();
  const base = {
    validRevenueBdt: totals.validRevenueBdt,
    validPaymentCount: totals.validPaymentCount,
    revenueBasis: "valid_payments_only",
    paymentIntegrationPending: totals.paymentIntegrationPending,
  };
  const meta = {
    total: totals.validPaymentCount,
    page: opts.page,
    limit: opts.limit,
    totalPages: 1,
  };

  if (totals.paymentIntegrationPending) {
    return {
      payments: [],
      meta,
      ...base,
      message:
        "Online payment integration is not connected yet. No payment records or revenue are available.",
    };
  }

  const skip = (opts.page - 1) * opts.limit;
  const docs = await getDb()
    .collection("payments")
    .find({})
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(opts.limit)
    .toArray();
  const total = await getDb().collection("payments").countDocuments({});

  return {
    payments: docs.map((doc) => toPaymentDto(doc as Record<string, unknown>)),
    meta: {
      ...meta,
      total,
      totalPages: Math.max(1, Math.ceil(total / opts.limit)),
    },
    ...base,
  };
}
