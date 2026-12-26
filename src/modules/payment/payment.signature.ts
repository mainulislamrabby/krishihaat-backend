import { createHash, timingSafeEqual } from "node:crypto";

/**
 * SSLCommerz IPN signature verification (Task 14, authenticated IPN).
 *
 * Implements SSLCommerz's official `SSLCOMMERZ_hash_verify` algorithm
 * (SSLCommerz-PHP `lib/SslCommerzNotification.php`):
 *   1. take the comma-separated field names in `verify_key`;
 *   2. collect `field=value` for exactly those fields, using the exact
 *      received string values;
 *   3. add `store_passwd = md5(storePassword)`;
 *   4. sort keys alphabetically;
 *   5. join as `key=value&key=value` and take md5 hex;
 *   6. compare with `verify_sign` in constant time.
 *
 * Hardened beyond the reference implementation (fail closed):
 *  - both `verify_key` and `verify_sign` are mandatory strings;
 *  - duplicate field names inside `verify_key` are rejected;
 *  - every listed field must exist and be a single string (arrays from
 *    duplicated form keys, or nested objects from `a[b]=c` form keys,
 *    are rejected);
 *  - the critical fields (`status`, `tran_id`, `amount`, `currency`,
 *    `store_id`) must be covered by `verify_key` — and `val_id` too
 *    when `status === "VALID"` — so a protected field can never be
 *    altered without breaking the signature;
 *  - `store_id` must equal the configured merchant store id.
 *
 * Returns only a reason enum on failure. The store password, the
 * computed/received signatures, and field values are never returned
 * or logged by this module.
 */

export type IpnSignatureFailureReason =
  | "not-object"
  | "missing-verify-key"
  | "missing-verify-sign"
  | "malformed-key-list"
  | "duplicate-key-name"
  | "missing-field"
  | "non-string-field"
  | "uncovered-critical-field"
  | "store-id-mismatch"
  | "bad-signature-format"
  | "signature-mismatch";

export type IpnSignatureResult =
  | { ok: true }
  | { ok: false; reason: IpnSignatureFailureReason };

export type IpnSignatureOptions = {
  storePassword: string;
  storeId: string;
};

/** Field names that must be covered by `verify_key` for any IPN. */
const CRITICAL_FIELDS = ["status", "tran_id", "amount", "currency", "store_id"] as const;

/** Names that may never appear inside `verify_key` itself. */
const RESERVED_NAMES = new Set(["verify_sign", "verify_key", "store_passwd"]);

const FIELD_NAME_PATTERN = /^[A-Za-z0-9_]+$/;
const SIGNATURE_PATTERN = /^[0-9a-f]{32}$/;

function md5Hex(value: string): string {
  return createHash("md5").update(value, "utf8").digest("hex");
}

/**
 * Verify an SSLCommerz IPN body against the configured merchant
 * credentials. Pure and synchronous; performs no I/O.
 */
export function verifyIpnSignature(
  body: unknown,
  options: IpnSignatureOptions,
): IpnSignatureResult {
  // 1. The body must be a plain form object (an unparsed or malformed
  //    body arrives as undefined/string/array and is rejected here).
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, reason: "not-object" };
  }
  const record = body as Record<string, unknown>;

  // 2. Both signature ingredients are mandatory strings.
  const verifyKey = record.verify_key;
  if (typeof verifyKey !== "string" || verifyKey.trim() === "") {
    return { ok: false, reason: "missing-verify-key" };
  }
  const verifySign = record.verify_sign;
  if (typeof verifySign !== "string" || verifySign === "") {
    return { ok: false, reason: "missing-verify-sign" };
  }

  // 3. Parse and validate the key list: no empty segments, no
  //    whitespace, only plain field names, no duplicates, no
  //    reserved names.
  const keyList = verifyKey.split(",");
  const seen = new Set<string>();
  for (const name of keyList) {
    if (!FIELD_NAME_PATTERN.test(name)) {
      return { ok: false, reason: "malformed-key-list" };
    }
    if (RESERVED_NAMES.has(name)) {
      return { ok: false, reason: "malformed-key-list" };
    }
    if (seen.has(name)) {
      return { ok: false, reason: "duplicate-key-name" };
    }
    seen.add(name);
  }

  // 4. Every listed field must be present as a single string, used
  //    verbatim (arrays/objects from duplicated or nested form keys
  //    are rejected).
  const signed: Record<string, string> = {};
  for (const name of keyList) {
    if (!Object.prototype.hasOwnProperty.call(record, name)) {
      return { ok: false, reason: "missing-field" };
    }
    const value = record[name];
    if (typeof value !== "string") {
      return { ok: false, reason: "non-string-field" };
    }
    signed[name] = value;
  }

  // 5. Critical-field coverage: the fields the caller will act on
  //    must be among the signed ones.
  for (const critical of CRITICAL_FIELDS) {
    if (!seen.has(critical)) {
      return { ok: false, reason: "uncovered-critical-field" };
    }
  }
  if (signed.status === "VALID" && !seen.has("val_id")) {
    return { ok: false, reason: "uncovered-critical-field" };
  }

  // 6. Merchant identity: the signed store_id must be ours.
  if (signed.store_id !== options.storeId) {
    return { ok: false, reason: "store-id-mismatch" };
  }

  // 7. Official algorithm: add md5(store password), sort keys,
  //    join key=value with &, md5 the result.
  signed.store_passwd = md5Hex(options.storePassword);
  const sortedKeys = Object.keys(signed).sort();
  const hashString = sortedKeys
    .map((key) => `${key}=${signed[key]}`)
    .join("&");
  const computed = md5Hex(hashString);

  // 8. Constant-time comparison (format checked first so the buffers
  //    always have equal length).
  if (!SIGNATURE_PATTERN.test(verifySign)) {
    return { ok: false, reason: "bad-signature-format" };
  }
  const expected = Buffer.from(computed, "utf8");
  const received = Buffer.from(verifySign, "utf8");
  if (
    expected.length !== received.length ||
    !timingSafeEqual(expected, received)
  ) {
    return { ok: false, reason: "signature-mismatch" };
  }

  return { ok: true };
}
