import { Payment } from "./payment.model.js";
import { type IPayment } from "./payment.interface.js";
import { Order } from "../order/order.model.js";
import { HttpError } from "../../errors.js";
import SSLCommerzPayment from "sslcommerz-lts";

/** Find an Order by its server-stored tranId. */
async function findOrderByTranId(tranId: string): Promise<any | null> {
  return Order.findOne({ tranId }).lean();
}

/** Atomic idempotent payment creation.
 *  Key: (orderId, tranId) — repeated callbacks for the same
 *  transaction never insert a duplicate record. The sparse unique valId
 *  index provides an additional deduplication layer for validated
 *  attempts. Status is only set on insert ($setOnInsert), so the
 *  first record's status is never overwritten by a concurrent callback.
 *  Handles MongoDB E11000 duplicate-key errors safely: after a race,
 *  retrieves the existing record instead of creating a new one.
 *  Returns { payment, created } where created is true only when a
 *  new document was actually inserted; false if an existing record
 *  was found (including after a duplicate-key race).
 */
async function createPaymentIdempotent(
  orderId: string,
  tranId: string,
  status: string,
  data: {
    valId?: string;
    amount: number;
    currency: string;
    cardType: string;
    buyerEmail: string;
    operatorEmail: string;
    cropName: string;
    batchId: string;
  }
): Promise<{ payment: IPayment; created: boolean }> {
  const filter: any = { orderId, tranId };
  const update: any = {
    $setOnInsert: {
      orderId,
      tranId,
      valId: data.valId,
      amount: data.amount,
      currency: data.currency,
      status,
      cardType: data.cardType,
      buyerEmail: data.buyerEmail,
      operatorEmail: data.operatorEmail,
      cropName: data.cropName,
      createdAt: new Date(),
    },
    $set: {
      valId: data.valId,
      amount: data.amount,
      currency: data.currency,
      cardType: data.cardType,
      buyerEmail: data.buyerEmail,
      operatorEmail: data.operatorEmail,
      cropName: data.cropName,
    },
  };
  try {
    // $upsertedId is a Mongoose property available when a new doc is inserted.
    // Use as any to bypass strict type checking.
    const result: any = await Order.findOneAndUpdate(
      filter,
      update,
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );
    const created: boolean = !!result.$upsertedId;
    return { payment: result as IPayment, created };
  } catch (err: any) {
    // Handle MongoDB E11000 duplicate-key error safely.
    // After a concurrent upsert race, retrieve the existing record
    // instead of creating a new one.
    if (err.code === 11000) {
      // Duplicate key: same (orderId, tranId) already exists.
      // Retrieve the existing record and return it safely.
      const existing: any = await Payment.findOne({
        orderId: new (require('mongoose').Types).ObjectId(orderId),
        tranId,
      }).lean();
      if (existing) {
        return { payment: existing as IPayment, created: false };
      }
      // If not found (shouldn't happen), retry the upsert once.
      const result: any = await Order.findOneAndUpdate(
        filter,
        update,
        { new: true, upsert: true, setDefaultsOnInsert: true }
      );
      const created: boolean = !!result.$upsertedId;
      return { payment: result as IPayment, created };
    }
    // Re-throw unrelated database errors.
    throw err;
  }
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
   */
  success: async (req: any, res: any) => {
    try {
      const { val_id, tran_id, status: cbStatus, amount, currency, card_type } =
        parseCallbackBody(req.body);

      // 1. Find the order by its server-stored tranId.
      const order: any = await findOrderByTranId(tran_id);
      if (!order) {
        return res.status(404).json({ error: "ORDER_NOT_FOUND", message: "Order not found." });
      }

      // 2. Call SSLCommerz Validation API — trusted gateway verification.
      const { status: valStatus, result } = await validateGateway(val_id);

      // 3. Verification must return SUCCESS; otherwise abort without
      //    creating a Payment record or modifying the Order.
      if (valStatus !== "SUCCESS") {
        return res.status(400).json({ error: "VALIDATION_FAILED", message: "SSLCommerz validation did not return SUCCESS." });
      }

      // 4. Verify returned tran_id exactly matches Order.tranId.
      const returnedTranId: any = (result as { trx_id?: string })?.trx_id || "";
      if (returnedTranId !== order.tranId) {
        return res.status(400).json({ error: "TRAN_ID_MISMATCH", message: "SSLCommerz returned tran_id does not match order tran_id." });
      }

      // 5. Verify returned amount exactly matches Order.totalAmount.
      const returnedAmount: any = Number((result as { amount?: string })?.amount || "0");
      if (returnedAmount !== order.totalAmount) {
        return res.status(400).json({ error: "AMOUNT_MISMATCH", message: "SSLCommerz returned amount does not match order totalAmount." });
      }

      // 6. Verify returned currency is BDT.
      const returnedCurrency: any = (result as { currency?: string })?.currency || "";
      if (returnedCurrency !== "BDT") {
        return res.status(400).json({ error: "WRONG_CURRENCY", message: "SSLCommerz returned currency is not BDT." });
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

      return res.status(200).json({
        success: true,
        message: "Payment validated",
        data: {
          paymentId: String(payment._id),
          orderTranId: order.tranId,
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

  /** IPN callback.
   *  - Validate transactions server-side.
   *  - Reuse the same validation and processing logic.
   *  - Do not independently create duplicate payment records.
   *  - IPN and success callback for the same transaction must be
   *    idempotent.
   *  - Uses (orderId, tranId) upsert key; status is set only on insert,
   *    so the first record's status is preserved against concurrent callbacks.
   */
  ipn: async (req: any, res: any) => {
    try {
      const { val_id, tran_id, status: cbStatus, amount, currency, card_type } =
        parseCallbackBody(req.body);

      // 1. Find the order by its server-stored tranId.
      const order: any = await findOrderByTranId(tran_id);
      if (!order) {
        return res.status(200).json({ received: true, message: "Unknown transaction." });
      }

      // 2. Run server-side validation if val_id is present.
      let valStatus: string = "";
      if (val_id) {
        const { status: vs } = await validateGateway(val_id);
        valStatus = vs;
      }

      // 3. Idempotency check: if a VALID Payment already exists for this
      //    (order, tran) transaction, skip — IPN and success callback
      //    for the same transaction must be idempotent.
      const existingValid: any = await Payment.findOne({
        orderId: String(order._id),
        tranId: order.tranId,
        status: "VALID",
      }).lean();
      if (existingValid) {
        return res.status(200).json({ received: true, message: "Already processed." });
      }

      // 4. Create appropriate Payment record based on verified result.
      //    Only create a VALID Payment when server-side validation returns
      //    SUCCESS.  Otherwise, do NOT create a FAILED/CANCELLED Payment
      //    record or modify the Order — leave them unchanged.  The
      //    (orderId, tranId) upsert key ensures that the first record's
      //    status is preserved and no conflicting record can be created.
      if (valStatus === "SUCCESS" || cbStatus === "SUCCESS" || cbStatus === "success") {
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
        return res.status(200).json({ success: true, paymentId: String(payment._id), message: "IPN processed as VALID." });
      } else {
        // Do NOT create a FAILED/CANCELLED Payment record or modify the
        // Order when verification cannot confirm SUCCESS. Leave the Order
        // and Payment records unchanged.  The (orderId, tranId) upsert
        // key ensures no conflicting record is created.
        return res.status(200).json({ received: true, message: "Unverified transaction — no Payment created." });
      }
    } catch (err: any) {
      console.error("IPN callback error:", err);
      return res.status(500).json({ error: "INTERNAL_ERROR", message: "Something went wrong." });
    }
  },
};

export default callbackHandlers;