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
  setQueryResponder,
  validateSuccess,
  queryFailed,
} from "./helpers/harness.js";

/**
 * Signed IPN status processing (Final Plan v5 §3/§6): FAILED/CANCELLED
 * records are authored exclusively by authenticated IPNs; VALID still
 * requires the Step 5 Validation API; EXPIRED/UNATTEMPTED/unsupported
 * cause zero writes. Every test asserts Order + Payments + Batch kg.
 */

before(startHarness);
after(stopHarness);
beforeEach(cleanTestDb);

async function setup() {
  const batch = await seedBatch({ availableKg: 100 });
  const order = await seedOrder(batch, { quantityKg: 2, pricePerKg: 100 });
  return { batch, order };
}

async function postSignedIpn(order: any, overrides: Record<string, string> = {}) {
  return postCallback("/callback/ipn", signIpn(ipnFields(order, overrides)));
}

test("authenticated FAILED IPN: failed order + one FAILED record, no deduction", async () => {
  const { order } = await setup();
  const res = await postSignedIpn(order, { status: "FAILED" });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.order.paymentStatus, "unpaid");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("authenticated CANCELLED IPN: failed order + one CANCELLED record, no deduction", async () => {
  const { order } = await setup();
  const res = await postSignedIpn(order, { status: "CANCELLED" });
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.order.paymentStatus, "unpaid");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "CANCELLED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("duplicate signed FAILED IPNs x3: exactly one record", async () => {
  const { order } = await setup();
  for (let i = 0; i < 3; i++) {
    const res = await postSignedIpn(order, { status: "FAILED" });
    assert.equal(res.status, 200);
  }
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("duplicate signed CANCELLED IPNs x3: exactly one record", async () => {
  const { order } = await setup();
  for (let i = 0; i < 3; i++) {
    const res = await postSignedIpn(order, { status: "CANCELLED" });
    assert.equal(res.status, 200);
  }
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "CANCELLED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("FAILED record is immutable against a later CANCELLED IPN", async () => {
  const { order } = await setup();
  await postSignedIpn(order, { status: "FAILED" });
  const res = await postSignedIpn(order, { status: "CANCELLED" });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /conflicting/);
  const state = await observeState(order.tranId);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(state.order.status, "failed");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("CANCELLED record is immutable against a later FAILED IPN", async () => {
  const { order } = await setup();
  await postSignedIpn(order, { status: "CANCELLED" });
  const res = await postSignedIpn(order, { status: "FAILED" });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /conflicting/);
  const state = await observeState(order.tranId);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "CANCELLED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("signed EXPIRED IPN: zero writes, order stays pending", async () => {
  const { order } = await setup();
  const res = await postSignedIpn(order, { status: "EXPIRED" });
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.order.paymentStatus, "unpaid");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("signed UNATTEMPTED IPN: zero writes, order stays pending", async () => {
  const { order } = await setup();
  const res = await postSignedIpn(order, { status: "UNATTEMPTED" });
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("signed unsupported status: zero writes", async () => {
  const { order } = await setup();
  const res = await postSignedIpn(order, { status: "SOMETHING_ELSE" });
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("signed IPN for unknown tran_id: acknowledged, zero writes", async () => {
  const { order } = await setup();
  const ghost = { tranId: "UNKNOWNTRAN999", totalAmount: order.totalAmount };
  const res = await postCallback(
    "/callback/ipn",
    signIpn(ipnFields(ghost as any)),
  );
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /Unknown transaction/);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("signed VALID with failing Validation API: no record, no deduction (signature alone insufficient)", async () => {
  const { order } = await setup();
  setValidateResponder(() => ({ status: "INVALID_TRANSACTION" }));
  const res = await postSignedIpn(order, { status: "VALID" });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /Unverified/);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("signed VALID passes Validation API: confirmed + deducted exactly once", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  const res = await postSignedIpn(order, { status: "VALID" });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "confirmed");
  assert.equal(state.order.paymentStatus, "paid");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(Number(state.batch.availableKg), 98);
});

test("signed VALID with VALIDATED validation response is accepted (repeat-validation shape)", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId, "VALIDATED"));
  const res = await postSignedIpn(order, { status: "VALID" });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "confirmed");
  assert.equal(state.order.paymentStatus, "paid");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(Number(state.batch.availableKg), 98);
});

test("browser C3 first writes FAILED; signed FAILED IPN after is an idempotent duplicate", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryFailed(order));
  const browser = await postCallback("/callback/fail", {
    tran_id: order.tranId,
    status: "FAILED",
    val_id: "BROWSERVAL",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  });
  assert.equal(browser.status, 200);
  let state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  const browserRecordId = String(state.payments[0]._id);

  const res = await postSignedIpn(order, { status: "FAILED" });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /Already processed/);
  state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(String(state.payments[0]._id), browserRecordId);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("browser C3 FAILED first; signed CANCELLED IPN after conflicts and cannot relabel", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryFailed(order));
  await postCallback("/callback/fail", { tran_id: order.tranId });
  let state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");

  const res = await postSignedIpn(order, { status: "CANCELLED" });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /conflicting/);
  state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("VALID IPN then browser C3: paid order never downgraded", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  await postSignedIpn(order, { status: "VALID" });
  setQueryResponder(() => queryFailed(order));
  const res = await postCallback("/callback/fail", { tran_id: order.tranId });
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "confirmed");
  assert.equal(state.order.paymentStatus, "paid");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(Number(state.batch.availableKg), 98);
});
