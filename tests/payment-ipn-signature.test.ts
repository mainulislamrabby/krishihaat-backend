import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  startHarness,
  stopHarness,
  cleanTestDb,
  seedBatch,
  seedOrder,
  observeState,
  postCallback,
  signIpn,
  ipnFields,
  setValidateResponder,
  validateSuccess,
  TEST_STORE_ID,
} from "./helpers/harness.js";
import { verifyIpnSignature } from "../src/modules/payment/payment.signature.js";

/**
 * IPN signature verification (Final Plan v5 §2/§6).
 * Every rejection must cause ZERO writes: no Payment, order untouched,
 * batch inventory unchanged — asserted via observeState in each test.
 */

before(startHarness);
after(stopHarness);
beforeEach(cleanTestDb);

async function setup() {
  const batch = await seedBatch({ availableKg: 100 });
  const order = await seedOrder(batch, { quantityKg: 2, pricePerKg: 100 });
  return { batch, order };
}

function assertUntouched(state: any, order: any, batchKg: number) {
  assert.equal(state.order.status, "pending");
  assert.equal(state.order.paymentStatus, "unpaid");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), batchKg);
}

test("valid signature: VALID IPN confirms + deducts via Step 5", async () => {
  const { batch, order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  const signed = signIpn(ipnFields(order));
  const res = await postCallback("/callback/ipn", signed);
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "confirmed");
  assert.equal(state.order.paymentStatus, "paid");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(Number(state.batch.availableKg), 98);
});

test("wrong verify_sign is rejected with zero writes", async () => {
  const { order } = await setup();
  const signed: any = signIpn(ipnFields(order));
  signed.verify_sign =
    signed.verify_sign.slice(0, 31) + (signed.verify_sign[31] === "0" ? "1" : "0");
  const res = await postCallback("/callback/ipn", signed);
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /signature/i);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("missing verify_sign is rejected with zero writes", async () => {
  const { order } = await setup();
  const signed: any = signIpn(ipnFields(order));
  delete signed.verify_sign;
  const res = await postCallback("/callback/ipn", signed);
  assert.equal(res.status, 200);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("missing verify_key is rejected with zero writes", async () => {
  const { order } = await setup();
  const signed: any = signIpn(ipnFields(order));
  delete signed.verify_key;
  const res = await postCallback("/callback/ipn", signed);
  assert.equal(res.status, 200);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("verify_key listing a missing field is rejected", async () => {
  const { order } = await setup();
  const signed: any = signIpn({ ...ipnFields(order), ghost_field: "x" });
  delete signed.ghost_field;
  const res = await postCallback("/callback/ipn", signed);
  assert.equal(res.status, 200);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("duplicate name inside verify_key is rejected", async () => {
  const { order } = await setup();
  const signed: any = signIpn(ipnFields(order));
  signed.verify_key = "status,status," + signed.verify_key;
  const res = await postCallback("/callback/ipn", signed);
  assert.equal(res.status, 200);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("duplicate body field (array value) is rejected", async () => {
  const { order } = await setup();
  const signed = signIpn(ipnFields(order));
  const raw =
    new URLSearchParams(signed).toString() +
    `&amount=${order.totalAmount}&amount=${order.totalAmount}`;
  const res = await postCallback("/callback/ipn", signed, { raw });
  assert.equal(res.status, 200);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("tampered amount after signing breaks the signature", async () => {
  const { order } = await setup();
  const signed: any = signIpn(ipnFields(order));
  signed.amount = String(Number(order.totalAmount) + 1);
  const res = await postCallback("/callback/ipn", signed);
  assert.equal(res.status, 200);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("correctly-signed wrong amount fails the transaction match", async () => {
  const { order } = await setup();
  const signed = signIpn(
    ipnFields(order, { amount: String(Number(order.totalAmount) + 5) }),
  );
  const res = await postCallback("/callback/ipn", signed);
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /did not match/);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("tampered tran_id after signing breaks the signature", async () => {
  const { order } = await setup();
  const signed: any = signIpn(ipnFields(order));
  signed.tran_id = String(order.tranId) + "X";
  const res = await postCallback("/callback/ipn", signed);
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assertUntouched(state, order, 100);
});

test("wrong store_id is rejected even with a self-consistent signature", async () => {
  const { order } = await setup();
  const signed = signIpn(ipnFields(order, { store_id: "someotherstore" }));
  const res = await postCallback("/callback/ipn", signed);
  assert.equal(res.status, 200);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("correctly-signed wrong currency fails the transaction match", async () => {
  const { order } = await setup();
  const signed = signIpn(ipnFields(order, { currency: "USD" }));
  const res = await postCallback("/callback/ipn", signed);
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /did not match/);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("critical field excluded from verify_key is rejected (uncovered)", async () => {
  const { order } = await setup();
  const fields = ipnFields(order);
  delete (fields as any).currency;
  const signed = signIpn(fields);
  // body carries currency unsigned — must still be rejected.
  signed.currency = "BDT";
  const res = await postCallback("/callback/ipn", signed);
  assert.equal(res.status, 200);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("unsigned FAILED IPN creates no record", async () => {
  const { order } = await setup();
  const res = await postCallback(
    "/callback/ipn",
    ipnFields(order, { status: "FAILED" }),
  );
  assert.equal(res.status, 200);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("empty/malformed body is rejected with zero writes", async () => {
  const { order } = await setup();
  const res = await postCallback("/callback/ipn", {}, { raw: "" });
  assert.equal(res.status, 200);
  assertUntouched(await observeState(order.tranId), order, 100);
});

test("documented field list + sandbox password: independent signer matches production verifier", async () => {
  // Uses the official v4 IPN doc sample field set and its documented
  // verify_key list (which excludes cus_fax). NOTE: the doc's printed
  // verify_sign (8070c0ce...) does not reproduce under ANY documented
  // variant (with/without cus_fax, raw/md5/absent store_passwd) — the
  // sample is internally inconsistent (plan risk E). Fallback per
  // plan: an independent transcription of SSLCOMMERZ_hash_verify
  // (harness signIpn) must agree with the production verifier.
  const { createHash: ch } = await import("node:crypto");
  const md5 = (s: string) => ch("md5").update(s, "utf8").digest("hex");
  const listed: Record<string, string> = {
    amount: "100",
    bank_tran_id: "1711231900331S0R8atkhAZksmM",
    base_fair: "0.00",
    card_brand: "VISA",
    card_issuer: "Standard Chartered Bank",
    card_issuer_country: "Bangladesh",
    card_issuer_country_code: "BD",
    card_no: "425272XXXXXX3456",
    card_type: "VISA-Dutch Bangla",
    currency: "BDT",
    currency_amount: "100.00",
    currency_rate: "1.0000",
    currency_type: "BDT",
    risk_level: "0",
    risk_title: "Safe",
    status: "VALID",
    store_amount: "97",
    store_id: "testbox",
    tran_date: "2017-11-23 18:59:55",
    tran_id: "5a16c68b23783",
    val_id: "1711231900331kHP17lnrr9T8Gt",
    value_a: "ref001_A",
    value_b: "ref002_B",
    value_c: "ref003_C",
    value_d: "ref004_D",
  };
  const data: Record<string, string> = {
    ...listed,
    store_passwd: md5("qwerty"),
  };
  const sign = md5(
    Object.keys(data)
      .sort()
      .map((k) => `${k}=${data[k]}`)
      .join("&"),
  );
  const body: Record<string, string> = {
    ...listed,
    cus_fax: "01711111111", // present in the doc payload, NOT in verify_key
    verify_key: Object.keys(listed).join(","),
    verify_sign: sign,
  };
  const ok = verifyIpnSignature(body, {
    storePassword: "qwerty",
    storeId: "testbox",
  });
  assert.equal(ok.ok, true);
  const tampered = { ...body, amount: "101" };
  const bad = verifyIpnSignature(tampered, {
    storePassword: "qwerty",
    storeId: "testbox",
  });
  assert.equal(bad.ok, false);
  assert.equal((body as any).store_id, TEST_STORE_ID);
});
