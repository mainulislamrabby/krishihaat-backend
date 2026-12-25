import SSLCommerzPayment from "sslcommerz-lts";
import { loadSslCommerzConfig } from "./sslcommerz.config.js";
import { HttpError } from "../../errors.js";

/**
 * SSLCommerz gateway initialization (Task 14, Step 3).
 *
 * Builds the init request from the server-calculated order values and
 * the trusted server-side snapshots. Client-supplied amount, tran_id,
 * status or identity is never used: the order's tranId and totalAmount
 * are the only transaction/amount values.
 *
 * Step 6 adds `queryGatewayTransaction()` — the official Order Query
 * API (`merchantTransIDvalidationAPI.php`) through the installed
 * `sslcommerz-lts` SDK's `transactionQueryByTransactionId`. It is the
 * ONLY server-side verification source for fail/cancel callbacks.
 */

/** The order fields needed to build the SSLCommerz init request. */
export type GatewayOrderInput = {
  tranId: string;
  totalAmount: number;
  batchTitle: string;
  cropName: string;
  buyerName: string;
  buyerEmail: string;
  buyerPhone: string;
  deliveryAddress: string;
  deliveryDistrict: string;
  quantityKg: number;
};

/** Backend callback paths (must match the placeholder routes). */
const CALLBACK_PATHS = {
  success: "/api/payments/callback/success",
  fail: "/api/payments/callback/fail",
  cancel: "/api/payments/callback/cancel",
  ipn: "/api/payments/callback/ipn",
} as const;

/** Build the SSLCommerz init request data from the order. */
export function buildGatewayInitData(
  input: GatewayOrderInput,
  callbackBaseUrl: string,
): Record<string, unknown> {
  return {
    // Required by the SDK's init data processor.
    total_amount: input.totalAmount,
    currency: "BDT",
    tran_id: input.tranId,
    success_url: `${callbackBaseUrl}${CALLBACK_PATHS.success}`,
    fail_url: `${callbackBaseUrl}${CALLBACK_PATHS.fail}`,
    cancel_url: `${callbackBaseUrl}${CALLBACK_PATHS.cancel}`,
    product_name: input.batchTitle,
    product_category: input.cropName,
    product_profile: "general",
    productcategory: input.cropName,
    shipping_method: "Courier",
    num_of_item: input.quantityKg,
    emi_option: 0,
    emi_max_inst_option: 0,
    cus_name: input.buyerName,
    cus_email: input.buyerEmail,
    cus_add1: input.deliveryAddress,
    cus_add2: "",
    cus_city: input.deliveryDistrict,
    cus_state: "",
    cus_postcode: "",
    cus_phone: input.buyerPhone,
    cus_fax: input.buyerPhone,
    // Optional shipment info.
    ship_name: input.buyerName,
    shipcity: input.deliveryDistrict,
    ship_add1: input.deliveryAddress,
    ship_add2: "",
    ship_city: input.deliveryDistrict,
    ship_state: "",
    // The gateway requires a non-empty ship postcode for physical
    // shipments; the order snapshot has no postcode field, so a
    // neutral placeholder is used.
    ship_postcode: "1200",
    ship_country: "Bangladesh",
    // Optional IPN callback URL.
    ipn_url: `${callbackBaseUrl}${CALLBACK_PATHS.ipn}`,
  };
}

/**
 * Initialize SSLCommerz for a created order and return the gateway
 * redirect URL (GatewayPageURL from the SDK response).
 * Throws HttpError on configuration problems or gateway failure.
 */
export async function initializePaymentGateway(
  input: GatewayOrderInput,
): Promise<string> {
  const config = loadSslCommerzConfig();
  const data = buildGatewayInitData(input, config.callbackBaseUrl);

  const sslcz = new SSLCommerzPayment(
    config.storeId,
    config.storePassword,
    config.isLive,
  );

  // init() adds store_id / store_passwd to the data before sending.
  const apiResponse = await sslcz.init(data);

  if (
    !apiResponse ||
    typeof apiResponse !== "object" ||
    typeof (apiResponse as { GatewayPageURL?: unknown }).GatewayPageURL !== "string"
  ) {
    throw new HttpError(
      502,
      "PAYMENT_INITIALIZATION_FAILED",
      "Payment gateway initialization failed.",
    );
  }

  return (apiResponse as { GatewayPageURL: string }).GatewayPageURL;
}

// ---------------------------------------------------------------------------
// Order Query API (Task 14, Step 6) — authoritative fail/cancel verification.
// ---------------------------------------------------------------------------

/**
 * One `element[]` entry of the official Order Query API response
 * (`GET merchantTransIDvalidationAPI.php?tran_id=…&format=json`).
 *
 * Documented fields only — `status` is documented with exactly four
 * values (`VALID`, `VALIDATED`, `PENDING`, `FAILED`); the IPN status
 * vocabulary (`CANCELLED`/`EXPIRED`/`UNATTEMPTED`) is NOT part of this
 * API and is never assumed here.
 */
export type GatewayQueryElement = {
  status: string;
  tran_id?: string;
  amount?: string | number;
  currency?: string;
  card_type?: string;
  error?: string;
};

/**
 * Normalized outcome of one Order Query API call:
 * - `unavailable` (case C6): transport failure/timeout, or `APIConnect`
 *   is not `DONE` (`INVALID_REQUEST`/`FAILED`/`INACTIVE`) — the query
 *   proves nothing and callers must fail closed.
 * - `no-record` (case C4): `APIConnect=DONE` but no transaction exists
 *   against the tran_id — proves absence of a gateway record ONLY (it
 *   is NOT evidence of failure or cancellation).
 * - `elements` (cases C1/C2/C3/C5): at least one transaction was
 *   returned; classification happens against the documented statuses.
 */
export type GatewayQueryOutcome =
  | { kind: "unavailable"; reason: string }
  | { kind: "no-record" }
  | { kind: "elements"; elements: GatewayQueryElement[] };

/** Per-attempt timeout for the gateway query (the SDK has none). */
const QUERY_TIMEOUT_MS = 10_000;

/** Total attempts against the query API (one retry on transport errors). */
const QUERY_ATTEMPTS = 2;

/** Reject after `ms` so a hung socket can never stall a callback. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Gateway query timed out.")),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Query the gateway's authoritative transaction state by our tran_id.
 *
 * Uses ONLY the installed SDK's `transactionQueryByTransactionId`
 * (official Order Query API). Never throws: every failure mode is
 * normalized to `{ kind: "unavailable" }` so callers fail closed.
 * Store credentials stay on the server and are never logged.
 */
export async function queryGatewayTransaction(
  tranId: string,
): Promise<GatewayQueryOutcome> {
  let lastReason = "Gateway query failed.";

  for (let attempt = 0; attempt < QUERY_ATTEMPTS; attempt += 1) {
    try {
      const config = loadSslCommerzConfig();
      const sslcz = new SSLCommerzPayment(
        config.storeId,
        config.storePassword,
        config.isLive,
      );
      const raw: unknown = await withTimeout(
        sslcz.transactionQueryByTransactionId({ tran_id: tranId }),
        QUERY_TIMEOUT_MS,
      );

      // The SDK's fetch helper resolves with an Error object instead of
      // rejecting when the HTTP call or JSON parsing fails.
      if (raw instanceof Error) {
        lastReason = raw.message || "Gateway query transport error.";
        continue;
      }
      if (!raw || typeof raw !== "object") {
        lastReason = "Gateway query returned an unexpected payload.";
        continue;
      }

      const body = raw as {
        APIConnect?: unknown;
        no_of_trans_found?: unknown;
        element?: unknown;
      };
      const apiConnect =
        typeof body.APIConnect === "string" ? body.APIConnect : "";

      if (apiConnect !== "DONE") {
        // INVALID_REQUEST / FAILED / INACTIVE / unknown → case C6.
        return {
          kind: "unavailable",
          reason: `APIConnect=${apiConnect || "unknown"}`,
        };
      }

      const count = Number(body.no_of_trans_found);
      if (
        !Number.isFinite(count) ||
        count <= 0 ||
        !Array.isArray(body.element) ||
        body.element.length === 0
      ) {
        // Case C4 — the gateway holds no record for this tran_id.
        return { kind: "no-record" };
      }

      const elements: GatewayQueryElement[] = [];
      for (const entry of body.element) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as Record<string, unknown>;
        elements.push({
          status: typeof record.status === "string" ? record.status : "",
          tran_id: typeof record.tran_id === "string" ? record.tran_id : "",
          amount:
            typeof record.amount === "string" ||
            typeof record.amount === "number"
              ? record.amount
              : undefined,
          currency:
            typeof record.currency === "string" ? record.currency : undefined,
          card_type:
            typeof record.card_type === "string" ? record.card_type : undefined,
          error: typeof record.error === "string" ? record.error : undefined,
        });
      }
      if (elements.length === 0) {
        // Rows present but none interpretable → fail closed (C6), never
        // assume the transaction failed.
        return {
          kind: "unavailable",
          reason: "Gateway query returned no interpretable elements.",
        };
      }
      return { kind: "elements", elements };
    } catch (err) {
      lastReason = err instanceof Error ? err.message : "Gateway query failed.";
    }
  }

  return { kind: "unavailable", reason: lastReason };
}
