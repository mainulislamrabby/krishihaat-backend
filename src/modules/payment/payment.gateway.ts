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
