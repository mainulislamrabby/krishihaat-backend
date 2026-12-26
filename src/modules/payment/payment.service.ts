import { Payment } from "./payment.model.js";
import { type IPayment } from "./payment.interface.js";
import { Order } from "../order/order.model.js";
import { Batch } from "../batch/batch.model.js";
import { HttpError, isDuplicateKeyError } from "../../errors.js";
import mongoose from "mongoose";
import SSLCommerzPayment from "sslcommerz-lts";
import {
  queryGatewayTransaction,
  type GatewayQueryElement,
} from "./payment.gateway.js";
import { loadFrontendBaseUrl, loadSslCommerzConfig } from "./sslcommerz.config.js";
import { verifyIpnSignature } from "./payment.signature.js";

/** Find an Order by its server-stored tranId. */
async function findOrderByTranId(tranId: string): Promise<any | null> {
  return Order.findOne({ tranId }).lean();
}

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
 * How a validated-payment commit concluded. The first three are normal
 * idempotent outcomes; the `conflict_*` values mean an authenticated
 * VALID signal arrived after an authoritative failure/cancellation and
 * was acknowledged with zero writes (audited, never silent).
 */
export type ValidCommitClassification =
  | "committed"
  | "healed_claim"
  | "already_paid"
  | "refund_pending_existing"
  | "conflict_record"
  | "conflict_failed_no_record"
  | "other_state";

export type ValidCommitOutcome = PaymentFinalization & {
  classification: ValidCommitClassification;
  paymentId?: string;
};

/** Internal classifications that never reach callers. */
type CommitPreClassification = ValidCommitClassification | "claimable" | "heal_needed";

/**
 * Thrown INSIDE the finalization transaction to abort it with a
 * deterministic classification. Carries no `TransientTransactionError`
 * label, so the driver never retries it; the committed state is
 * re-read afterwards. Every abort rolls back ALL writes of the
 * attempt (Payment insert, Batch deduction, Order transition).
 */
class ValidCommitAbort extends Error {
  readonly classification: ValidCommitClassification;
  constructor(classification: ValidCommitClassification) {
    super(`Validated-payment commit aborted: ${classification}`);
    this.name = "ValidCommitAbort";
    this.classification = classification;
  }
}

/** Thrown when the order claim loses a race inside the transaction. */
class FinalizationRaceError extends Error {
  constructor() {
    super("Order state changed concurrently; commit rolled back.");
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
 * Classify the COMMITTED (order, payment) pair for a transaction,
 * read fresh outside any transaction. This is the single source of
 * truth used before a commit attempt and after any abort — responses
 * always describe committed reality, never the caller's intent.
 *
 * `claimable` (no record, pending/unpaid) and `heal_needed` (VALID
 * record, pending/unpaid — a legacy state no current code produces)
 * are internal: the commit loop turns them into a transaction.
 */
async function classifyCommittedValid(
  orderId: string,
): Promise<
  Omit<ValidCommitOutcome, "classification"> & {
    classification: CommitPreClassification;
  }
> {
  const order: any = await Order.findById(orderId).lean();
  if (!order) {
    throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found.");
  }
  const payment: any = await findExistingPayment(
    String(order._id),
    order.tranId,
  );
  const base = outcomeForOrder(order);
  const paymentId = payment ? String(payment._id) : undefined;

  if (payment) {
    // A VALID record that does not belong to this order is a hard
    // mismatch (preserved Step 5 guard) — never touch anything.
    if (
      payment.status === "VALID" &&
      (String(payment.orderId) !== String(order._id) ||
        payment.tranId !== order.tranId ||
        payment.amount !== order.totalAmount ||
        (payment.batchId != null &&
          String(payment.batchId) !== String(order.batchId)))
    ) {
      throw new HttpError(
        409,
        "PAYMENT_ORDER_MISMATCH",
        "Payment record does not match the order.",
      );
    }
    if (payment.status === "FAILED" || payment.status === "CANCELLED") {
      // R1b: immutable failure record — a VALID signal changes nothing.
      return {
        ...base,
        state: "unchanged",
        classification: "conflict_record",
        paymentId,
      };
    }
    // payment.status === "VALID"
    if (order.paymentStatus === "paid") {
      return { ...base, classification: "already_paid", paymentId };
    }
    if (order.status === "cancelled" && order.paymentStatus === "refund_pending") {
      // R1e: legitimate stock-exhaustion state — normal idempotent
      // refund-pending outcome, explicitly NOT a conflict.
      return {
        state: "refund_pending",
        orderStatus: order.status,
        paymentStatus: order.paymentStatus,
        classification: "refund_pending_existing",
        paymentId,
      };
    }
    if (order.status === "pending" && order.paymentStatus === "unpaid") {
      return { ...base, classification: "heal_needed", paymentId };
    }
    return { ...base, classification: "other_state", paymentId };
  }

  // No payment record.
  if (order.paymentStatus === "paid") {
    return { ...base, classification: "already_paid" };
  }
  if (order.status === "failed") {
    // R1c: failed order without a record never receives a VALID record.
    return {
      ...base,
      classification: "conflict_failed_no_record",
    };
  }
  if (order.status === "pending" && order.paymentStatus === "unpaid") {
    return { ...base, classification: "claimable" };
  }
  return { ...base, classification: "other_state" };
}

/**
 * Atomically commit a fully validated payment (Task 14 Step 5 + v5).
 *
 * ONE MongoDB transaction, Payment -> Batch -> Order lock order:
 *   1. insert-only VALID Payment on the unique (orderId, tranId) key
 *      (skipped on the legacy heal path, where a VALID record already
 *      exists but the order was never claimed);
 *   2. conditional Batch deduction guarded by status "open" AND
 *      availableKg >= quantityKg — can never go negative;
 *   3. conditional Order claim {pending, unpaid} -> confirmed/paid,
 *      or -> cancelled/refund_pending when stock is exhausted
 *      (VALID Payment kept, Batch untouched).
 * Any abort rolls back ALL three writes: no partial state is possible.
 *
 * Terminal states are classified from a fresh committed-state read
 * BEFORE opening a transaction (R1a already-paid, R1b immutable
 * FAILED/CANCELLED record, R1c failed order without a record, R1e
 * VALID + cancelled/refund_pending), and the same classification is
 * re-derived after any abort or duplicate-key error. Transient
 * transaction errors are retried by withTransaction itself.
 *
 * Both /callback/success and the signed VALID IPN branch commit
 * through this one path, after verifyGatewayForOrder passes.
 */
export async function commitValidatedPayment(
  orderSnap: { _id: any },
  data: { valId: string; cardType: string },
  depth = 0,
): Promise<ValidCommitOutcome> {
  const orderId = String(orderSnap._id);

  // 1. Classify committed state first — terminal states write nothing.
  const pre = await classifyCommittedValid(orderId);
  if (pre.classification !== "claimable" && pre.classification !== "heal_needed") {
    return pre as unknown as ValidCommitOutcome;
  }

  // 2. One transaction: Payment -> Batch -> Order.
  const session = await mongoose.startSession();
  let txnOutcome: ValidCommitOutcome | undefined;
  try {
    await session.withTransaction(async () => {
      txnOutcome = undefined;
      const order: any = await Order.findById(orderId).session(session).lean();
      if (!order) throw new ValidCommitAbort("other_state");

      const existing: any = await Payment.findOne({
        orderId: order._id,
        tranId: order.tranId,
      })
        .session(session)
        .lean();

      if (existing) {
        if (existing.status !== "VALID") {
          throw new ValidCommitAbort("conflict_record");
        }
        if (order.paymentStatus === "paid") {
          throw new ValidCommitAbort("already_paid");
        }
        if (order.status === "cancelled" && order.paymentStatus === "refund_pending") {
          throw new ValidCommitAbort("refund_pending_existing");
        }
        if (!(order.status === "pending" && order.paymentStatus === "unpaid")) {
          throw new ValidCommitAbort("other_state");
        }
        // Legacy heal: VALID record exists, order never claimed —
        // claim only, never re-insert or rewrite the record.
      } else {
        if (order.status === "failed") {
          throw new ValidCommitAbort("conflict_failed_no_record");
        }
        if (!(order.status === "pending" && order.paymentStatus === "unpaid")) {
          throw new ValidCommitAbort(
            order.paymentStatus === "paid"
              ? "already_paid"
              : order.status === "cancelled" && order.paymentStatus === "refund_pending"
                ? "refund_pending_existing"
                : "other_state",
          );
        }
      }

      // Payment first (lock order): insert-only on the unique key.
      let paymentId: string | undefined = existing ? String(existing._id) : undefined;
      if (!existing) {
        try {
          const inserted: any = await Payment.findOneAndUpdate(
            { orderId: order._id, tranId: order.tranId },
            {
              $setOnInsert: {
                orderId: order._id,
                tranId: order.tranId,
                valId: data.valId,
                amount: order.totalAmount,
                currency: "BDT",
                status: "VALID",
                cardType: data.cardType || "",
                buyerEmail: order.buyerEmail,
                operatorEmail: order.operatorEmail,
                cropName: order.cropName,
                batchId: order.batchId,
                createdAt: new Date(),
              },
            },
            { upsert: true, session, returnDocument: "after", setDefaultsOnInsert: true },
          );
          paymentId = String(inserted._id);
        } catch (err) {
          if (isDuplicateKey(err)) throw new ValidCommitAbort("conflict_record");
          throw err;
        }
      }

      // Conditional atomic deduction (never negative availableKg).
      const batch: any = await Batch.findOneAndUpdate(
        { _id: order.batchId, status: "open", availableKg: { $gte: order.quantityKg } },
        { $inc: { availableKg: -order.quantityKg } },
        { returnDocument: "after", session },
      );

      if (batch) {
        const updated: any = await Order.findOneAndUpdate(
          { _id: order._id, status: "pending", paymentStatus: "unpaid" },
          { $set: { status: "confirmed", paymentStatus: "paid" } },
          { returnDocument: "after", session },
        );
        if (!updated) throw new FinalizationRaceError();
        txnOutcome = {
          state: "confirmed",
          classification: existing ? "healed_claim" : "committed",
          paymentId,
          orderStatus: updated.status,
          paymentStatus: updated.paymentStatus,
        };
        return;
      }

      // Stock exhausted / batch no longer orderable: keep the VALID
      // Payment, cancel the order, flag refund pending — no deduction.
      const updated: any = await Order.findOneAndUpdate(
        { _id: order._id, status: "pending", paymentStatus: "unpaid" },
        { $set: { status: "cancelled", paymentStatus: "refund_pending" } },
        { returnDocument: "after", session },
      );
      if (!updated) throw new FinalizationRaceError();
      txnOutcome = {
        state: "refund_pending",
        classification: existing ? "healed_claim" : "committed",
        paymentId,
        orderStatus: updated.status,
        paymentStatus: updated.paymentStatus,
      };
    });
  } catch (err) {
    if (
      err instanceof ValidCommitAbort ||
      err instanceof FinalizationRaceError ||
      isDuplicateKey(err)
    ) {
      // Committed-state re-read: report reality, never intent. A
      // still-claimable state means every contender rolled back —
      // retry the commit a bounded number of times.
      const post = await classifyCommittedValid(orderId);
      if (
        (post.classification === "heal_needed" || post.classification === "claimable") &&
        depth < 2
      ) {
        return commitValidatedPayment(orderSnap, data, depth + 1);
      }
      const { classification, ...rest } = post;
      return {
        ...rest,
        classification: classification as ValidCommitClassification,
      };
    }
    throw err;
  } finally {
    await session.endSession();
  }
  if (!txnOutcome) {
    throw new HttpError(500, "INTERNAL_ERROR", "Payment finalization did not complete.");
  }
  return txnOutcome;
}

/** Validate a transaction via SSLCommerz's Validation API.
 *  Requires a valId; if valId is missing or validation fails, the
 *  returned status will NOT be a documented success status
 *  ("VALID" / "VALIDATED").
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
 * the server-side SSLCommerz Validation API confirms ALL of (documented
 * response contract, order-validation.html):
 *   - status is "VALID" (first successful validation) or "VALIDATED"
 *     (successful transaction already validated previously — expected
 *     on repeat/duplicate callbacks, and equally authoritative)
 *   - the returned tran_id is THIS order's tranId
 *   - the returned val_id exactly echoes the submitted valId
 *   - the returned amount equals THIS order's totalAmount
 *   - the returned currency is BDT
 * APIConnect or any other response field is never treated as proof of
 * payment success. A VALIDATED result follows the exact same
 * idempotency/committed-state classification as VALID downstream, so
 * repeat validations can never deduct inventory twice.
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

  if (valStatus !== "VALID" && valStatus !== "VALIDATED") {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_FAILED",
      message: "SSLCommerz validation did not return a successful status.",
    };
  }

  const r: Record<string, unknown> =
    result && typeof result === "object"
      ? (result as Record<string, unknown>)
      : {};

  const returnedTranId: string = typeof r.tran_id === "string" ? r.tran_id : "";
  if (returnedTranId === "" || returnedTranId !== order.tranId) {
    return {
      ok: false,
      status: 400,
      code: "TRAN_ID_MISMATCH",
      message: "SSLCommerz returned tran_id does not match order tran_id.",
    };
  }

  const returnedValId: string = typeof r.val_id === "string" ? r.val_id : "";
  if (returnedValId === "" || returnedValId !== valId) {
    return {
      ok: false,
      status: 400,
      code: "VAL_ID_MISMATCH",
      message: "SSLCommerz returned val_id does not match the submitted val_id.",
    };
  }

  const rawAmount: unknown = r.amount;
  const returnedAmount: number =
    typeof rawAmount === "string" && rawAmount.trim() !== ""
      ? Number(rawAmount)
      : typeof rawAmount === "number"
        ? rawAmount
        : NaN;
  if (!Number.isFinite(returnedAmount) || returnedAmount !== order.totalAmount) {
    return {
      ok: false,
      status: 400,
      code: "AMOUNT_MISMATCH",
      message: "SSLCommerz returned amount does not match order totalAmount.",
    };
  }

  const returnedCurrency: string =
    typeof r.currency === "string" ? r.currency : "";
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

// ---------------------------------------------------------------------------
// Callback response helpers — content negotiation (Task 14, Step 6).
//
// Browser form callbacks (Accept: text/html) receive an HTTP 303
// redirect to the frontend result route; every other caller (tools,
// tests, API clients) keeps the exact JSON response behaviour.
// IPN never uses these helpers — it stays JSON-only, unchanged.
// ---------------------------------------------------------------------------

type CallbackPage = "success" | "fail" | "cancel";

/** True only for browser navigations that accept HTML. */
function wantsHtml(req: any): boolean {
  const accept = req?.headers?.accept;
  return typeof accept === "string" && accept.toLowerCase().includes("text/html");
}

/** Absolute frontend result URL, or null when no frontend origin is configured. */
function resultLocation(page: CallbackPage, tranId?: string): string | null {
  const base = loadFrontendBaseUrl();
  if (!base) return null;
  const query = tranId ? `?tran_id=${encodeURIComponent(tranId)}` : "";
  return `${base}/payment/${page}${query}`;
}

/**
 * Send a fail/cancel (or success) callback response.
 * `redirect` is only used for HTML clients; JSON callers always get
 * `httpStatus` + `json` unchanged. When no frontend origin is
 * configured, everything falls back to JSON (never crashes).
 */
function sendCallbackResponse(
  req: any,
  res: any,
  opts: {
    httpStatus: number;
    json: Record<string, unknown>;
    redirect: CallbackPage | null;
    tranId?: string;
  },
): void {
  if (opts.redirect && wantsHtml(req)) {
    const location = resultLocation(opts.redirect, opts.tranId);
    if (location) {
      res.redirect(303, location);
      return;
    }
  }
  res.status(opts.httpStatus).json(opts.json);
}

/**
 * Success-callback response with the same content negotiation: browsers
 * (Accept: text/html) are 303-redirected to the matching result page —
 * `/payment/success` for a 2xx outcome, `/payment/fail` otherwise — and
 * the page then derives the REAL state from the server. JSON callers
 * receive the exact Step 5 response body, byte-for-byte.
 */
function sendSuccessCallbackResponse(
  req: any,
  res: any,
  opts: { httpStatus: number; json: Record<string, unknown>; tranId?: string },
): void {
  if (wantsHtml(req)) {
    const page: CallbackPage =
      opts.httpStatus >= 200 && opts.httpStatus < 300 ? "success" : "fail";
    const location = resultLocation(page, opts.tranId);
    if (location) {
      res.redirect(303, location);
      return;
    }
  }
  res.status(opts.httpStatus).json(opts.json);
}

/**
 * Message-only audit line for callback decisions. Never includes
 * credentials, tokens, callback payloads or gateway internals — only
 * the reference ids, the matrix case and the action taken.
 */
function auditCallback(entry: Record<string, unknown>): void {
  console.info("[payment-callback]", JSON.stringify(entry));
}

/**
 * Read the ONLY callback field this handler acts on: `tran_id`
 * (POST body, GET query tolerated as transport). Body `status`,
 * `amount`, `currency` and `card_type` are never read — the endpoint
 * name never classifies the transaction either (approved v4 matrix).
 */
function readTranId(req: any): string | null {
  const body = req?.body;
  const fromBody =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).tran_id
      : undefined;
  const fromQuery = req?.query?.tran_id;
  const raw =
    typeof fromBody === "string"
      ? fromBody
      : typeof fromQuery === "string"
        ? fromQuery
        : "";
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 100) return null;
  return trimmed;
}

// ---------------------------------------------------------------------------
// Fail/cancel verification classification (approved v4 decision matrix).
// The class is derived SOLELY from the authoritative Order Query API
// result — never from the endpoint, never from callback fields.
// ---------------------------------------------------------------------------

type VerificationCase =
  | "C1_PAID" // VALID/VALIDATED → success flow owns the order
  | "C2_PENDING" // still in flight → keep pending
  | "C3_FAILED" // authenticated FAILED transaction → guarded write
  | "C4_NO_RECORD" // no gateway record → no writes, keep pending
  | "C5_MISMATCH" // amount/currency/status anomaly → no writes
  | "C6_UNAVAILABLE"; // query unavailable → fail closed, no writes

type QueryVerdict = {
  verificationCase: VerificationCase;
  cardType: string;
  detail: string;
};

/** Gateway amount matches the order total (missing/empty never matches). */
function amountMatches(
  element: GatewayQueryElement,
  order: { totalAmount: number },
): boolean {
  const raw = element.amount;
  if (typeof raw !== "string" && typeof raw !== "number") return false;
  if (typeof raw === "string" && raw.trim() === "") return false;
  const value = Number(raw);
  return Number.isFinite(value) && value === order.totalAmount;
}

function currencyMatches(element: GatewayQueryElement): boolean {
  return element.currency === "BDT";
}

/**
 * Classify Order Query API elements for a specific order.
 *
 * C1 requires matching tran_id + amount + currency (a VALID element
 * that does not match our order is an anomaly, not a payment).
 * C3 requires EVERY matching element to be documented-FAILED with
 * matching amount and currency — only then is a failure authenticated.
 * Any undocumented status or identity mismatch → C5 (fail closed).
 */
function classifyQueryElements(
  elements: GatewayQueryElement[],
  order: { tranId: string; totalAmount: number },
): QueryVerdict {
  const matching = elements.filter(
    (element) => (element.tran_id ?? "") === order.tranId,
  );
  if (matching.length === 0) {
    return {
      verificationCase: "C4_NO_RECORD",
      cardType: "",
      detail: "no element matched the order tran_id",
    };
  }

  const identityOk = (element: GatewayQueryElement): boolean =>
    amountMatches(element, order) && currencyMatches(element);

  const success = matching.filter(
    (element) => element.status === "VALID" || element.status === "VALIDATED",
  );
  const firstSuccess = success[0];
  if (firstSuccess) {
    return success.every(identityOk)
      ? {
          verificationCase: "C1_PAID",
          cardType: firstSuccess.card_type ?? "",
          detail: `status=${firstSuccess.status}`,
        }
      : {
          verificationCase: "C5_MISMATCH",
          cardType: "",
          detail: "successful element did not match order amount/currency",
        };
  }

  if (matching.some((element) => element.status === "PENDING")) {
    return {
      verificationCase: "C2_PENDING",
      cardType: "",
      detail: "transaction still pending",
    };
  }

  const failed = matching.filter((element) => element.status === "FAILED");
  const firstFailed = failed[0];
  if (firstFailed && failed.length === matching.length) {
    return failed.every(identityOk)
      ? {
          verificationCase: "C3_FAILED",
          cardType: firstFailed.card_type ?? "",
          detail: `FAILED x${failed.length}`,
        }
      : {
          verificationCase: "C5_MISMATCH",
          cardType: "",
          detail: "FAILED element did not match order amount/currency",
        };
  }

  // Only documented statuses are accepted; anything else is an anomaly.
  const statuses = [...new Set(matching.map((element) => element.status))];
  return {
    verificationCase: "C5_MISMATCH",
    cardType: "",
    detail: `undocumented status value(s): ${statuses.join(",") || "empty"}`,
  };
}

// ---------------------------------------------------------------------------
// Authenticated failure persistence (signed IPN) + browser C3 transition.
//
// Lock order Payment -> Order (same first lock as the VALID commit).
// Batch inventory is NEVER in scope here: failed/cancelled callbacks
// cannot deduct or restore stock.
// ---------------------------------------------------------------------------

/**
 * Thrown inside the transaction to abort it with a deterministic
 * reason. Carries no 'TransientTransactionError' label, so the driver
 * never retries it. Every abort rolls back BOTH documents (or neither).
 */
class FailWriteAbort extends Error {
  readonly reason: "record-exists" | "already-paid" | "state-changed";
  constructor(reason: FailWriteAbort["reason"]) {
    super("Verified-failure write aborted: " + reason);
    this.name = "FailWriteAbort";
    this.reason = reason;
  }
}

type FailWriteOutcome =
  | { written: true }
  | { written: false; reason: FailWriteAbort["reason"] };

/**
 * Persist an authenticated FAILED/CANCELLED result atomically.
 * Shared by the signed-IPN handlers and the browser C3 path (the
 * ONLY writer of FAILED/CANCELLED Payment records):
 *
 *  1. in-transaction re-check — any existing Payment aborts: records
 *     are immutable and never overwritten or reclassified (R1b);
 *  2. insert-only Payment first ($setOnInsert on the unique
 *     (orderId, tranId) key) with the authenticated status;
 *  3. conditional order transition {pending, unpaid} -> failed
 *     (single-winner; paid orders can never be downgraded). An
 *     already-failed order without a record (e.g. a legacy order-only
 *     failure, or a browser C3 that raced an IPN) takes the heal
 *     branch: the record is filled, the order is left untouched —
 *     exactly one record results (R3).
 *
 * Any abort rolls back both documents, so a half-written state
 * (failed order without record caused by THIS write, or record
 * without failed order) is impossible. Duplicate-key errors are
 * recovered as 'record-exists'; the caller re-reads committed state.
 */
async function persistVerifiedStatus(
  order: {
    _id: any;
    tranId: string;
    totalAmount: number;
    buyerEmail: string;
    operatorEmail: string;
    cropName: string;
    batchId: any;
  },
  recordStatus: "FAILED" | "CANCELLED",
  cardType: string,
): Promise<FailWriteOutcome> {
  const session = await mongoose.startSession();
  let outcome: FailWriteOutcome | undefined;
  try {
    await session.withTransaction(async () => {
      // 1. Never touch an existing record (R1b immutability).
      const existing = await Payment.findOne({
        orderId: order._id,
        tranId: order.tranId,
      })
        .session(session)
        .lean();
      if (existing) {
        throw new FailWriteAbort(
          existing.status === "VALID" ? "already-paid" : "record-exists",
        );
      }

      // 2. Insert-only record first (Payment lock); first status wins.
      try {
        await Payment.findOneAndUpdate(
          { orderId: order._id, tranId: order.tranId },
          {
            $setOnInsert: {
              orderId: order._id,
              tranId: order.tranId,
              amount: order.totalAmount,
              currency: "BDT",
              status: recordStatus,
              cardType: cardType || "",
              buyerEmail: order.buyerEmail,
              operatorEmail: order.operatorEmail,
              cropName: order.cropName,
              batchId: order.batchId,
              createdAt: new Date(),
            },
          },
          { upsert: true, session, setDefaultsOnInsert: true },
        );
      } catch (err) {
        if (isDuplicateKey(err)) throw new FailWriteAbort("record-exists");
        throw err;
      }

      // 3. Conditional single-winner order transition. 'paymentStatus'
      //    stays "unpaid"; the Batch collection is never touched.
      const updated = await Order.findOneAndUpdate(
        { _id: order._id, status: "pending", paymentStatus: "unpaid" },
        { $set: { status: "failed" } },
        { returnDocument: "after", session },
      );
      if (!updated) {
        const current = await Order.findOne({ _id: order._id })
          .session(session)
          .lean();
        if (current && current.status === "failed") {
          // Heal branch (R3): browser C3 already failed the order;
          // fill the record, leave the order untouched.
        } else if (
          current &&
          (current.paymentStatus === "paid" ||
            current.status === "confirmed" ||
            current.status === "dispatched" ||
            current.status === "delivered")
        ) {
          throw new FailWriteAbort("already-paid");
        } else {
          throw new FailWriteAbort("state-changed");
        }
      }

      outcome = { written: true };
    });
  } catch (err) {
    if (err instanceof FailWriteAbort) {
      return { written: false, reason: err.reason };
    }
    if (isDuplicateKey(err)) {
      return { written: false, reason: "record-exists" };
    }
    throw err;
  } finally {
    await session.endSession();
  }
  return outcome ?? { written: false, reason: "state-changed" };
}

/**
 * Browser C3 failure classification (Task 14 correction, approved).
 *
 * Precondition (enforced by the caller): the credential-authenticated
 * Order Query API returned C3 — every tran-matching element is
 * documented-FAILED with matching amount/currency. That authenticates
 * that the transaction failed, so a FAILED record is always justified.
 *
 * A CANCELLED record additionally requires signed evidence: the
 * callback body must pass the official signature verification AND its
 * signed fields must match this order (status CANCELLED, tran_id,
 * amount, currency BDT, configured store_id). Anything else —
 * unsigned or forged bodies, endpoint name alone — yields FAILED with
 * subtypeSource "query-only-unconfirmed": SSLCommerz documents no
 * CANCELLED status on the Query API, so cancellation is never
 * fabricated from the endpoint or an unverified body.
 */
function classifyBrowserFailure(
  req: any,
  order: { tranId: string; totalAmount: number },
): {
  recordStatus: "FAILED" | "CANCELLED";
  subtypeSource: "signed-body" | "query-only-unconfirmed";
} {
  try {
    const config = loadSslCommerzConfig();
    const body = req?.body;
    const sig = verifyIpnSignature(body, {
      storePassword: config.storePassword,
      storeId: config.storeId,
    });
    if (sig.ok) {
      const b = body as Record<string, unknown>;
      const matches =
        b.tran_id === order.tranId &&
        Number(b.amount) === order.totalAmount &&
        b.currency === "BDT" &&
        b.store_id === config.storeId;
      if (matches && b.status === "CANCELLED") {
        return { recordStatus: "CANCELLED", subtypeSource: "signed-body" };
      }
      if (matches && b.status === "FAILED") {
        return { recordStatus: "FAILED", subtypeSource: "signed-body" };
      }
    }
  } catch {
    // Configuration/signature problems fail closed to the
    // Query-authenticated FAILED classification below.
  }
  return { recordStatus: "FAILED", subtypeSource: "query-only-unconfirmed" };
}

/** True when the order can never be failed again (paid lifecycle). */
function isPaidOrder(order: { status: string; paymentStatus: string }): boolean {
  return (
    order.paymentStatus === "paid" ||
    order.status === "confirmed" ||
    order.status === "dispatched" ||
    order.status === "delivered"
  );
}

// ---------------------------------------------------------------------------
// Shared fail/cancel callback handler (approved v4 matrix + correction).
//
// The fail and cancel endpoints are pure VERIFICATION TRIGGERS: the
// endpoint name never determines the classification, and unauthenticated
// callback fields are never read for decisions. Every outcome below is
// derived from the credential-authenticated Order Query API. A C3
// result writes through the shared persistVerifiedStatus transaction
// (FAILED, or CANCELLED only with valid signed-body evidence — see
// classifyBrowserFailure); every other outcome writes nothing.
// ---------------------------------------------------------------------------

async function handleVerificationCallback(
  endpoint: "fail" | "cancel",
  req: any,
  res: any,
): Promise<void> {
  try {
    const tranId = readTranId(req);
    if (!tranId) {
      auditCallback({ endpoint, case: "NO_TRAN_ID", action: "none" });
      return sendCallbackResponse(req, res, {
        httpStatus: 400,
        json: {
          error: "INVALID_INPUT",
          message: 'Missing or invalid "tran_id".',
        },
        redirect: endpoint,
      });
    }

    // 1. Find the order by its server-stored tranId.
    const order: any = await findOrderByTranId(tranId);
    if (!order) {
      auditCallback({ endpoint, tranId, case: "ORDER_NOT_FOUND", action: "none" });
      return sendCallbackResponse(req, res, {
        httpStatus: 404,
        json: { error: "ORDER_NOT_FOUND", message: "Order not found." },
        redirect: endpoint,
        tranId,
      });
    }

    // 2. Stage-0 refuse-guard: a paid order or an existing VALID payment
    //    is never downgraded or failed — the success/IPN flow owns it.
    if (isPaidOrder(order)) {
      auditCallback({
        endpoint,
        tranId,
        orderId: String(order._id),
        case: "ALREADY_PAID",
        action: "none",
      });
      return sendCallbackResponse(req, res, {
        httpStatus: 200,
        json: {
          received: true,
          message: "Already paid — order left unchanged.",
        },
        redirect: "success",
        tranId,
      });
    }
    const validPayment = await Payment.findOne({
      orderId: order._id,
      tranId: order.tranId,
      status: "VALID",
    }).lean();
    if (validPayment) {
      if (order.status === "cancelled" && order.paymentStatus === "refund_pending") {
        // R1e: legitimate stock-exhaustion state — normal idempotent
        // refund-pending outcome, explicitly NOT a conflict.
        auditCallback({
          endpoint,
          tranId,
          orderId: String(order._id),
          case: "REFUND_PENDING_EXISTS",
          action: "none",
        });
        return sendCallbackResponse(req, res, {
          httpStatus: 200,
          json: {
            received: true,
            message: "Already processed — refund pending; order left unchanged.",
            orderStatus: order.status,
            paymentStatus: order.paymentStatus,
          },
          redirect: "success",
          tranId,
        });
      }
      auditCallback({
        endpoint,
        tranId,
        orderId: String(order._id),
        case: "VALID_PAYMENT_EXISTS",
        action: "none",
      });
      return sendCallbackResponse(req, res, {
        httpStatus: 200,
        json: {
          received: true,
          message: "A validated payment already exists — order left unchanged.",
        },
        redirect: "success",
        tranId,
      });
    }
    const existingRecord = await Payment.findOne({
      orderId: order._id,
      tranId: order.tranId,
    }).lean();
    if (existingRecord) {
      // R1b: an authoritative signed-IPN FAILED/CANCELLED record is
      // immutable — browser callbacks change nothing.
      auditCallback({
        endpoint,
        tranId,
        orderId: String(order._id),
        case: "RECORD_EXISTS",
        action: "none",
      });
      return sendCallbackResponse(req, res, {
        httpStatus: 200,
        json: { received: true, message: "Already processed." },
        redirect: endpoint,
        tranId,
      });
    }
    // Failed order WITHOUT a payment record (e.g. legacy order-only
    // failures from before the Task 14 correction): do NOT short-circuit.
    // Fall through to Query verification so a C3 result can heal-fill
    // the missing record via persistVerifiedStatus. The order itself
    // is never reopened — C1/C2/C4/C5/C6 outcomes still write nothing.

    // 3. Authoritative server-side verification (cases C1–C6).
    const outcome = await queryGatewayTransaction(tranId);

    if (outcome.kind === "unavailable") {
      // C6 — fail closed: no writes, never assume failure.
      auditCallback({
        endpoint,
        tranId,
        orderId: String(order._id),
        case: "C6_UNAVAILABLE",
        detail: outcome.reason,
        action: "none",
      });
      return sendCallbackResponse(req, res, {
        httpStatus: 502,
        json: {
          error: "VERIFICATION_UNAVAILABLE",
          message:
            "Gateway verification is unavailable — no changes were made.",
        },
        redirect: endpoint,
        tranId,
      });
    }

    if (outcome.kind === "no-record") {
      // C4 — absence of a gateway record is NOT proof of failure or
      // cancellation: no writes, order stays pending/unpaid, and a
      // later verified gateway result (success/IPN/FAILED) resolves it.
      auditCallback({
        endpoint,
        tranId,
        orderId: String(order._id),
        case: "C4_NO_RECORD",
        action: "none",
      });
      return sendCallbackResponse(req, res, {
        httpStatus: 200,
        json: {
          received: true,
          message:
            "No gateway record for this transaction — order left pending.",
        },
        redirect: endpoint,
        tranId,
      });
    }

    const verdict = classifyQueryElements(outcome.elements, order);

    if (verdict.verificationCase === "C3_FAILED") {
      // Browser C3 (Task 14 correction): the Query API has
      // authenticated the failure server-to-server, so this path now
      // writes through the SHARED transactional persistence — exactly
      // one FAILED record (or CANCELLED with signed evidence, see
      // classifyBrowserFailure) atomically with the order transition.
      // First committed record wins; a later signed IPN with the same
      // status is an idempotent duplicate, a conflicting one is
      // acknowledged as a conflict. Inventory is never touched.
      const classification = classifyBrowserFailure(req, order);
      const write = await persistVerifiedStatus(
        order,
        classification.recordStatus,
        verdict.cardType,
      );
      if (write.written) {
        auditCallback({
          endpoint,
          tranId,
          orderId: String(order._id),
          case: "C3_FAILED",
          detail: verdict.detail,
          subtype: classification.subtypeSource,
          action:
            "order→failed, record=" +
            classification.recordStatus +
            " (browser, Query-authenticated)",
        });
        return sendCallbackResponse(req, res, {
          httpStatus: 200,
          json: {
            received: true,
            message:
              classification.recordStatus +
              " Payment recorded — order marked failed." +
              (classification.subtypeSource === "query-only-unconfirmed"
                ? " Cancellation subtype unconfirmed — signed IPN is authoritative if it arrives."
                : ""),
          },
          redirect: endpoint,
          tranId,
        });
      }

      // Lost the race / record already exists: report COMMITTED state,
      // not intent (same re-read pattern as the transition-only path).
      const current: any = await findOrderByTranId(tranId);
      const currentPayment: any = current
        ? await Payment.findOne({ orderId: current._id, tranId: current.tranId }).lean()
        : null;
      if (current && isPaidOrder(current)) {
        auditCallback({
          endpoint,
          tranId,
          orderId: String(order._id),
          case: "C3_FAILED",
          action: "aborted (already paid)",
        });
        return sendCallbackResponse(req, res, {
          httpStatus: 200,
          json: { received: true, message: "Already paid — order left unchanged." },
          redirect: "success",
          tranId,
        });
      }
      if (
        currentPayment?.status === "VALID" &&
        current?.status === "cancelled" &&
        current?.paymentStatus === "refund_pending"
      ) {
        auditCallback({
          endpoint,
          tranId,
          orderId: String(order._id),
          case: "REFUND_PENDING_EXISTS",
          action: "none",
        });
        return sendCallbackResponse(req, res, {
          httpStatus: 200,
          json: {
            received: true,
            message: "Already processed — refund pending; order left unchanged.",
            orderStatus: current.status,
            paymentStatus: current.paymentStatus,
          },
          redirect: "success",
          tranId,
        });
      }
      auditCallback({
        endpoint,
        tranId,
        orderId: String(order._id),
        case: "C3_FAILED",
        subtype: classification.subtypeSource,
        action: "no write (" + write.reason + ")",
      });
      return sendCallbackResponse(req, res, {
        httpStatus: 200,
        json: {
          received: true,
          message: currentPayment ? "Already processed." : "Order state changed — no changes were made.",
        },
        redirect: endpoint,
        tranId,
      });
    }

    // C1 / C2 / C5 — no database writes in any of these branches.
    if (verdict.verificationCase === "C1_PAID") {
      auditCallback({
        endpoint,
        tranId,
        orderId: String(order._id),
        case: "C1_PAID",
        detail: verdict.detail,
        action: "none (success/IPN flow owns the order)",
      });
      return sendCallbackResponse(req, res, {
        httpStatus: 200,
        json: {
          received: true,
          message:
            "Gateway reports a successful payment — order left unchanged.",
        },
        // Redirect according to the callback endpoint (approved spec);
        // the result page derives its state from the server anyway.
        redirect: endpoint,
        tranId,
      });
    }

    if (verdict.verificationCase === "C2_PENDING") {
      auditCallback({
        endpoint,
        tranId,
        orderId: String(order._id),
        case: "C2_PENDING",
        action: "none (order left pending)",
      });
      return sendCallbackResponse(req, res, {
        httpStatus: 200,
        json: {
          received: true,
          message: "Transaction still pending — order left pending.",
        },
        redirect: endpoint,
        tranId,
      });
    }

    // C5 — amount/currency/status anomaly: no writes, log safely.
    auditCallback({
      endpoint,
      tranId,
      orderId: String(order._id),
      case: "C5_MISMATCH",
      detail: verdict.detail,
      action: "none",
    });
    return sendCallbackResponse(req, res, {
      httpStatus: 502,
      json: {
        error: "VERIFICATION_MISMATCH",
        message: "Gateway response did not match this order — no changes were made.",
      },
      redirect: endpoint,
      tranId,
    });
  } catch (err: any) {
    if (err instanceof HttpError) {
      return sendCallbackResponse(req, res, {
        httpStatus: err.status,
        json: { error: err.code, message: err.message },
        redirect: endpoint,
      });
    }
    console.error(`${endpoint} callback error:`, err);
    return sendCallbackResponse(req, res, {
      httpStatus: 500,
      json: { error: "INTERNAL_ERROR", message: "Something went wrong." },
      redirect: endpoint,
    });
  }
}

/**
 * Signed VALID IPN handling (v5). The signature has already been
 * verified by the caller. A VALID IPN never confirms an order or
 * deducts inventory on its signature alone: the existing Step 5
 * Validation API check must pass, then the single atomic commit
 * runs. Terminal committed states (R1a/R1b/R1c/R1e) are acknowledged
 * with zero writes; authenticated conflicts are audit-logged.
 */
async function handleIpnValid(
  order: any,
  valId: string,
  cardType: string,
  res: any,
): Promise<void> {
  const tranId: string = order.tranId;
  const orderId = String(order._id);

  if (!valId) {
    auditCallback({
      endpoint: "ipn",
      tranId,
      orderId,
      case: "IPN_SIGNATURE_REJECTED",
      reason: "uncovered-critical-field",
      action: "none",
    });
    res.status(200).json({ received: true, message: "Unverified transaction — no Payment created." });
    return;
  }

  const verification = await verifyGatewayForOrder(order, valId);
  if (!verification.ok) {
    const existing: any = await findExistingPayment(orderId, tranId);
    auditCallback({ endpoint: "ipn", tranId, orderId, case: "IPN_UNVERIFIED", action: "none" });
    if (existing) {
      const fresh: any = await findOrderByTranId(tranId);
      res.status(200).json({
        received: true,
        message: "Already processed.",
        orderStatus: fresh?.status,
        paymentStatus: fresh?.paymentStatus,
      });
      return;
    }
    res.status(200).json({ received: true, message: "Unverified transaction — no Payment created." });
    return;
  }

  const outcome = await commitValidatedPayment(order, { valId, cardType });

  if (outcome.classification === "committed" || outcome.classification === "healed_claim") {
    auditCallback({
      endpoint: "ipn",
      tranId,
      orderId,
      case: "IPN_VALID",
      action:
        outcome.state === "refund_pending"
          ? "record=VALID, order cancelled/refund_pending (no deduction)"
          : "record=VALID, order confirmed/paid, inventory deducted",
    });
    res.status(200).json({
      success: true,
      paymentId: outcome.paymentId,
      message:
        outcome.state === "refund_pending"
          ? "IPN processed as VALID — harvest unavailable, refund pending."
          : "IPN processed as VALID.",
      orderStatus: outcome.orderStatus,
      paymentStatus: outcome.paymentStatus,
    });
    return;
  }

  if (outcome.classification === "refund_pending_existing") {
    // R1e: legitimate stock-exhaustion state — normal idempotent
    // outcome, explicitly NOT a conflict.
    auditCallback({ endpoint: "ipn", tranId, orderId, case: "REFUND_PENDING_EXISTS", action: "none" });
    res.status(200).json({
      received: true,
      message: "Already processed.",
      orderStatus: outcome.orderStatus,
      paymentStatus: outcome.paymentStatus,
    });
    return;
  }

  if (outcome.classification === "already_paid") {
    auditCallback({ endpoint: "ipn", tranId, orderId, case: "IPN_VALID", action: "already processed" });
    res.status(200).json({
      received: true,
      message: "Already processed.",
      orderStatus: outcome.orderStatus,
      paymentStatus: outcome.paymentStatus,
    });
    return;
  }

  if (outcome.classification === "conflict_record") {
    auditCallback({ endpoint: "ipn", tranId, orderId, case: "CONFLICT_VALID_AFTER_RECORD", action: "none" });
    res.status(200).json({
      received: true,
      message: "Already processed — conflicting VALID IPN ignored.",
      orderStatus: outcome.orderStatus,
      paymentStatus: outcome.paymentStatus,
    });
    return;
  }

  if (outcome.classification === "conflict_failed_no_record") {
    auditCallback({ endpoint: "ipn", tranId, orderId, case: "CONFLICT_VALID_AFTER_FAILED_ORDER", action: "none" });
    res.status(200).json({
      received: true,
      message: "Already processed — conflicting VALID IPN ignored.",
      orderStatus: outcome.orderStatus,
      paymentStatus: outcome.paymentStatus,
    });
    return;
  }

  res.status(200).json({
    received: true,
    message: "Already processed.",
    orderStatus: outcome.orderStatus,
    paymentStatus: outcome.paymentStatus,
  });
}

/**
 * Signed FAILED/CANCELLED IPN handling (v5). The signature and the
 * transaction match have already been verified by the caller. Only
 * this path creates FAILED/CANCELLED Payment records, atomically
 * with the order failure transition; inventory is never touched.
 * Existing records are immutable (R1b); conflicts are acknowledged
 * and audit-logged, never silently applied.
 */
async function handleIpnFailure(
  order: any,
  status: "FAILED" | "CANCELLED",
  cardType: string,
  res: any,
): Promise<void> {
  const tranId: string = order.tranId;
  const orderId = String(order._id);

  const write = await persistVerifiedStatus(order, status, cardType);
  if (write.written) {
    const payment: any = await findExistingPayment(orderId, tranId);
    auditCallback({
      endpoint: "ipn",
      tranId,
      orderId,
      case: "IPN_" + status,
      action: "order failed, record=" + status,
    });
    res.status(200).json({
      received: true,
      success: true,
      paymentId: payment ? String(payment._id) : "",
      message: "IPN processed as " + status + " — order marked failed.",
      orderStatus: "failed",
      paymentStatus: "unpaid",
    });
    return;
  }

  // Committed-state re-read: describe reality, never this attempt.
  const fresh: any = await findOrderByTranId(tranId);
  const current: any = await findExistingPayment(orderId, tranId);

  if (
    current?.status === "VALID" &&
    fresh?.status === "cancelled" &&
    fresh?.paymentStatus === "refund_pending"
  ) {
    auditCallback({ endpoint: "ipn", tranId, orderId, case: "REFUND_PENDING_EXISTS", action: "none" });
    res.status(200).json({
      received: true,
      message: "Already processed.",
      orderStatus: fresh.status,
      paymentStatus: fresh.paymentStatus,
    });
    return;
  }

  if (current?.status === "FAILED" || current?.status === "CANCELLED") {
    if (current.status === status) {
      auditCallback({ endpoint: "ipn", tranId, orderId, case: "IPN_" + status, action: "already processed" });
      res.status(200).json({
        received: true,
        message: "Already processed.",
        orderStatus: fresh?.status,
        paymentStatus: fresh?.paymentStatus,
      });
    } else {
      auditCallback({ endpoint: "ipn", tranId, orderId, case: "CONFLICT_IPN_AFTER_RECORD", action: "none" });
      res.status(200).json({
        received: true,
        message: "Already processed — conflicting IPN ignored.",
        orderStatus: fresh?.status,
        paymentStatus: fresh?.paymentStatus,
      });
    }
    return;
  }

  if (current?.status === "VALID") {
    auditCallback({ endpoint: "ipn", tranId, orderId, case: "CONFLICT_IPN_AFTER_RECORD", action: "none" });
    res.status(200).json({
      received: true,
      message: "Already processed — conflicting IPN ignored.",
      orderStatus: fresh?.status,
      paymentStatus: fresh?.paymentStatus,
    });
    return;
  }

  auditCallback({
    endpoint: "ipn",
    tranId,
    orderId,
    case: "IPN_" + status,
    action: "no write (" + write.reason + ")",
  });
  res.status(200).json({
    received: true,
    message:
      write.reason === "already-paid"
        ? "Already processed."
        : "Order state changed — no changes were made.",
    orderStatus: fresh?.status,
    paymentStatus: fresh?.paymentStatus,
  });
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
        return sendSuccessCallbackResponse(req, res, {
          httpStatus: 404,
          json: { error: "ORDER_NOT_FOUND", message: "Order not found." },
          tranId: tran_id,
        });
      }

      // 2.-6. Full trusted verification against THIS order — the server
      //    side Validation API only (status VALID/VALIDATED, tran_id,
      //    val_id, amount, BDT currency), identical for success and IPN callbacks. A
      //    valid val_id from a different transaction never passes.
      //    On any failure: no Payment record, no Order change.
      const verification = await verifyGatewayForOrder(order, val_id);
      if (!verification.ok) {
        return sendSuccessCallbackResponse(req, res, {
          httpStatus: verification.status,
          json: { error: verification.code, message: verification.message },
          tranId: tran_id,
        });
      }

      // 7.-9. ONE atomic commit (v5): VALID Payment insert + conditional
      //    Batch deduction + conditional Order transition in a single
      //    MongoDB transaction (Payment -> Batch -> Order lock order).
      //    Terminal committed states (R1a paid, R1b immutable failure
      //    record, R1c failed order, R1e VALID + refund_pending) are
      //    classified and reported with zero writes.
      const outcome = await commitValidatedPayment(order, {
        valId: val_id,
        cardType: card_type || "",
      });
      if (outcome.classification.startsWith("conflict")) {
        auditCallback({
          endpoint: "success",
          tranId: order.tranId,
          orderId: String(order._id),
          case:
            outcome.classification === "conflict_record"
              ? "CONFLICT_VALID_AFTER_RECORD"
              : "CONFLICT_VALID_AFTER_FAILED_ORDER",
          action: "none",
        });
      }
      const finalization = outcome;

      return sendSuccessCallbackResponse(req, res, {
        httpStatus: 200,
        json: {
          success: true,
          message:
            finalization.state === "refund_pending"
              ? "Payment validated, but the harvest is no longer available. A refund is pending."
              : finalization.state === "unchanged"
                ? "Payment validated. The order was not modified."
                : "Payment validated",
          data: {
            paymentId: outcome.paymentId ?? "",
            orderTranId: order.tranId,
            orderStatus: finalization.orderStatus,
            paymentStatus: finalization.paymentStatus,
          },
        },
        tranId: order.tranId,
      });
    } catch (err: any) {
      if (err instanceof HttpError)
        return sendSuccessCallbackResponse(req, res, {
          httpStatus: err.status,
          json: { error: err.code, message: err.message },
        });
      console.error("Success callback error:", err);
      return sendSuccessCallbackResponse(req, res, {
        httpStatus: 500,
        json: { error: "INTERNAL_ERROR", message: "Something went wrong." },
      });
    }
  },

  /** FAIL callback (Task 14, Step 6 + correction).
   *  A pure verification trigger: the endpoint name never classifies the
   *  transaction. The credential-authenticated Order Query API result is
   *  the only source of truth — only an authenticated FAILED result with
   *  matching amount/currency writes: one FAILED Payment record (or
   *  CANCELLED with valid signed-body evidence) atomically with the
   *  order transition pending/unpaid -> failed, via the shared
   *  persistVerifiedStatus transaction. VALID/VALIDATED, PENDING,
   *  no-record, mismatch and unavailable outcomes perform ZERO writes.
   *  Browser clients get an HTTP 303 redirect to /payment/fail; JSON
   *  callers keep JSON.
   */
  fail: async (req: any, res: any) => {
    await handleVerificationCallback("fail", req, res);
  },

  /** CANCEL callback (Task 14, Step 6 + correction).
   *  Identical verification trigger to /fail: an authenticated FAILED
   *  Query result writes one Payment record atomically with the order
   *  failure — CANCELLED only with valid signed-body evidence matching
   *  this order (never fabricated from the endpoint alone); otherwise
   *  FAILED with the subtype recorded as unconfirmed. Every other
   *  outcome performs ZERO writes. Browser clients get an HTTP 303
   *  redirect to /payment/cancel; JSON callers keep JSON.
   */
  cancel: async (req: any, res: any) => {
    await handleVerificationCallback("cancel", req, res);
  },

  /** IPN callback (Task 14 v5 — authenticated IPN status processing).
   *  Always JSON, never a redirect. Order of operations:
   *  1. Verify the SSLCommerz signature FIRST (verify_sign/verify_key
   *     MD5 procedure over the exact received fields) — an invalid or
   *     unsigned IPN is acknowledged with ZERO database access.
   *  2. Match the transaction to its order: tran_id resolves the
   *     order; amount must equal the order total; currency must be
   *     BDT; store_id was already matched to the configured merchant
   *     during signature verification.
   *  3. Dispatch on the authenticated status: VALID runs the existing
   *     Step 5 Validation API + atomic commit (signature alone never
   *     confirms or deducts); FAILED/CANCELLED persist their immutable
   *     records atomically with the order failure transition;
   *     EXPIRED/UNATTEMPTED/unsupported statuses are acknowledged with
   *     zero writes and an audit entry (no invented enum values).
   */
  ipn: async (req: any, res: any) => {
    try {
      const config = loadSslCommerzConfig();
      const sig = verifyIpnSignature(req.body, {
        storePassword: config.storePassword,
        storeId: config.storeId,
      });
      if (!sig.ok) {
        auditCallback({
          endpoint: "ipn",
          case: "IPN_SIGNATURE_REJECTED",
          reason: sig.reason,
          action: "none",
        });
        return res
          .status(200)
          .json({ received: true, message: "Invalid IPN signature — no changes were made." });
      }

      const body = req.body as Record<string, unknown>;
      const status = body.status as string;
      const tranId = body.tran_id as string;
      const cardType = typeof body.card_type === "string" ? body.card_type : "";
      const valId = typeof body.val_id === "string" ? body.val_id : "";

      const order: any = await findOrderByTranId(tranId);
      if (!order) {
        auditCallback({ endpoint: "ipn", tranId, case: "IPN_UNKNOWN_TRANSACTION", action: "none" });
        return res.status(200).json({ received: true, message: "Unknown transaction." });
      }

      const amount = Number(body.amount as string);
      if (!Number.isFinite(amount) || amount !== order.totalAmount || body.currency !== "BDT") {
        auditCallback({
          endpoint: "ipn",
          tranId,
          orderId: String(order._id),
          case: "IPN_MISMATCH",
          action: "none",
        });
        return res
          .status(200)
          .json({ received: true, message: "IPN transaction did not match this order — no changes were made." });
      }

      if (status === "VALID") {
        return await handleIpnValid(order, valId, cardType, res);
      }
      if (status === "FAILED" || status === "CANCELLED") {
        return await handleIpnFailure(order, status, cardType, res);
      }

      // EXPIRED / UNATTEMPTED / unsupported: acknowledge, audit, zero writes.
      auditCallback({
        endpoint: "ipn",
        tranId,
        orderId: String(order._id),
        case: "IPN_UNSUPPORTED_STATUS",
        detail: status,
        action: "none",
      });
      return res
        .status(200)
        .json({ received: true, message: "IPN status acknowledged — no changes were made." });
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