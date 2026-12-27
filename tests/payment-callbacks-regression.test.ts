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
  verifyProductionUnchanged,
  testDb,
  rawClient,
  getModels,
  TEST_DB_NAME,
} from "./helpers/harness.js";

/**
 * Browser callback matrix C1–C6 (v5: C3 fails the ORDER only, never
 * writes a Payment record; /cancel never fabricates CANCELLED) plus
 * Step 5 success-callback regression, atomicity helpers, the R1e
 * refund-pending idempotency case, and production-isolation proofs.
 */

before(startHarness);
after(stopHarness);
beforeEach(cleanTestDb);

async function setup(batchOverrides: any = {}) {
  const batch = await seedBatch({ availableKg: 100, ...batchOverrides });
  const order = await seedOrder(batch, { quantityKg: 2, pricePerKg: 100 });
  return { batch, order };
}

function queryElement(order: any, status: string, overrides: any = {}) {
  return {
    APIConnect: "DONE",
    no_of_trans_found: 1,
    element: [
      {
        status,
        tran_id: order.tranId,
        amount: String(order.totalAmount),
        currency: "BDT",
        card_type: "VISA-Test",
        ...overrides,
      },
    ],
  };
}

test("C3: authenticated FAILED query creates exactly one FAILED record + failed order", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryFailed(order));
  const res = await postCallback("/callback/fail", { tran_id: order.tranId });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /FAILED Payment recorded/);
  assert.match(String(res.body.message), /subtype unconfirmed/);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.order.paymentStatus, "unpaid");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("/cancel with C3 query and UNSIGNED body: FAILED record, NEVER fabricated CANCELLED", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryFailed(order));
  const res = await postCallback("/callback/cancel", { tran_id: order.tranId });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /FAILED Payment recorded/);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("/cancel with SIGNED CANCELLED body + C3: exactly one CANCELLED record", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryFailed(order));
  const signedBody = signIpn(ipnFields(order, { status: "CANCELLED" }));
  const res = await postCallback("/callback/cancel", signedBody);
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /CANCELLED Payment recorded/);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "CANCELLED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("/cancel with FORGED CANCELLED body (tampered) + C3: FAILED, never CANCELLED", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryFailed(order));
  const forged: any = signIpn(ipnFields(order, { status: "CANCELLED" }));
  forged.amount = String(Number(order.totalAmount) + 1); // breaks signature
  const res = await postCallback("/callback/cancel", forged);
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /FAILED Payment recorded/);
  const state = await observeState(order.tranId);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("/cancel with signed body for ANOTHER order + C3: FAILED, never CANCELLED", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryFailed(order));
  const other = { tranId: "OTHERORDER", totalAmount: order.totalAmount };
  const signedBody: any = signIpn(ipnFields(other as any, { status: "CANCELLED" }));
  signedBody.tran_id = order.tranId; // retargeted after signing -> signature invalid
  const res = await postCallback("/callback/cancel", signedBody);
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("duplicate browser C3 callbacks (sequential): exactly one FAILED record", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryFailed(order));
  for (let i = 0; i < 3; i++) {
    const res = await postCallback("/callback/fail", { tran_id: order.tranId });
    assert.equal(res.status, 200);
  }
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("browser-written FAILED record appears in buyer payment history query", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryFailed(order));
  await postCallback("/callback/fail", { tran_id: order.tranId });
  // Same filter the history controller uses (payment.controller.ts: buyerEmail).
  const { Payment } = getModels();
  const history = await Payment.find({ buyerEmail: order.buyerEmail }).lean();
  assert.equal(history.length, 1);
  assert.equal(history[0].tranId, order.tranId);
  assert.equal(history[0].status, "FAILED");
});

test("heal: legacy failed order WITHOUT record gets its FAILED record via browser C3", async () => {
  const batch = await seedBatch({ availableKg: 100 });
  const order = await seedOrder(batch, {
    quantityKg: 2,
    pricePerKg: 100,
    status: "failed",
    paymentStatus: "unpaid",
  });
  setQueryResponder(() => queryFailed(order));
  const res = await postCallback("/callback/fail", { tran_id: order.tranId });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /FAILED Payment recorded/);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("C1: VALID query result writes nothing (success flow owns the order)", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryElement(order, "VALID"));
  const res = await postCallback("/callback/fail", { tran_id: order.tranId });
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("C2: PENDING query result keeps order pending, zero writes", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryElement(order, "PENDING"));
  const res = await postCallback("/callback/cancel", { tran_id: order.tranId });
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("C4: no gateway record keeps order pending (absence is not failure)", async () => {
  const { order } = await setup();
  setQueryResponder(() => ({ APIConnect: "DONE", no_of_trans_found: 0, element: [] }));
  const res = await postCallback("/callback/fail", { tran_id: order.tranId });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /left pending/);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("C5: FAILED element with wrong amount is a mismatch — zero writes, 502", async () => {
  const { order } = await setup();
  setQueryResponder(() =>
    queryElement(order, "FAILED", { amount: String(Number(order.totalAmount) + 1) }),
  );
  const res = await postCallback("/callback/fail", { tran_id: order.tranId });
  assert.equal(res.status, 502);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("C6: unavailable query (APIConnect != DONE) fails closed — zero writes, 502", async () => {
  const { order } = await setup();
  setQueryResponder(() => ({ APIConnect: "FAILED", no_of_trans_found: 0, element: [] }));
  const res = await postCallback("/callback/cancel", { tran_id: order.tranId });
  assert.equal(res.status, 502);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("spoofed browser fields are ignored: endpoint status cannot classify", async () => {
  const { order } = await setup();
  // Query says PENDING, but the (unsigned) browser body claims FAILED.
  setQueryResponder(() => queryElement(order, "PENDING"));
  const res = await postCallback("/callback/cancel", {
    tran_id: order.tranId,
    status: "FAILED",
    amount: String(order.totalAmount),
    currency: "BDT",
    val_id: "SPOOFED",
    card_type: "VISA-Test",
  });
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("Step 5 success callback: VALID record + confirmed/paid + one deduction", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  const res = await postCallback("/callback/success", {
    tran_id: order.tranId,
    val_id: "VAL1",
    status: "VALID",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "confirmed");
  assert.equal(state.order.paymentStatus, "paid");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(Number(state.batch.availableKg), 98);
});

test("Step 5 repeat success callbacks: idempotent, deducted exactly once", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  const body = {
    tran_id: order.tranId,
    val_id: "VAL1",
    status: "VALID",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  };
  await postCallback("/callback/success", body);
  await postCallback("/callback/success", body);
  await postCallback("/callback/success", body);
  const state = await observeState(order.tranId);
  assert.equal(state.payments.length, 1);
  assert.equal(state.order.status, "confirmed");
  assert.equal(Number(state.batch.availableKg), 98);
});

test("Step 5 validation failure: 400, no record, no deduction", async () => {
  const { order } = await setup();
  setValidateResponder(() => ({ status: "INVALID_TRANSACTION" }));
  const res = await postCallback("/callback/success", {
    tran_id: order.tranId,
    val_id: "BADVAL",
    status: "VALID",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  });
  assert.equal(res.status, 400);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("Step 5 val_id belonging to another order never validates here", async () => {
  const { order } = await setup();
  const other = { tranId: "OTHERORDER", totalAmount: order.totalAmount };
  setValidateResponder((valId) => validateSuccess(other as any, valId));
  const res = await postCallback("/callback/success", {
    tran_id: order.tranId,
    val_id: "VALOTHER",
    status: "VALID",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  });
  assert.equal(res.status, 400);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

// --- Validation API response contract (documented shape) ---

async function expectValidationRejection(responder: (valId: string) => any) {
  const { order } = await setup();
  setValidateResponder(responder);
  const res = await postCallback("/callback/success", {
    tran_id: order.tranId,
    val_id: "VALCASE",
    status: "VALID",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  });
  assert.equal(res.status, 400);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "pending");
  assert.equal(state.order.paymentStatus, "unpaid");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
  return { order, res };
}

test("Validation contract: VALIDATED status is accepted (success callback)", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId, "VALIDATED"));
  const res = await postCallback("/callback/success", {
    tran_id: order.tranId,
    val_id: "VALCASE",
    status: "VALID",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  });
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "confirmed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(Number(state.batch.availableKg), 98);
});

test("Validation contract: mismatched amount is rejected, zero writes", async () => {
  const { order } = await setup();
  await expectValidationRejection((valId) => ({
    ...validateSuccess(order, valId),
    amount: String(Number(order.totalAmount) + 1),
  }));
});

test("Validation contract: wrong currency is rejected, zero writes", async () => {
  const { order } = await setup();
  await expectValidationRejection((valId) => ({
    ...validateSuccess(order, valId),
    currency: "USD",
  }));
});

test("Validation contract: missing tran_id is rejected, zero writes", async () => {
  const { order } = await setup();
  await expectValidationRejection((valId) => {
    const r: any = validateSuccess(order, valId);
    delete r.tran_id;
    return r;
  });
});

test("Validation contract: missing status is rejected, zero writes", async () => {
  const { order } = await setup();
  await expectValidationRejection((valId) => {
    const r: any = validateSuccess(order, valId);
    delete r.status;
    return r;
  });
});

test("Validation contract: empty response is rejected, zero writes", async () => {
  await expectValidationRejection(() => ({}));
});

test("Validation contract: missing returned val_id is rejected, zero writes", async () => {
  const { order } = await setup();
  await expectValidationRejection((valId) => {
    const r: any = validateSuccess(order, valId);
    delete r.val_id;
    return r;
  });
});

test("Validation contract: mismatched returned val_id is rejected, zero writes", async () => {
  const { order } = await setup();
  await expectValidationRejection((valId) => ({
    ...validateSuccess(order, valId),
    val_id: "SOMEONE-ELSES-VAL",
  }));
});

test("Validation contract: malformed amount is rejected, zero writes", async () => {
  const { order } = await setup();
  await expectValidationRejection((valId) => ({
    ...validateSuccess(order, valId),
    amount: "not-a-number",
  }));
});

test("Validation contract: duplicate VALID then VALIDATED deducts inventory only once", async () => {
  const { order } = await setup();
  let calls = 0;
  setValidateResponder((valId) => {
    calls += 1;
    return validateSuccess(order, valId, calls === 1 ? "VALID" : "VALIDATED");
  });
  const body = {
    tran_id: order.tranId,
    val_id: "VALDUP2",
    status: "VALID",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  };
  const first = await postCallback("/callback/success", body);
  assert.equal(first.status, 200);
  const second = await postCallback("/callback/success", body);
  assert.equal(second.status, 200);
  // Signed VALID IPN afterwards: validation now returns VALIDATED too.
  const ipn = await postCallback(
    "/callback/ipn",
    signIpn(ipnFields(order, { val_id: "VALDUP2" })),
  );
  assert.equal(ipn.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(state.order.status, "confirmed");
  assert.equal(Number(state.batch.availableKg), 98);
});

test("stock exhaustion: VALID kept, order cancelled/refund_pending, batch untouched", async () => {
  const { order, batch } = await setup({ availableKg: 1 });
  setValidateResponder((valId) => validateSuccess(order, valId));
  const res = await postCallback("/callback/success", {
    tran_id: order.tranId,
    val_id: "VALX",
    status: "VALID",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /refund is pending/);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "cancelled");
  assert.equal(state.order.paymentStatus, "refund_pending");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(Number(state.batch.availableKg), 1);
});

test("R1e: duplicate success + duplicate signed VALID IPN after exhaustion are idempotent", async () => {
  const { order } = await setup({ availableKg: 1 });
  setValidateResponder((valId) => validateSuccess(order, valId));
  const successBody = {
    tran_id: order.tranId,
    val_id: "VALX",
    status: "VALID",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  };
  await postCallback("/callback/success", successBody);
  let state = await observeState(order.tranId);
  assert.equal(state.order.status, "cancelled");
  assert.equal(state.order.paymentStatus, "refund_pending");
  const originalId = String(state.payments[0]._id);
  const originalValId = state.payments[0].valId;

  // Duplicate success callbacks.
  const dup1 = await postCallback("/callback/success", successBody);
  assert.equal(dup1.status, 200);
  assert.match(String(dup1.body.message), /refund is pending/);

  // Duplicate signed VALID IPNs.
  const dup2 = await postCallback(
    "/callback/ipn",
    signIpn(ipnFields(order, { val_id: "VALX" })),
  );
  assert.equal(dup2.status, 200);
  assert.match(String(dup2.body.message), /Already processed/);

  state = await observeState(order.tranId);
  assert.equal(state.payments.length, 1);
  assert.equal(String(state.payments[0]._id), originalId);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(state.payments[0].valId, originalValId);
  assert.equal(state.order.status, "cancelled");
  assert.equal(state.order.paymentStatus, "refund_pending");
  assert.equal(Number(state.batch.availableKg), 1);
});

test("R1e: failure signals against the refund-pending state write nothing", async () => {
  const { order } = await setup({ availableKg: 1 });
  setValidateResponder((valId) => validateSuccess(order, valId));
  await postCallback("/callback/success", {
    tran_id: order.tranId,
    val_id: "VALX",
    status: "VALID",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  });
  // Signed FAILED IPN afterwards: existing VALID wins, zero writes.
  const failed = await postCallback(
    "/callback/ipn",
    signIpn(ipnFields(order, { status: "FAILED", val_id: "VALX" })),
  );
  assert.equal(failed.status, 200);
  // Browser C3 afterwards: also zero writes.
  setQueryResponder(() => queryFailed(order));
  const browser = await postCallback("/callback/fail", { tran_id: order.tranId });
  assert.equal(browser.status, 200);

  const state = await observeState(order.tranId);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(state.order.status, "cancelled");
  assert.equal(state.order.paymentStatus, "refund_pending");
  assert.equal(Number(state.batch.availableKg), 1);
});

test("no overselling: second order cannot drive availableKg negative", async () => {
  const batch = await seedBatch({ availableKg: 3 });
  const order1 = await seedOrder(batch, { quantityKg: 2, pricePerKg: 100 });
  const order2 = await seedOrder(batch, { quantityKg: 2, pricePerKg: 100 });
  setValidateResponder((valId: string) =>
    valId === "V1" ? validateSuccess(order1, valId) : validateSuccess(order2, valId),
  );
  const cb = (o: any, v: string) =>
    postCallback("/callback/success", {
      tran_id: o.tranId,
      val_id: v,
      status: "VALID",
      amount: String(o.totalAmount),
      currency: "BDT",
      card_type: "VISA-Test",
    });
  await cb(order1, "V1");
  await cb(order2, "V2");
  const s1 = await observeState(order1.tranId);
  const s2 = await observeState(order2.tranId);
  assert.equal(s1.order.status, "confirmed");
  assert.equal(s2.order.status, "cancelled");
  assert.equal(s2.order.paymentStatus, "refund_pending");
  assert.equal(s2.payments.length, 1);
  assert.equal(s2.payments[0].status, "VALID");
  assert.equal(Number(s1.batch.availableKg), 1);
  assert.ok(Number(s1.batch.availableKg) >= 0);
});

test("production isolation: canary exists only in krishihaat_test", async () => {
  const { Payment } = getModels();
  const batch = await seedBatch();
  const order = await seedOrder(batch);
  const canary = await Payment.create({
    orderId: order._id,
    batchId: batch._id,
    tranId: "CANARYTRAN",
    amount: 1,
    currency: "BDT",
    status: "FAILED",
    cardType: "",
    buyerEmail: "canary@example.test",
    operatorEmail: "canary@example.test",
    cropName: "Canary",
  });
  const prod = rawClient().db("krishihaat");
  const found = await prod.collection("payments").findOne({ _id: canary._id });
  assert.equal(found, null);
  const inTest = await testDb().collection("payments").findOne({ _id: canary._id });
  assert.ok(inTest);
  assert.equal(testDb().databaseName, TEST_DB_NAME);
});

test("production five-collection digest is unchanged mid-suite", async () => {
  await verifyProductionUnchanged();
});

// ---------------------------------------------------------------------------
// Challenge 4, Step 2 — permanent atomicity regression cases (A1, A2, B, C, D)
// ---------------------------------------------------------------------------

function callbackFields(order: any, valId = "VALX") {
  return {
    tran_id: order.tranId,
    val_id: valId,
    status: "VALID",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  };
}

test("non-open batch (dispatched) at finalization: VALID payment kept, order cancelled/refund_pending, no deduction", async () => {
  const batch = await seedBatch({ availableKg: 100, status: "dispatched" });
  const order = await seedOrder(batch, { quantityKg: 2, pricePerKg: 100 });
  setValidateResponder((valId) => validateSuccess(order, valId));

  const res = await postCallback("/callback/success", callbackFields(order));
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /refund is pending/);

  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "cancelled");
  assert.equal(state.order.paymentStatus, "refund_pending");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(Number(state.batch.availableKg), 100);
  assert.ok(Number(state.batch.availableKg) >= 0);
  assert.equal(state.batch.status, "dispatched");
});

test("non-open batch (cancelled) at finalization: VALID payment kept, order cancelled/refund_pending, no deduction", async () => {
  const batch = await seedBatch({ availableKg: 100, status: "cancelled" });
  const order = await seedOrder(batch, { quantityKg: 2, pricePerKg: 100 });
  setValidateResponder((valId) => validateSuccess(order, valId));

  const res = await postCallback("/callback/success", callbackFields(order));
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /refund is pending/);

  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "cancelled");
  assert.equal(state.order.paymentStatus, "refund_pending");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(Number(state.batch.availableKg), 100);
  assert.ok(Number(state.batch.availableKg) >= 0);
  assert.equal(state.batch.status, "cancelled");
});

test("concurrent valid payments for two distinct orders competing for last stock: exactly one confirmed and one refund_pending, no overselling", async () => {
  const batch = await seedBatch({ availableKg: 3 });
  const order1 = await seedOrder(batch, { quantityKg: 2, pricePerKg: 100 });
  const order2 = await seedOrder(batch, { quantityKg: 2, pricePerKg: 100 });
  assert.notEqual(order1.tranId, order2.tranId);

  // Deterministic barrier: both HTTP requests must enter the shared validation
  // step before either proceeds into commitValidatedPayment. No sleeps/polling.
  let arrived = 0;
  let release!: () => void;
  const bothArrived = new Promise<void>((resolve) => {
    release = resolve;
  });
  setValidateResponder(async (valId) => {
    arrived += 1;
    if (arrived === 2) release();
    await bothArrived;
    return validateSuccess(valId === "V1" ? order1 : order2, valId);
  });

  const [r1, r2] = await Promise.all([
    postCallback("/callback/success", callbackFields(order1, "V1")),
    postCallback("/callback/success", callbackFields(order2, "V2")),
  ]);
  assert.equal(arrived, 2, "both validations reached the barrier");
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);

  const s1 = await observeState(order1.tranId);
  const s2 = await observeState(order2.tranId);
  const states = [s1, s2];

  const confirmed = states.filter(
    (s) => s.order.status === "confirmed" && s.order.paymentStatus === "paid",
  );
  const refundPending = states.filter(
    (s) =>
      s.order.status === "cancelled" &&
      s.order.paymentStatus === "refund_pending",
  );
  assert.equal(confirmed.length, 1, "exactly one order confirmed/paid");
  assert.equal(refundPending.length, 1, "exactly one order cancelled/refund_pending");

  for (const state of states) {
    assert.equal(String(state.order.batchId), String(batch._id));
    assert.equal(state.payments.length, 1);
    assert.equal(state.payments[0].status, "VALID");
    assert.equal(String(state.batch._id), String(batch._id));
    assert.equal(state.batch.status, "open");
    assert.equal(Number(state.batch.availableKg), 1);
    assert.ok(Number(state.batch.availableKg) >= 0);
  }
});

test("sequential duplicate signed VALID IPN after confirmation is idempotent", async () => {
  const batch = await seedBatch({ availableKg: 100 });
  const order = await seedOrder(batch, { quantityKg: 2, pricePerKg: 100 });
  setValidateResponder((valId) => validateSuccess(order, valId));

  const ipn = signIpn(ipnFields(order, { status: "VALID" }));
  const first = await postCallback("/callback/ipn", ipn);
  assert.equal(first.status, 200);
  assert.equal(first.body.success, true);

  const afterFirst = await observeState(order.tranId);
  assert.equal(afterFirst.order.status, "confirmed");
  assert.equal(afterFirst.order.paymentStatus, "paid");
  assert.equal(afterFirst.payments.length, 1);
  assert.equal(afterFirst.payments[0].status, "VALID");
  assert.equal(Number(afterFirst.batch.availableKg), 98);
  const paymentId = String(afterFirst.payments[0]._id);

  const dup = await postCallback("/callback/ipn", ipn);
  assert.equal(dup.status, 200);
  assert.match(String(dup.body.message), /Already processed/);

  const afterDup = await observeState(order.tranId);
  assert.equal(afterDup.order.status, "confirmed");
  assert.equal(afterDup.order.paymentStatus, "paid");
  assert.equal(afterDup.payments.length, 1);
  assert.equal(afterDup.payments[0].status, "VALID");
  assert.equal(String(afterDup.payments[0]._id), paymentId);
  assert.equal(Number(afterDup.batch.availableKg), 98);
});

test("sequential signed VALID IPN followed by browser success callback is idempotent", async () => {
  const batch = await seedBatch({ availableKg: 100 });
  const order = await seedOrder(batch, { quantityKg: 2, pricePerKg: 100 });
  setValidateResponder((valId) => validateSuccess(order, valId));

  const ipn = signIpn(ipnFields(order, { status: "VALID" }));
  const first = await postCallback("/callback/ipn", ipn);
  assert.equal(first.status, 200);
  assert.equal(first.body.success, true);

  const afterIpn = await observeState(order.tranId);
  assert.equal(afterIpn.order.status, "confirmed");
  assert.equal(afterIpn.order.paymentStatus, "paid");
  assert.equal(afterIpn.payments.length, 1);
  assert.equal(afterIpn.payments[0].status, "VALID");
  assert.equal(Number(afterIpn.batch.availableKg), 98);
  const paymentId = String(afterIpn.payments[0]._id);

  // Use the same val_id emitted by ipnFields so Validation API details match.
  const second = await postCallback(
    "/callback/success",
    callbackFields(order, ipn.val_id),
  );
  assert.equal(second.status, 200);

  const afterSuccess = await observeState(order.tranId);
  assert.equal(afterSuccess.order.status, "confirmed");
  assert.equal(afterSuccess.order.paymentStatus, "paid");
  assert.equal(afterSuccess.payments.length, 1);
  assert.equal(afterSuccess.payments[0].status, "VALID");
  assert.equal(String(afterSuccess.payments[0]._id), paymentId);
  assert.equal(Number(afterSuccess.batch.availableKg), 98);
});
