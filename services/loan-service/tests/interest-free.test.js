import assert from "node:assert/strict";
import { plusDays } from "../calculations.js";
import * as F from "../interest-free.js";
const test = globalThis.test ?? (await import("node:test")).test;
const date = new Date("2025-01-01");
const user = { temporaryInvestment: { units: 0, amount: 0, unitsDate: date } };
const loan = {
  amount: 1000000,
  duration: 2,
  lastPaymentDate: date,
  units: 0,
  reservedUnits: 60000000,
  principalLeft: 1000000,
  monthlyRate: 0.02,
};
const pay = (days, paymentAmount) =>
  F.calculateFreePayment({
    loan,
    borrowerUser: user,
    payment: { paymentAmount, paymentDate: plusDays(date, days) },
  });
test("temporary loan reservation uses principal days", () =>
  assert.equal(F.requiredMoneyDays(loan), 60000000));
test("partial temporary loan payment consumes no extra units", () => {
  const p = pay(15, 200000);
  assert.equal(p.units, 15000000);
  assert.equal(p.balanceAfter, 800000);
});
test("uncovered money-days require cash on settlement", () => {
  assert.throws(() => pay(90, 1000000), /Settlement/);
  assert.equal(pay(90, 1020000).interestPaid, 20000);
});
test("available savings units cover usage above reservation", () => {
  const p = F.calculateFreeLoanOverdueMetrics({
    loan,
    user: { temporaryInvestment: { units: 30000000, amount: 0, unitsDate: date } },
    paymentDate: plusDays(date, 90),
  });
  assert.equal(p.cashInterest, 0);
  assert.equal(p.unitsSpent, 30000000);
});
