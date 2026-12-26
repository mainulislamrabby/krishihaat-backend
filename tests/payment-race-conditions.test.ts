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
  getModels,
} from "./helpers/harness.js";

/**
 * Mandatory race-condition matrix (Final Plan v5 §6/§4):
 *  1 browser C3 -> signed FAILED        6 duplicate CANCELLED (seq+conc)
 *  2 browser C3 -> signed CANCELLED     7 VALID races FAILED
 *  3 signed CANCELLED -> browser C3     8 VALID races CANCELLED
 *  4 signed FAILED -> browser C3        9 delayed VALID (9a record / 9b C3)
 *  5 duplicate FAILED (seq+conc)       10 Step 5 regression + atomicity
 * Every test asserts Order state, Payment count+status, Batch kg.
 */

before(startHarness);
after(stopHarness);
beforeEach(cleanTestDb);

async function setup() {
  const batch = await seedBatch({ availableKg: 100 });
  const order = await seedOrder(batch, { quantityKg: 2, pricePerKg: 100 });
  return { batch, order };
}

async function browserC3(order: any) {
  setQueryResponder(() => queryFailed(order));
  return postCallback("/callback/fail", { tran_id: order.tranId });
}

async function signed(order: any, overrides: Record<string, string> = {}) {
  return postCallback("/callback/ipn", signIpn(ipnFields(order, overrides)));
}

function assertFailedWith(order: any, status: string, kg = 100) {
  return observeState(order.tranId).then((state) => {
    assert.equal(state.order.status, "failed");
    assert.equal(state.order.paymentStatus, "unpaid");
    assert.equal(state.payments.length, 1);
    assert.equal(state.payments[0].status, status);
    assert.equal(Number(state.batch.availableKg), kg);
    return state;
  });
}

test("1. browser C3 before signed FAILED IPN: browser writes FAILED, IPN duplicate", async () => {
  const { order } = await setup();
  const b = await browserC3(order);
  assert.equal(b.status, 200);
  assert.match(String(b.body.message), /FAILED Payment recorded/);
  let state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  const res = await signed(order, { status: "FAILED" });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /Already processed/);
  await assertFailedWith(order, "FAILED");
});

test("2. browser C3 (unsigned /fail) before signed CANCELLED IPN: FAILED stands (first-wins)", async () => {
  const { order } = await setup();
  await browserC3(order);
  const res = await signed(order, { status: "CANCELLED" });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /conflicting/);
  await assertFailedWith(order, "FAILED");
});

test("2b. signed-CANCELLED browser /cancel before signed CANCELLED IPN: one CANCELLED", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryFailed(order));
  const browser = await postCallback(
    "/callback/cancel",
    signIpn(ipnFields(order, { status: "CANCELLED" })),
  );
  assert.equal(browser.status, 200);
  assert.match(String(browser.body.message), /CANCELLED Payment recorded/);
  const res = await signed(order, { status: "CANCELLED" });
  assert.equal(res.status, 200);
  await assertFailedWith(order, "CANCELLED");
});

test("2c. concurrent browser C3 callbacks x3: exactly one FAILED record", async () => {
  const { order } = await setup();
  setQueryResponder(() => queryFailed(order));
  const results = await Promise.all([
    postCallback("/callback/fail", { tran_id: order.tranId }),
    postCallback("/callback/fail", { tran_id: order.tranId }),
    postCallback("/callback/cancel", { tran_id: order.tranId }),
  ]);
  for (const r of results) assert.equal(r.status, 200);
  await assertFailedWith(order, "FAILED");
});

test("3. signed CANCELLED before browser C3: record immutable, zero browser writes", async () => {
  const { order } = await setup();
  await signed(order, { status: "CANCELLED" });
  const before = await observeState(order.tranId);
  const res = await browserC3(order);
  assert.equal(res.status, 200);
  const state = await assertFailedWith(order, "CANCELLED");
  assert.equal(String(state.payments[0]._id), String(before.payments[0]._id));
});

test("4. signed FAILED before browser C3: record immutable, zero browser writes", async () => {
  const { order } = await setup();
  await signed(order, { status: "FAILED" });
  const before = await observeState(order.tranId);
  await browserC3(order);
  const state = await assertFailedWith(order, "FAILED");
  assert.equal(String(state.payments[0]._id), String(before.payments[0]._id));
});

test("5a. duplicate signed FAILED sequential x3: one record", async () => {
  const { order } = await setup();
  for (let i = 0; i < 3; i++) await signed(order, { status: "FAILED" });
  await assertFailedWith(order, "FAILED");
});

test("5b. duplicate signed FAILED concurrent x3: one record", async () => {
  const { order } = await setup();
  const results = await Promise.all([
    signed(order, { status: "FAILED" }),
    signed(order, { status: "FAILED" }),
    signed(order, { status: "FAILED" }),
  ]);
  for (const r of results) assert.equal(r.status, 200);
  await assertFailedWith(order, "FAILED");
});

test("6a. duplicate signed CANCELLED sequential x3: one record", async () => {
  const { order } = await setup();
  for (let i = 0; i < 3; i++) await signed(order, { status: "CANCELLED" });
  await assertFailedWith(order, "CANCELLED");
});

test("6b. duplicate signed CANCELLED concurrent x3: one record", async () => {
  const { order } = await setup();
  const results = await Promise.all([
    signed(order, { status: "CANCELLED" }),
    signed(order, { status: "CANCELLED" }),
    signed(order, { status: "CANCELLED" }),
  ]);
  for (const r of results) assert.equal(r.status, 200);
  await assertFailedWith(order, "CANCELLED");
});

async function raceValidVsFailure(failureStatus: string, validFirst: boolean) {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  const valid = () => signed(order, { status: "VALID" });
  const failure = () => signed(order, { status: failureStatus });
  if (validFirst) {
    const [v, f] = await Promise.all([valid(), failure()]);
    assert.equal(v.status, 200);
    assert.equal(f.status, 200);
  } else {
    const [f, v] = await Promise.all([failure(), valid()]);
    assert.equal(v.status, 200);
    assert.equal(f.status, 200);
  }
  const state = await observeState(order.tranId);
  // XOR invariant: exactly one winner — never a mixed state.
  assert.equal(state.payments.length, 1);
  if (state.payments[0].status === "VALID") {
    assert.equal(state.order.status, "confirmed");
    assert.equal(state.order.paymentStatus, "paid");
    assert.equal(Number(state.batch.availableKg), 98);
  } else {
    assert.equal(state.payments[0].status, failureStatus);
    assert.equal(state.order.status, "failed");
    assert.equal(state.order.paymentStatus, "unpaid");
    assert.equal(Number(state.batch.availableKg), 100);
  }
  return state;
}

test("7a. signed VALID races signed FAILED (valid fired first)", async () => {
  await raceValidVsFailure("FAILED", true);
});

test("7b. signed VALID races signed FAILED (failure fired first)", async () => {
  await raceValidVsFailure("FAILED", false);
});

test("8a. signed VALID races signed CANCELLED (valid fired first)", async () => {
  await raceValidVsFailure("CANCELLED", true);
});

test("8b. signed VALID races signed CANCELLED (failure fired first)", async () => {
  await raceValidVsFailure("CANCELLED", false);
});

test("9a. delayed signed VALID after FAILED record: conflict, zero writes", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  await signed(order, { status: "FAILED" });
  const before = await observeState(order.tranId);
  const res = await signed(order, { status: "VALID" });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /conflicting VALID/);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(String(state.payments[0]._id), String(before.payments[0]._id));
  assert.equal(Number(state.batch.availableKg), 100);
});

test("9a2. delayed signed VALID after CANCELLED record: conflict, zero writes", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  await signed(order, { status: "CANCELLED" });
  const res = await signed(order, { status: "VALID" });
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "CANCELLED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("9b. delayed signed VALID after browser C3 (FAILED record exists): conflict, zero writes", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  await browserC3(order);
  let state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  const res = await signed(order, { status: "VALID" });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /conflicting VALID/);
  state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.order.paymentStatus, "unpaid");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("9c. delayed signed VALID after legacy failed order WITHOUT record: never reopened, no VALID record", async () => {
  const batch = await seedBatch({ availableKg: 100 });
  const order = await seedOrder(batch, {
    quantityKg: 2,
    pricePerKg: 100,
    status: "failed",
    paymentStatus: "unpaid",
  });
  setValidateResponder((valId) => validateSuccess(order, valId));
  const res = await signed(order, { status: "VALID" });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /conflicting VALID/);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "failed");
  assert.equal(state.order.paymentStatus, "unpaid");
  assert.equal(state.payments.length, 0);
  assert.equal(Number(state.batch.availableKg), 100);
});

test("10a. concurrent success callback + signed VALID IPN: deducted exactly once", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  const [s, i] = await Promise.all([
    postCallback("/callback/success", {
      tran_id: order.tranId,
      val_id: "VALRACE",
      status: "VALID",
      amount: String(order.totalAmount),
      currency: "BDT",
      card_type: "VISA-Test",
    }),
    signed(order, { status: "VALID", val_id: "VALRACE" }),
  ]);
  assert.equal(s.status, 200);
  assert.equal(i.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.order.status, "confirmed");
  assert.equal(state.order.paymentStatus, "paid");
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(Number(state.batch.availableKg), 98);
});

test("10b. atomicity: forced failure inside commit rolls back Payment+Batch+Order", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  const { Batch } = getModels();
  const original = Batch.findOneAndUpdate;
  let calls = 0;
  Batch.findOneAndUpdate = async function (...args: any[]) {
    calls += 1;
    if (calls === 1) throw new Error("forced non-transient failure inside transaction");
    return (original as any).apply(Batch as any, args);
  };
  let res: any;
  try {
    res = await postCallback("/callback/success", {
      tran_id: order.tranId,
      val_id: "VALROLL",
      status: "VALID",
      amount: String(order.totalAmount),
      currency: "BDT",
      card_type: "VISA-Test",
    });
  } finally {
    Batch.findOneAndUpdate = original;
  }
  assert.equal(res.status, 500);
  const state = await observeState(order.tranId);
  assert.equal(state.payments.length, 0);
  assert.equal(state.order.status, "pending");
  assert.equal(state.order.paymentStatus, "unpaid");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("10d. duplicate-key recovery: competing VALID commit against FAILED record overwrites nothing", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  await signed(order, { status: "FAILED" });
  const before = await observeState(order.tranId);
  const res = await postCallback("/callback/success", {
    tran_id: order.tranId,
    val_id: "VALDUP",
    status: "VALID",
    amount: String(order.totalAmount),
    currency: "BDT",
    card_type: "VISA-Test",
  });
  assert.equal(res.status, 200);
  assert.match(String(res.body.message), /not modified/);
  const state = await observeState(order.tranId);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(String(state.payments[0]._id), String(before.payments[0]._id));
  assert.equal(state.order.status, "failed");
  assert.equal(Number(state.batch.availableKg), 100);
});

test("10e. duplicate-key recovery: competing FAILED IPN against VALID record overwrites nothing", async () => {
  const { order } = await setup();
  setValidateResponder((valId) => validateSuccess(order, valId));
  await signed(order, { status: "VALID" });
  const before = await observeState(order.tranId);
  const res = await signed(order, { status: "FAILED" });
  assert.equal(res.status, 200);
  const state = await observeState(order.tranId);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "VALID");
  assert.equal(String(state.payments[0]._id), String(before.payments[0]._id));
  assert.equal(state.order.status, "confirmed");
  assert.equal(state.order.paymentStatus, "paid");
  assert.equal(Number(state.batch.availableKg), 98);
});
