import { Payment } from "./payment.model.js";
import { type IPayment } from "./payment.interface.js";
import { Order } from "../order/order.model.js";
import { Batch } from "../batch/batch.model.js";
import { HttpError, isDuplicateKeyError } from "../../errors.js";
import mongoose from "mongoose";
import SSLCommerzPayment from "sslcommerz-lts";

/** Find an Order by its server-stored tranId. */
async function findOrderByTranId(tranId: string): Promise<any | null> {
  return Order.findOne({ tranId }).lean();
}

/** Server-copied snapshot values written into a Payment on insert. */
type PaymentInsertData = {
  valId?: string;
  amount: number;
  currency: string;
  cardType: string;
  buyerEmail: string;
  operatorEmail: string;
  cropName: string;
  batchId: string;
};

/**
 * True when `err` is a MongoDB duplicate-key (E11000) error.
 *
 * `isDuplicateKeyError()` in errors.ts relies on `instanceof`, which can
 * miss errors raised through Mongoose's bundled copy of the MongoDB
 * driver (the error class comes from a different module instance, so
 * `instanceof` is false). The numeric E11000 code is stable across
 * driver copies, so it is matched structurally as well. Nothing else is
 * treated as a duplicate key.
 */
function isDuplicateKey(err: unknown): boolean {
  if (isDuplicateKeyError(err)) return true;
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === 11000
  );
}

/** Existing Payment for an (orderId, tranId) pair, or null when none. */
async function findExistingPayment(
  orderId: string,
  tranId: string,
): Promise<IPayment | null> {
  // Mongoose casts the string id to the schema's ObjectId type.
  return Payment.findOne({ orderId, tranId }).lean();
}

type PaymentUpsertResult = { payment: IPayment; created: boolean };

/**
 * Atomic idempotent payment creation on the `payments` collection.
 *
 * Key: (orderId, tranId) — repeated/concurrent callbacks for the same
 * transaction never insert a duplicate record. The sparse unique valId
 * index provides an additional deduplication layer for validated
 * attempts.
 *
 * The update is insert-only (`$setOnInsert`), so a document that already
 * exists is returned untouched: an existing VALID payment — including
 * its status and valId — is never overwritten, and Order documents are
 * never touched by this helper.
 *
 * Handles MongoDB E11000 duplicate-key errors: after a concurrent race,
 * the existing Payment is retrieved by (orderId, tranId) and returned
 * with `created: false`. Unrelated database errors are re-thrown.
 *
 * Returns { payment, created } where `created` is true only when this
 * call actually inserted a new document.
 */
export async function createPaymentIdempotent(
  orderId: string,
  tranId: string,
  status: string,
  data: PaymentInsertData
): Promise<PaymentUpsertResult> {
  const filter = { orderId, tranId };
  const update = {
    $setOnInsert: {
      orderId,
      tranId,
      // valId exists only for gateway-validated attempts. The sparse
      // unique index must never see empty/null placeholders for
      // FAILED/CANCELLED records, so the key is omitted entirely when
      // no valId is supplied (undefined would otherwise reach the
      // driver and be serialized as null).
      ...(data.valId ? { valId: data.valId } : {}),
      amount: data.amount,
      currency: data.currency,
      status,
      cardType: data.cardType,
      buyerEmail: data.buyerEmail,
      operatorEmail: data.operatorEmail,
      cropName: data.cropName,
      batchId: data.batchId,
      createdAt: new Date(),
    },
  };

  /**
   * One upsert attempt against the Payment model.
   * `includeResultMetadata` exposes the driver's `lastErrorObject`:
   * `updatedExisting === false` means a brand-new document was inserted.
   */
  const upsertOnce = async (): Promise<PaymentUpsertResult> => {
    const result = await Payment.findOneAndUpdate(filter, update, {
      upsert: true,
      returnDocument: "after",
      setDefaultsOnInsert: true,
      includeResultMetadata: true,
    });
    const payment = result.value;
    if (payment) {
      const created: boolean = result.lastErrorObject?.updatedExisting === false;
      return { payment, created };
    }
    // Defensive: an upsert always yields a document. If the driver
    // reported none, return the record that must exist instead of null.
    const existing = await findExistingPayment(orderId, tranId);
    if (existing) return { payment: existing, created: false };
    throw new HttpError(
      500,
      "INTERNAL_ERROR",
      "Payment record could not be created."
    );
  };

  try {
    return await upsertOnce();
  } catch (err) {
    // Only E11000 is recoverable here; every other database error
    // (network, cast, validation, ...) is re-thrown untouched.
    if (!isDuplicateKey(err)) throw err;

    // Duplicate-key race: a concurrent callback inserted (orderId,
    // tranId) first. Return that existing Payment, unchanged.
    const existing = await findExistingPayment(orderId, tranId);
    if (existing) return { payment: existing, created: false };

    // The E11000 did not come from the (orderId, tranId) index (e.g.
    // the sparse unique valId index): retry the upsert exactly once.
    try {
      return await upsertOnce();
    } catch (retryErr) {
      if (!isDuplicateKey(retryErr)) throw retryErr;
      const afterRetry = await findExistingPayment(orderId, tranId);
      if (afterRetry) return { payment: afterRetry, created: false };
      // Second duplicate-key race with no matching Payment to return:
      // surface it as a client-safe 409 instead of letting a raw driver
      // error escape, and never swallow it silently.
      throw new HttpError(
        409,
        "DUPLICATE_VALUE",
        "A payment with these unique values already exists."
      );
    }
  }
}

/**
 * Outcome of finalizing a VALID payment against its Order + Batch.
 *
 * - "confirmed":         THIS call deducted inventory and confirmed the
 *                        order (only possible once per order).
 * - "already_finalized": the order is already paid — idempotent success,
 *                        inventory was NOT touched.
 * - "refund_pending":    payment validated but the harvest is unavailable
 *                        — no deduction, order cancelled, refund pending.
 * - "unchanged":         the order is not in a finalizable state (never
 *                        reopened), left exactly as it was.
 */
export type PaymentFinalization = {
  state: "confirmed" | "already_finalized" | "refund_pending" | "unchanged";
  orderStatus: string;
  paymentStatus: string;
};

/**
 * Thrown INSIDE the finalization transaction when the order changed under
 * us, so `withTransaction` aborts and the inventory `$inc` is rolled back.
 * It deliberately carries no `TransientTransactionError` label, therefore
 * the driver never retries it.
 */
class FinalizationRaceError extends Error {
  constructor() {
    super("Order state changed concurrently; inventory deduction rolled back.");
    this.name = "FinalizationRaceError";
  }
}

/** Map an order's authoritative state onto a finalization outcome. */
function outcomeForOrder(order: {
  status: string;
  paymentStatus: string;
}): PaymentFinalization {
  // Already paid (confirmed → dispatched → delivered): finalized before.
  if (order.paymentStatus === "paid") {
    return {
      state: "already_finalized",
      orderStatus: order.status,
      paymentStatus: order.paymentStatus,
    };
  }
  // Cancelled with a refund pending (either our refund path or the batch
  // sync contract) — never reopened, reported as refund pending.
  if (order.status === "cancelled" && order.paymentStatus === "refund_pending") {
    return {
      state: "refund_pending",
      orderStatus: order.status,
      paymentStatus: order.paymentStatus,
    };
  }
  return {
    state: "unchanged",
    orderStatus: order.status,
    paymentStatus: order.paymentStatus,
  };
}

/**
 * Ensure the Payment record of this transaction has status `VALID`.
 *
 * An already-VALID record is returned untouched (a VALID payment is NEVER
 * changed to FAILED/CANCELLED, and repeated callbacks never rewrite it).
 * Only a non-VALID record — possible from an earlier attempt — is upgraded
 * once, after full gateway validation.
 */
async function ensureValidPayment(payment: IPayment): Promise<IPayment> {
  if (payment.status === "VALID") return payment;
  const upgraded = await Payment.findOneAndUpdate(
    { _id: payment._id, status: { $ne: "VALID" } },
    { $set: { status: "VALID" } },
    { returnDocument: "after" },
  );
  return upgraded ?? payment;
}

/**
 * Finalize a fully validated payment (Task 14, Step 5).
 *
 * Verifies the payment↔order relationship, then — for a still pending and
 * unpaid order — performs the conditional inventory deduction and the order
 * transition in ONE MongoDB transaction:
 *
 *   1. Batch.findOneAndUpdate(
 *        { _id, status: "open", availableKg: { $gte: quantityKg } },
 *        { $inc: { availableKg: -quantityKg } },
 *        { returnDocument: "after", session })
 *      — atomic; can never drive availableKg below zero and never runs
 *        outside a validated payment.
 *   2. Order.findOneAndUpdate(
 *        { _id, status: "pending", paymentStatus: "unpaid" },
 *        { $set: { status|paymentStatus } },
 *        { returnDocument: "after", session })
 *      — single-winner conditional claim. If it matches nothing, the
 *        transaction is aborted so the deduction in (1) is rolled back:
 *        inventory can never be deducted without the order update.
 *
 * Repeated/concurrent callbacks are idempotent: the first one wins the
 * order claim, every other one either sees a paid order (no-op) or loses
 * the claim and rolls back.
 */
export async function finalizeValidatedPayment(
  orderId: string,
  payment: IPayment,
): Promise<PaymentFinalization> {
  // 1. Load the associated Order fresh — never trust the callback's copy.
  const order = await Order.findById(orderId).lean();
  if (!order) {
    throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  // 2. Verify the order ↔ payment relationship before touching anything.
  const mismatch =
    String(payment.orderId) !== String(order._id) ||
    payment.tranId !== order.tranId ||
    payment.amount !== order.totalAmount ||
    (payment.batchId != null && String(payment.batchId) !== String(order.batchId));
  if (mismatch) {
    throw new HttpError(
      409,
      "PAYMENT_ORDER_MISMATCH",
      "Payment record does not match the order.",
    );
  }

  // 3. Already paid (confirmed/dispatched/delivered) → idempotent success.
  //    Inventory is NEVER touched again for a finalized order.
  if (order.paymentStatus === "paid") return outcomeForOrder(order);

  // 4. Only a pending + unpaid order may be finalized. Cancelled, failed,
  //    dispatched, delivered and refund-pending orders are never reopened
  //    and never deduct inventory.
  if (order.status !== "pending" || order.paymentStatus !== "unpaid") {
    return outcomeForOrder(order);
  }

  // 5. Atomic deduction + order transition — one transaction.
  const session = await mongoose.startSession();
  try {
    const result = await session.withTransaction(
      async (): Promise<PaymentFinalization> => {
        // 5a. Conditional atomic deduction: only while the batch is still
        //     open AND has enough stock. The `$gte` guard means `$inc`
        //     can never make availableKg negative. No read-subtract-save.
        const batch = await Batch.findOneAndUpdate(
          {
            _id: order.batchId,
            status: "open",
            availableKg: { $gte: order.quantityKg },
          },
          { $inc: { availableKg: -order.quantityKg } },
          { returnDocument: "after", session },
        );

        if (batch) {
          // 5b. Claim the order transition. The conditional filter is the
          //     single-winner guard: a concurrent callback that already
          //     finalized this order makes it match nothing.
          const updated = await Order.findOneAndUpdate(
            { _id: order._id, status: "pending", paymentStatus: "unpaid" },
            { $set: { status: "confirmed", paymentStatus: "paid" } },
            { returnDocument: "after", session },
          );
          if (!updated) {
            // Lost the race → abort so the deduction in 5a is rolled back
            // and can never outlive the order update.
            throw new FinalizationRaceError();
          }
          return {
            state: "confirmed",
            orderStatus: updated.status,
            paymentStatus: updated.paymentStatus,
          };
        }

        // 5c. Inventory insufficient OR the batch is no longer orderable:
        //     deduct NOTHING, keep the VALID payment, cancel the order and
        //     flag the refund as pending.
        const updated = await Order.findOneAndUpdate(
          { _id: order._id, status: "pending", paymentStatus: "unpaid" },
          { $set: { status: "cancelled", paymentStatus: "refund_pending" } },
          { returnDocument: "after", session },
        );
        if (!updated) throw new FinalizationRaceError();
        return {
          state: "refund_pending",
          orderStatus: updated.status,
          paymentStatus: updated.paymentStatus,
        };
      },
    );
    if (result) return result;
  } catch (err) {
    // A lost race already rolled back (see 5b) — fall through to the
    // authoritative re-read below. Everything else propagates untouched.
    if (!(err instanceof FinalizationRaceError)) throw err;
  } finally {
    await session.endSession();
  }

  // 6. Race/abort recovery: report the order's real current state.
  const current = await Order.findById(orderId).lean();
  if (!current) {
    throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found.");
  }
  return outcomeForOrder(current);
}

/** Validate a transaction via SSLCommerz's Validation API.
 *  Requires a valId; if valId is missing or validation fails,
 *  the returned status will NOT be "SUCCESS".
 */
async function validateGateway(valId: string): Promise<{ status: string; result: unknown }> {
  const sslcz: any = new SSLCommerzPayment(
    process.env.SSL_COMMERZ_STORE_ID!,
    process.env.SSL_COMMERZ_STORE_PASSWORD!,
    process.env.SSL_COMMERZ_STORE_IS_LIVE === "true"
  );
  const result: any = await sslcz.validate({ val_id: valId });
  return {
    status: (result as { status?: string }).status ?? String(result),
    result,
  };
}

/** Full server-side verification outcome for one (order, valId) pair. */
type GatewayVerification =
  | { ok: true }
  | { ok: false; status: number; code: string; message: string };

/**
 * Full trusted verification of a gateway transaction AGAINST A SPECIFIC
 * ORDER (Task 14, Step 5).
 *
 * Used identically by the success callback and the IPN callback, so a
 * Payment is created as VALID — and an order is finalized — only when
 * the server-side SSLCommerz Validation API confirms ALL of:
 *   - status === "SUCCESS"
 *   - the returned tran_id is THIS order's tranId
 *   - the returned amount equals THIS order's totalAmount
 *   - the returned currency is BDT
 *
 * A valid val_id that belongs to a DIFFERENT transaction (or a different
 * amount) therefore never validates against this order, and an
 * unauthenticated callback can never move inventory on its own: only the
 * Validation API response is read here — client-supplied fields are
 * never consulted.
 */
async function verifyGatewayForOrder(
  order: { tranId: string; totalAmount: number },
  valId: string,
): Promise<GatewayVerification> {
  const { status: valStatus, result } = await validateGateway(valId);

  if (valStatus !== "SUCCESS") {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_FAILED",
      message: "SSLCommerz validation did not return SUCCESS.",
    };
  }

  const returnedTranId: string = (result as { trx_id?: string })?.trx_id || "";
  if (returnedTranId !== order.tranId) {
    return {
      ok: false,
      status: 400,
      code: "TRAN_ID_MISMATCH",
      message: "SSLCommerz returned tran_id does not match order tran_id.",
    };
  }

  const returnedAmount: number = Number(
    (result as { amount?: string })?.amount || "0",
  );
  if (returnedAmount !== order.totalAmount) {
    return {
      ok: false,
      status: 400,
      code: "AMOUNT_MISMATCH",
      message: "SSLCommerz returned amount does not match order totalAmount.",
    };
  }

  const returnedCurrency: string =
    (result as { currency?: string })?.currency || "";
  if (returnedCurrency !== "BDT") {
    return {
      ok: false,
      status: 400,
      code: "WRONG_CURRENCY",
      message: "SSLCommerz returned currency is not BDT.",
    };
  }

  return { ok: true };
}

/** Parse the SSLCommerz callback body (application/x-www-form-urlencoded). */
function parseCallbackBody(body: any): {
  val_id: string;
  tran_id: string;
  status: string;
  amount: number;
  currency: string;
  card_type: string;
} {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "INVALID_INPUT", "Callback body must be an object.");
  }
  const b: Record<string, unknown> = body;
  const get: any = (key: string): string => {
    const v: any = b[key];
    if (typeof v !== "string") throw new HttpError(400, "INVALID_INPUT", "Missing or invalid \"" + key + "\".");
    return v;
  };

  const val_id: string = get("val_id");
  const tran_id: string = get("tran_id");
  const status: string = get("status");
  const amount: number = Number(get("amount"));
  const currency: string = get("currency");
  const card_type: string = get("card_type") || "";

  if (!Number.isFinite(amount) || amount < 0) {
    throw new HttpError(400, "INVALID_INPUT", "Amount must be a non-negative number.");
  }

  return { val_id, tran_id, status, amount, currency, card_type };
}

/** Callback handlers mapped by name. */
const callbackHandlers = {
  /** SUCCESS callback.
   *  Only create a VALID Payment after trusted server-side SSLCommerz
   *  validation of val_id, with matching tran_id, amount, and BDT currency.
   *  Repeated callbacks are idempotent via the (orderId, tranId) upsert key.
   *  Status is set only on insert; the first record's status is never
   *  overwritten by a concurrent callback.
   *  After validation the order is finalized (Task 14, Step 5): confirmed
   *  + paid with the inventory deducted atomically in one transaction, or
   *  cancelled + refund_pending when the harvest is unavailable. Repeated
   *  or concurrent callbacks never deduct inventory twice, and an already
   *  paid order is never modified again.
   */
  success: async (req: any, res: any) => {
    try {
      // Body fields are parsed/validated only — never trusted: every
      // decision below comes from the server-side Validation API.
      const { val_id, tran_id, card_type } = parseCallbackBody(req.body);

      // 1. Find the order by its server-stored tranId.
      const order: any = await findOrderByTranId(tran_id);
      if (!order) {
        return res.status(404).json({ error: "ORDER_NOT_FOUND", message: "Order not found." });
      }

      // 2.-6. Full trusted verification against THIS order — the server
      //    side Validation API only (status SUCCESS, tran_id, amount,
      //    BDT currency), identical for success and IPN callbacks. A
      //    valid val_id from a different transaction never passes.
      //    On any failure: no Payment record, no Order change.
      const verification = await verifyGatewayForOrder(order, val_id);
      if (!verification.ok) {
        return res
          .status(verification.status)
          .json({ error: verification.code, message: verification.message });
      }

      // 7. Create Payment record idempotently — only after all trusted
      //    checks pass. Repeated success callbacks are guaranteed not to
      //    create duplicate VALID records. The (orderId, tranId) key
      //    ensures the first record's status is preserved.
      const { payment } = await createPaymentIdempotent(
        String(order._id),
        order.tranId,
        "VALID",
        {
          valId: val_id,
          amount: order.totalAmount,
          currency: "BDT",
          cardType: card_type || "",
          buyerEmail: order.buyerEmail,
          operatorEmail: order.operatorEmail,
          cropName: order.cropName,
          batchId: String(order.batchId),
        }
      );

      // 8. Ensure this transaction's Payment record is VALID (a VALID
      //    record is never downgraded; repeated calls are a no-op).
      const validPayment = await ensureValidPayment(payment);

      // 9. Finalize: verify the order ↔ payment relationship, then
      //    confirm the order and atomically deduct inventory in one
      //    transaction. Idempotent — repeated/concurrent success
      //    callbacks deduct inventory at most once.
      const finalization = await finalizeValidatedPayment(
        String(order._id),
        validPayment,
      );

      return res.status(200).json({
        success: true,
        message:
          finalization.state === "refund_pending"
            ? "Payment validated, but the harvest is no longer available. A refund is pending."
            : finalization.state === "unchanged"
              ? "Payment validated. The order was not modified."
              : "Payment validated",
        data: {
          paymentId: String(validPayment._id),
          orderTranId: order.tranId,
          orderStatus: finalization.orderStatus,
          paymentStatus: finalization.paymentStatus,
        },
      });
    } catch (err: any) {
      if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message });
      console.error("Success callback error:", err);
      return res.status(500).json({ error: "INTERNAL_ERROR", message: "Something went wrong." });
    }
  },

  /** FAIL callback.
   *  Per requirements: never create a FAILED Payment record solely from
   *  an unverified public callback.  A FAILED Payment requires independent
   *  verification (e.g. SSLCommerz transaction-query API).  If independent
   *   verification cannot be performed, leave the Order and Payment records
   *  unchanged.
   */
  fail: async (req: any, res: any) => {
    try {
      const { val_id, tran_id, status: cbStatus, amount, currency, card_type } =
        parseCallbackBody(req.body);

      // 1. Find the order by its server-stored tranId.
      const order: any = await findOrderByTranId(tran_id);
      if (!order) {
        return res.status(404).json({ error: "ORDER_NOT_FOUND", message: "Order not found." });
      }

      // 2. Per requirements: FAILED Payment records must NOT be created solely
      //    from an unverified public callback.  Independent verification is
      //    required (e.g. SSLCommerz transaction-query API).  Since that API
      //    is not called here, we abort and leave the Order and Payment
      //    records unchanged.
      return res.status(200).json({
        received: true,
        message: "FAILED Payment not created — independent verification required.",
      });
    } catch (err: any) {
      if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message });
      console.error("Fail callback error:", err);
      return res.status(500).json({ error: "INTERNAL_ERROR", message: "Something went wrong." });
    }
  },

  /** CANCEL callback.
   *  Per requirements: never create a CANCELLED Payment record solely from
   *  an unverified public callback.  A CANCELLED Payment requires independent
   *  verification (e.g. SSLCommerz transaction query).  If independent
   *  verification cannot be performed, leave the Order and Payment records
   *  unchanged.
   */
  cancel: async (req: any, res: any) => {
    try {
      const { val_id, tran_id, status: cbStatus, amount, currency, card_type } =
        parseCallbackBody(req.body);

      // 1. Find the order by its server-stored tranId.
      const order: any = await findOrderByTranId(tran_id);
      if (!order) {
        return res.status(404).json({ error: "ORDER_NOT_FOUND", message: "Order not found." });
      }

      // 2. Per requirements: CANCELLED Payment records must NOT be created
      //    solely from an unverified public callback.  Independent verification
      //    is required.  Since the handler does not perform independent
      //    verification, we abort and leave the Order and any existing
      //    Payment records unchanged.
      return res.status(200).json({
        received: true,
        message: "CANCELLED Payment not created — independent verification required.",
      });
    } catch (err: any) {
      if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message });
      console.error("Cancel callback error:", err);
      return res.status(500).json({ error: "INTERNAL_ERROR", message: "Something went wrong." });
    }
  },

  /** IPN callback (Task 14, Step 5).
   *  - Fully validates the transaction server-side EXACTLY like the
   *    success callback (`verifyGatewayForOrder`: status SUCCESS +
   *    tran_id + amount + BDT, all against THIS order). An IPN is
   *    unauthenticated input: without that verification nothing is
   *    created and the Order/Batch are never touched.
   *  - Uses the (orderId, tranId) upsert key; status is set only on
   *    insert, so the first record's status is preserved against
   *    concurrent callbacks and no duplicate record can be created.
   *  - Runs the same order finalization as the success callback
   *    (confirm + atomic inventory deduction, or cancel + refund
   *    pending), so IPN and success callback stay mutually idempotent:
   *    whichever verified callback arrives first finalizes, the rest
   *    are no-ops and never deduct inventory twice.
   *  - An existing VALID Payment is never rewritten; it is finalized
   *    only on a fully verified request, so a later valid callback can
   *    always complete a payment that failed mid-finalization.
   */
  ipn: async (req: any, res: any) => {
    try {
      const { val_id, tran_id, card_type } = parseCallbackBody(req.body);

      // 1. Find the order by its server-stored tranId.
      const order: any = await findOrderByTranId(tran_id);
      if (!order) {
        return res.status(200).json({ received: true, message: "Unknown transaction." });
      }

      // 2. Full server-side verification against THIS order — identical
      //    to the success callback. An unverified IPN creates nothing
      //    and never touches the Order or Batch.
      let verification: GatewayVerification = {
        ok: false,
        status: 400,
        code: "VALIDATION_FAILED",
        message: "SSLCommerz validation was not performed.",
      };
      if (val_id) {
        verification = await verifyGatewayForOrder(order, val_id);
      }

      // 3. Idempotency: a VALID Payment for this (order, tran) already
      //    exists — never create a duplicate, never rewrite it.
      //    Finalization still runs (a previous callback may have created
      //    the Payment but failed before finalizing), but ONLY on a
      //    fully verified request, so unauthenticated input can never
      //    move inventory or transition the order.
      const existingValid: any = await Payment.findOne({
        orderId: String(order._id),
        tranId: order.tranId,
        status: "VALID",
      }).lean();
      if (existingValid) {
        if (!verification.ok) {
          return res.status(200).json({ received: true, message: "Already processed." });
        }
        const finalization = await finalizeValidatedPayment(
          String(order._id),
          existingValid,
        );
        return res.status(200).json({
          received: true,
          message: "Already processed.",
          orderStatus: finalization.orderStatus,
          paymentStatus: finalization.paymentStatus,
        });
      }

      // 4. Create the VALID Payment only after full verification — the
      //    same rule as the success callback. Unverified IPNs create no
      //    Payment and leave the Order unchanged (never a FAILED /
      //    CANCELLED record either).
      if (!verification.ok) {
        return res
          .status(200)
          .json({ received: true, message: "Unverified transaction — no Payment created." });
      }

      const { payment } = await createPaymentIdempotent(
        String(order._id),
        order.tranId,
        "VALID",
        {
          valId: val_id,
          amount: order.totalAmount,
          currency: "BDT",
          cardType: card_type || "",
          buyerEmail: order.buyerEmail,
          operatorEmail: order.operatorEmail,
          cropName: order.cropName,
          batchId: String(order.batchId),
        },
      );

      // 5. Finalize exactly like the success callback (same transaction,
      //    same single-winner guard): confirm + deduct, or cancel +
      //    refund pending. Concurrent IPN/success callbacks for the same
      //    transaction therefore deduct inventory at most once.
      const validPayment = await ensureValidPayment(payment);
      const finalization = await finalizeValidatedPayment(
        String(order._id),
        validPayment,
      );
      return res.status(200).json({
        success: true,
        paymentId: String(validPayment._id),
        message:
          finalization.state === "refund_pending"
            ? "IPN processed as VALID — harvest unavailable, refund pending."
            : "IPN processed as VALID.",
        orderStatus: finalization.orderStatus,
        paymentStatus: finalization.paymentStatus,
      });
    } catch (err: any) {
      if (err instanceof HttpError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      console.error("IPN callback error:", err);
      return res.status(500).json({ error: "INTERNAL_ERROR", message: "Something went wrong." });
    }
  },
};

export default callbackHandlers;