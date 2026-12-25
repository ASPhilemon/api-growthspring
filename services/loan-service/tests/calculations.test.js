import assert from "node:assert/strict";
import * as C from "../calculations.js";
import { rules } from "../constants.js";
const test = globalThis.test ?? (await import("node:test")).test;
const start = new Date("2025-01-01T10:00:00+03:00");
const date = (n) => C.plusDays(start, n);
const loan = {
  date: start,
  amount: 1000000,
  principalLeft: 1000000,
  duration: 12,
  monthlyRate: 0.0175,
  loanSystem: "flat",
  type: "Standard",
  rulesVersion: 1,
  payments: [],
  status: "Ongoing",
};
const account = { savings: 4000000, paymentBehaviorBonus: 200000, points: 900 };
const pay = (received, d = 69) => ({ received, date: date(d), recordedAt: date(d) });
const replay = (...payments) => C.replay(loan, payments);
test("signed bonus protects baseline", () => {
  const l = C.position({
    ...account,
    paymentBehaviorBonus: -300000,
    outstandingPrincipal: 4000000,
    outstandingInterest: 1000000,
  });
  assert.equal(l.fullLimit, 4800000);
  assert.equal(l.availableLimit, 0);
});
test("a negative bonus absorbs future awards first", () => {
  const a = { ...account, paymentBehaviorBonus: -300000 };
  C.adjust(a, { points: 0, paymentBehaviorBonus: 252000 });
  assert.equal(a.paymentBehaviorBonus, -48000);
  assert.equal(C.position(a).fullLimit, 4800000);
});
test("combined principal and interest reduce capacity without changing the pricing denominator", () => {
  const p = C.position({ ...account, outstandingPrincipal: 2000000, outstandingInterest: 100000 });
  assert.equal(p.fullLimit, 5000000);
  assert.equal(p.availableLimit, 2900000);
  assert.equal(p.monthlyRate, 0.0175);
});
test("approval uses the requested term and charges exactly 90 points", () => {
  const p = C.calculateLoanTerms(loan, C.position(account));
  assert.equal(p.totalInterest, 210000);
  assert.equal(p.grossInterest, 300000);
  assert.equal(p.pointsRequired, 90);
});
test("four decimal places round upward, in percent", () => {
  const rate = C.calculateLoanRate({ fullLimit: 5000000, points: 900.123 });
  assert.equal(rate, 0.017499);
});
test("fractional discount is worth exactly 103.125 points", () => {
  const quote = C.calculateLoanTerms({ ...loan, amount: 1250000, duration: 11 }, C.position(account));
  assert.equal(quote.pointsRequired, 103.125);
});
test("additional savings of UGX 100k at 4 points per 10k lower an intermediate rate", () => {
  assert.ok(
    C.position({ ...account, savings: 4100000, points: 940 }).monthlyRate <
      C.position(account).monthlyRate,
  );
});
for (const [points, rate] of [
  [-100, 0.025],
  [0, 0.025],
  [900, 0.0175],
  [1500, 0.0125],
  [4000, 0.0125],
]) {
  test("pricing at " + points + " points", () =>
    assert.equal(C.position({ ...account, points }).monthlyRate, rate),
  );
}
test("zero capacity has no rate", () =>
  assert.equal(C.position({ savings: 0, points: 0 }).monthlyRate, null));
test("current rules immutable, unknown prior versions rejected", () => {
  assert.throws(() => rules(10));
  assert.throws(() => {
    rules().upperRate = 1;
  });
});
test("future pricing constants are independent of earlier loan terms", () => {
  const r = { ...rules(), referenceMonths: 12, upperRate: 0.02, lowerRate: 0.01 };
  assert.equal(C.position(account, r).monthlyRate, 0.01);
  assert.equal(C.contractualInterest(loan), 210000);
});
for (const [received, interest, principal, excess] of [
  [45000, 45000, 0, 0],
  [100000, 52500, 47500, 0],
  [500000, 52500, 447500, 0],
  [1052500, 52500, 1000000, 0],
  [1100000, 100000, 1000000, 0],
  [1210000, 210000, 1000000, 0],
  [1300000, 210000, 1000000, 90000],
]) {
  test("month three payment " + received, () => {
    const l = replay(pay(received)),
      p = l.payments[0];
    assert.equal(p.principalPaid, principal);
    assert.equal(C.interestPaid(p), interest);
    assert.equal(p.excessDeposit?.amount ?? 0, excess);
    assert.equal(C.receipt(p), received);
    assert.equal(l.status, received >= 1210000 ? "Ended" : "Ongoing");
  });
}
test("partial month allocation across two receipts", () => {
  const [first, second] = replay(pay(45000), pay(200000, 70)).payments;
  assert.deepEqual(
    first.interest.map((a) => a.amount),
    [17500, 17500, 10000],
  );
  assert.deepEqual(second.interest, [{ month: 3, amount: 7500 }]);
  assert.equal(second.principalPaid, 192500);
});
test("future interest cannot be paid twice", () => {
  const l = replay(pay(1100000), pay(110000, 150));
  assert.equal(l.status, "Ended");
  assert.equal(l.payments[1].interest[0].month, 6);
});
test("maturity settlement ordinary bonus only, explicit zeroes", () => {
  assert.deepEqual(replay(pay(1210000, 360)).settlement, {
    onTimeBonus: 252000,
    earlyPaymentBonus: 0,
    pointsRestored: 0,
  });
});
test("10.5 months effective duration, full contractual debt unchanged", () => {
  const l = replay(pay(1210000, 315));
  assert.equal(C.calculateMoneyDays(l), 315000000);
  assert.equal(l.settlement.earlyPaymentBonus, 31500);
});
test("half principal at month 9, rest at maturity gives 10.5 money-months", () => {
  const l = replay(pay(657500, 270), pay(552500, 360));
  assert.equal(l.settlement.earlyPaymentBonus, 31500);
});
test("late settlement forfeits only ordinary award", () => {
  const l = replay(pay(1105000, 180), pay(105000, 380));
  assert.deepEqual(l.settlement, { onTimeBonus: 0, earlyPaymentBonus: 126000, pointsRestored: 0 });
  assert.equal(C.penaltyPeriods(l, date(400))[0].debt, 105000);
});
test("first penalty follows seven whole grace days but is effective at maturity", () => {
  assert.deepEqual(C.penaltyPeriods(loan, date(367)), []);
  const [p] = C.penaltyPeriods(loan, date(368));
  assert.equal(C.day(p.date), C.day(date(360)));
  assert.equal(p.debt, 1210000);
});
test("no installment penalties before maturity", () => {
  assert.equal(C.penaltyPeriods(loan, date(359)).length, 0);
});
test("penalties follow unpaid contractual balance and grace receipts", () => {
  const l = replay(pay(100000, 365), pay(200000, 380));
  assert.deepEqual(
    C.penaltyPeriods(l, date(395)).map((p) => p.debt),
    [1110000, 910000],
  );
});
test("neutral points deduction respects the baseline and surplus", () => {
  const change = C.calculatePenalty(1210000, account);
  assert.equal(change.bonusDeducted, 121000);
  assert.equal(change.pointsDeducted, 21.78);
  assert.equal(
    C.position({ ...account, points: 878.22, paymentBehaviorBonus: 79000 }).monthlyRate,
    0.0175,
  );
  assert.equal(C.calculatePenalty(1210000, { ...account, paymentBehaviorBonus: -1 }).pointsDeducted, 0);
  assert.equal(C.calculatePenalty(1210000, { ...account, points: 3000 }).pointsDeducted, 36.3);
});
for (const [duration, cutoff, count] of [
  [1, 24, 23],
  [12, 24, 12],
  [18, 24, 6],
  [19, 25, 6],
  [23, 29, 6],
  [24, 30, 6],
]) {
  test("classification and final penalty count for " + duration + " months", () => {
    const l = { ...loan, duration };
    assert.equal(C.calculateLoanStatus(l, date(cutoff * 30 - 1)), "Overdue");
    assert.equal(C.calculateLoanStatus(l, date(cutoff * 30)), "Bad");
    assert.equal(C.penaltyPeriods(l, date(1500)).length, count);
  });
}
test("historical penalty basis survives new savings and settlement corrections", () => {
  const now = date(450);
  const first = C.reassess(loan, loan, account, now);
  const old = { ...loan, penalties: first.penalties };
  const result = C.reassess(old, old, { ...account, savings: 9000000, points: 5000 }, now);
  assert.deepEqual(result.delta, { paymentBehaviorBonus: 0, points: 0 });
  const reversed = C.reassess(old, replay(pay(1210000, 360)), account, now);
  assert.equal(reversed.penalties.length, 0);
  assert.equal(reversed.delta.paymentBehaviorBonus, 615000);
});
test("EAT midnight changes the loan day", () => {
  assert.equal(C.day("2026-01-01T21:00:00Z") - C.day("2026-01-01T20:59:59Z"), 1);
});
test("unsafe and invalid quantities are rejected", () => {
  for (const v of [NaN, Infinity, -5, 0, 1.25, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => replay(pay(v)));
  assert.throws(() => C.calculateLoanTerms({ ...loan, duration: 25 }, C.position(account)));
});
test("rounding and allocation invariants for 1200 generated contracts", () => {
  for (let i = 1; i <= 1200; i++) {
    const amount = 100001 + i * 113,
      duration = (i % 24) + 1;
    const pos = C.position({ ...account, points: (i * 7.333) % 1900 });
    const terms = C.calculateLoanTerms({ amount, duration }, pos);
    const l = { ...loan, amount, principalLeft: amount, duration, monthlyRate: terms.monthlyRate };
    const scheduled = Array.from({ length: duration }, (_, j) => C.monthInterest(l, j + 1));
    assert.equal(
      C.sum(scheduled, (n) => n),
      terms.totalInterest,
    );
    assert.equal(Math.round(terms.pointsRequired * 1000), terms.discount);
    assert.ok(terms.pointsRequired <= pos.points);
    const result = C.replay(l, [pay(70000, 0), pay(terms.totalRepayment - 70000, 30 * duration)]);
    assert.equal(result.principalLeft, 0);
    assert.equal(C.remainingInterest(result), 0);
    assert.equal(result.status, "Ended");
  }
});
