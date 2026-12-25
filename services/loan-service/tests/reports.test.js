import assert from "node:assert/strict";
import { plusDays, replay } from "../calculations.js";
import { statement, breakdown, interestForPeriod } from "../reports.js";
const test = globalThis.test ?? (await import("node:test")).test;
const start = new Date("2025-12-01T00:00:00+03:00");
const at = (d) => plusDays(start, d);
const loan = {
  type: "Standard",
  status: "Ongoing",
  date: start,
  duration: 12,
  monthlyRate: 0.0175,
  rulesVersion: 1,
  loanSystem: "flat",
  amount: 1000000,
  payments: [],
  principalLeft: 1000000,
};
const pay = (d, received) => ({ date: at(d), received });
const report = (l, a, b, c = b) =>
  interestForPeriod(l, { periodStart: at(a), periodEnd: at(b), asOf: at(c) });
test("earned, charged and collected are separate", () => {
  const r = report(loan, 0, 15);
  assert.equal(r.charged, 17500);
  assert.equal(r.earned, 8750);
  assert.equal(r.collected, 0);
  assert.equal(r.distributable, 0);
});
test("next-year collection remains attributable to earning year", () => {
  const l = replay(loan, [pay(69, 45000)]);
  assert.equal(report(l, 0, 30).distributable, 0);
  assert.equal(report(l, 0, 30, 69).distributable, 17500);
  assert.equal(report(l, 31, 69).collected, 45000);
  assert.equal(report(l, 31, 69).distributable, 22750);
  assert.equal(report(l, 70, 90).distributable, 4750);
});
test("early settlement accelerates remaining earned interest once", () => {
  const l = replay(loan, [pay(180, 1210000)]);
  assert.equal(report(l, 0, 180).earned, 210000);
  assert.equal(report(l, 181, 365).earned, 0);
  assert.equal(report(l, 0, 180).projected, 0);
  assert.equal(statement(l, at(179)).balance, 1210000);
});
test("partial receipts have accurate historical balances", () => {
  const l = replay(loan, [pay(69, 45000), pay(70, 200000)]);
  assert.equal(breakdown(l, at(69))[2].pending, 7500);
  assert.equal(statement(l, at(69)).principalLeft, 1000000);
  assert.equal(statement(l, at(70)).principalLeft, 807500);
});
test("future interest prepayment is earned by day until settlement", () => {
  const l = replay(loan, [pay(69, 1100000)]);
  assert.equal(report(l, 0, 69).collected, 100000);
  assert.equal(report(l, 0, 69).distributable, 40250);
  assert.equal(report(l, 0, 69).earned, 40250);
});
