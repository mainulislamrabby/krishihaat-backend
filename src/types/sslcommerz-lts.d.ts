/**
 * Type declarations for the CommonJS `sslcommerz-lts` package
 * (officially supported by SSLCommerz; ships no bundled types).
 * Mirrors the runtime exports: `module.exports = SSLCommerzPayment`.
 */
declare module "sslcommerz-lts" {
  interface GatewayResponse {
    GatewayPageURL?: unknown;
    [key: string]: unknown;
  }

  interface SslCommerzPayment {
    init(data: Record<string, unknown>): Promise<GatewayResponse>;
    validate(data: { val_id: string }): Promise<GatewayResponse>;
    initiateRefund(data: Record<string, unknown>): Promise<GatewayResponse>;
    refundQuery(data: Record<string, unknown>): Promise<GatewayResponse>;
    transactionQueryBySessionId(data: Record<string, unknown>): Promise<GatewayResponse>;
    transactionQueryByTransactionId(data: Record<string, unknown>): Promise<GatewayResponse>;
  }

  interface SslCommerzPaymentConstructor {
    new (
      store_id: string,
      store_passwd: string,
      live?: boolean,
    ): SslCommerzPayment;
  }

  const SSLCommerzPayment: SslCommerzPaymentConstructor;
  export = SSLCommerzPayment;
}
