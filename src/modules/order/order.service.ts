import { randomUUID } from "node:crypto";
import { isValidObjectId } from "mongoose";
import { Order } from "./order.model.js";
import { Batch } from "../batch/batch.model.js";
import type { OrderCreateInput } from "./order.interface.js";
import { getDb, idToMongoId, ObjectId } from "../../db.js";
import { HttpError, isDuplicateKeyError } from "../../errors.js";
import { initializePaymentGateway } from "../payment/payment.gateway.js";

/**
 * Order business logic (HTTP-free). Controllers parse/validate; routes
 * apply middleware. Identity is ALWAYS the verified JWT subject / the
 * fresh DB user record — never request bodies or URL params.
 *
 * Integration contract with the Batch module (documented, already live):
 * - Orders store `batchId` as an ObjectId (string form also matched).
 * - `status:"confirmed"` means a PAID, committed order. This module
 *   never sets `confirmed` — the future Payment module will, only after
 *   validated payment (and it will deduct inventory atomically then).
 * - Batch status sync (batch.service.ts -> syncOrders) already moves
 *   THIS batch's orders by source status:
 *     batch dispatched: confirmed  -> dispatched
 *     batch cancelled:  confirmed  -> cancelled + paymentStatus:"refund_pending"
 *     batch delivered:  dispatched -> delivered
 *   Orders in other statuses (e.g. pending/unpaid) are intentionally NOT
 *   touched. The Order module must keep these field names/values stable.
 */

type BuyerProfile = { id: string; name: string; email: string };

async function loadBuyerProfile(buyerId: string): Promise<BuyerProfile> {
  const filter = { _id: idToMongoId(buyerId) } as { _id: ObjectId };
  const doc = await getDb().collection("user").findOne(filter);
  const email = typeof doc?.email === "string" ? doc.email : "";
  if (!doc || !email) {
    throw new HttpError(401, "UNAUTHORIZED", "Your account no longer exists.");
  }
  const name =
    typeof doc.name === "string" && doc.name.trim() ? doc.name.trim() : email;
  return { id: buyerId, name, email };
}

function requireOrderId(id: string | undefined): string {
  if (!id || !isValidObjectId(id)) {
    throw new HttpError(400, "INVALID_ID", "Invalid order id.");
  }
  return id;
}

function notFound(): HttpError {
  return new HttpError(404, "ORDER_NOT_FOUND", "Order not found.");
}

/** Server-generated unique transaction/reference id (not guessable). */
function generateTranId(): string {
  return `KH-${Date.now().toString(36).toUpperCase()}-${randomUUID()
    .replace(/-/g, "")
    .slice(0, 12)
    .toUpperCase()}`;
}

function startOfTodayUtc(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

// ---------------------------------------------------------------------------
// Create (buyer only) — NO inventory deduction, NO payment, NO confirmation.
// ---------------------------------------------------------------------------

export async function createOrder(buyerAuthId: string, input: OrderCreateInput) {
  const buyer = await loadBuyerProfile(buyerAuthId);

  if (!isValidObjectId(input.batchId)) {
    throw new HttpError(400, "INVALID_ID", "Invalid batch id.");
  }

  const batch = await Batch.findById(input.batchId).lean();
  if (!batch) {
    throw new HttpError(404, "BATCH_NOT_FOUND", "Batch not found.");
  }
  if (batch.status !== "open") {
    throw new HttpError(
      409,
      "BATCH_NOT_ORDERABLE",
      "This batch is not open for orders.",
    );
  }
  // Compare by calendar day (UTC) — a harvest dated today is still orderable.
  if (batch.harvestDate < startOfTodayUtc()) {
    throw new HttpError(
      409,
      "BATCH_EXPIRED",
      "This batch's harvest date has passed and can no longer be ordered.",
    );
  }
  if (batch.availableKg <= 0) {
    throw new HttpError(409, "BATCH_SOLD_OUT", "This batch is sold out.");
  }
  if (input.quantityKg < batch.minOrderKg) {
    throw new HttpError(
      400,
      "QUANTITY_TOO_LOW",
      `Minimum order quantity for this batch is ${batch.minOrderKg} kg.`,
    );
  }
  if (input.quantityKg > batch.availableKg) {
    throw new HttpError(
      400,
      "QUANTITY_EXCEEDS_AVAILABLE",
      `Only ${batch.availableKg} kg is available for this batch.`,
    );
  }

  // Amount is calculated ONLY on the server from the batch's DB values.
  const pricePerKg = batch.pricePerKg;
  const deliveryCharge = batch.deliveryCharge;
  const totalAmount = input.quantityKg * pricePerKg + deliveryCharge;

  // Server-generated unique tranId; retry once on the astronomically
  // unlikely unique-index collision (E11000 on tranId).
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const order = await Order.create({
        batchId: batch._id,

        // Batch/operator snapshots (server-copied).
        batchTitle: batch.title,
        cropName: batch.cropName,
        image: batch.image,
        harvestDate: batch.harvestDate,
        operatorEmail: batch.operatorEmail,
        farmName: batch.farmName,

        // Buyer identity (server-copied, NEVER from the body).
        buyerName: buyer.name,
        buyerEmail: buyer.email,
        buyerPhone: input.buyerPhone,
        deliveryAddress: input.deliveryAddress,
        deliveryDistrict: input.deliveryDistrict,

        quantityKg: input.quantityKg,
        pricePerKg,
        deliveryCharge,
        totalAmount,

        // Always pending/unpaid until the future Payment module validates.
        status: "pending",
        paymentStatus: "unpaid",
        tranId: generateTranId(),
      });
      // Task 14 Step 3: initialize SSLCommerz with the created order.
      // The order stays pending/unpaid; the response carries the
      // gateway redirect URL.
      const gatewayInput = {
        tranId: order.tranId,
        totalAmount: order.totalAmount,
        batchTitle: order.batchTitle,
        cropName: order.cropName,
        buyerName: order.buyerName,
        buyerEmail: order.buyerEmail,
        buyerPhone: order.buyerPhone,
        deliveryAddress: order.deliveryAddress,
        deliveryDistrict: order.deliveryDistrict,
        quantityKg: order.quantityKg,
      };
      const gatewayUrl = await initializePaymentGateway(gatewayInput);
      return { order, gatewayUrl };
    } catch (err) {
      if (isDuplicateKeyError(err) && attempt === 0) {
        continue; // regenerate tranId and retry once
      }
      if (isDuplicateKeyError(err)) {
        throw new HttpError(
          409,
          "DUPLICATE_VALUE",
          "Could not generate a unique transaction id. Please try again.",
        );
      }
      throw err;
    }
  }

  // Unreachable, but satisfies the type checker.
  throw new HttpError(500, "INTERNAL_ERROR", "Could not create the order.");
}

// ---------------------------------------------------------------------------
// Buyer reads — own orders only (filtered by authenticated buyerEmail).
// ---------------------------------------------------------------------------

export async function listBuyerOrders(
  buyerAuthId: string,
  opts: { page: number; limit: number },
) {
  const buyer = await loadBuyerProfile(buyerAuthId);
  const filter = { buyerEmail: buyer.email };
  const skip = (opts.page - 1) * opts.limit;
  const [orders, total] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1 }).skip(skip).limit(opts.limit).lean(),
    Order.countDocuments(filter),
  ]);
  return {
    orders,
    meta: {
      total,
      page: opts.page,
      limit: opts.limit,
      totalPages: Math.max(1, Math.ceil(total / opts.limit)),
    },
  };
}

export async function getBuyerOrder(buyerAuthId: string, id: string) {
  const _id = requireOrderId(id);
  const buyer = await loadBuyerProfile(buyerAuthId);
  // Ownership enforced in the query; foreign/missing -> same 404 (no leak).
  const order = await Order.findOne({ _id, buyerEmail: buyer.email }).lean();
  if (!order) throw notFound();
  return order;
}

// ---------------------------------------------------------------------------
// Operator reads — orders for this operator's batches only.
// ---------------------------------------------------------------------------

export async function listOperatorOrders(
  operatorAuthId: string,
  opts: { page: number; limit: number },
) {
  const operator = await loadOperatorProfile(operatorAuthId);
  const filter = { operatorEmail: operator.email };
  const skip = (opts.page - 1) * opts.limit;
  const [orders, total] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1 }).skip(skip).limit(opts.limit).lean(),
    Order.countDocuments(filter),
  ]);
  return {
    orders,
    meta: {
      total,
      page: opts.page,
      limit: opts.limit,
      totalPages: Math.max(1, Math.ceil(total / opts.limit)),
    },
  };
}

export async function getOperatorOrder(operatorAuthId: string, id: string) {
  const _id = requireOrderId(id);
  const operator = await loadOperatorProfile(operatorAuthId);
  const order = await Order.findOne({
    _id,
    operatorEmail: operator.email,
  }).lean();
  if (!order) throw notFound();
  return order;
}

async function loadOperatorProfile(operatorId: string): Promise<{ email: string }> {
  const filter = { _id: idToMongoId(operatorId) } as { _id: ObjectId };
  const doc = await getDb().collection("user").findOne(filter);
  const email = typeof doc?.email === "string" ? doc.email : "";
  if (!doc || !email) {
    throw new HttpError(401, "UNAUTHORIZED", "Your account no longer exists.");
  }
  return { email };
}
