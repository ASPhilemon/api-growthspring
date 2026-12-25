import assert from "node:assert/strict";
import * as L from "../legacy.js";
import { plusDays } from "../calculations.js";
const test = globalThis.test ?? (await import("node:test")).test;
const date = new Date("2025-01-01");
const loan = {
  date,
  lastPaymentDate: date,
  amount: 1000000,
  principalLeft: 1000000,
  interestAmount: 0,
  payments: [],
  monthlyRate: 0.02,
};
test("legacy compounds over two unpaid months", () => {
  assert.equal(
    L.calculateCashInterestDueAmount({ loan, dueDate: plusDays(date, 60) }).totalInterestDue,
    40400,
  );
});
test("legacy short payment capitalizes unpaid interest", () => {
  const a = L.calculateStandardPayment({
    loan,
    borrowerUser: { points: 0 },
    payment: { paymentAmount: 5000, paymentDate: plusDays(date, 30) },
  });
  assert.equal(a.balanceAfter, 1015000);
  assert.equal(a.principalPaid, 0);
});
test("legacy points available only in eligible window", () => {
  const due = (d) =>
    L.calculateCashInterestDueAmount({ loan, dueDate: plusDays(date, d), availablePoints: 80 });
  assert.equal(due(180).pointsSpent, 0);
  assert.ok(due(210).pointsSpent > 0);
});
test("incomplete historical allocations are never backfilled from totals", () => {
  assert.throws(
    () => L.accrued({ ...loan, payments: [{ date, amount: 30000 }] }, plusDays(date, 60)),
    /verified/,
  );
});
