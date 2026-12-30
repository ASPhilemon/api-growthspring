import assert from "node:assert/strict";
import { plusDays, replay } from "../calculations.js";
import { monthlyPeriod, sumMonthlyInterest } from "../monthly-interest.js";

const test = globalThis.test ?? (await import("node:test")).test;
const start = new Date("2025-11-30T21:00:00Z"); // December 1 in East Africa
const at = (n) => plusDays(start, n);
const legacy = {
  _id: "older", amount: 1000000, principalLeft: 1000000, type: "Standard",
  status: "Ongoing", monthlyRate: 0.02, date: start, payments: [],
};
const flat = { ...legacy, _id: "newer", loanSystem: "flat", duration: 4, monthlyRate: 0.0125, rulesVersion: 1 };
const report = (loans, from = "2025-12-01", to = "2026-01-31") =>
  sumMonthlyInterest(monthlyPeriod(from, to), loans, {asOf: at(61)});

test("monthly charges include unpaid amounts, separate both systems and fill empty months", async () => {
  const result = await report([legacy, flat, { ...legacy, type: "Interest-Free" },
    { ...flat, status: "Pending Approval" }, { ...legacy, status: "Cancelled" }], "2025-11-10");
  assert.deepEqual(result.months.map((r) => [r.month, r.legacy, r.flat, r.total]), [
    ["2025-11", 0, 0, 0], ["2025-12", 20000, 12500, 32500], ["2026-01", 20400, 25000, 45400],
  ]);
  assert.deepEqual(result.totals, { legacy: 40400, flat: 37500, total: 77900 });
});

test("a partial month counts only charges on the selected EAT dates", async () => {
  const result = await report([flat, legacy], "2025-12-02", "2026-01-01");
  assert.deepEqual(result.months.map((m) => m.total), [0, 12500]);
  const one = await report([legacy], "2026-01-08", "2026-01-08");
  assert.equal(one.totals.legacy, 20400);
  assert.throws(() => monthlyPeriod("2026-02-30", "2026-03-10"));
  assert.throws(() => monthlyPeriod("2026-01-02", "2026-01-01"));
});

test("early settlement accelerates remaining flat charges only once", async () => {
  const paid = replay(flat, [{ date: at(5), received: 1050000 }]);
  assert.equal((await report([paid], "2025-12-06", "2025-12-06")).totals.flat, 37500);
  assert.equal((await report([paid], "2025-12-07")).totals.total, 0);
  assert.equal((await report([paid])).totals.flat, 50000);
});

test("carry a December loan into January, including loans settled during January", async () => {
  const ended = { ...legacy, status: "Ended", principalLeft: 0, interestAmount: 40400,
    lastPaymentDate: at(40), payments: [{date: at(40), amount: 1040400}] };
  const prior = { ...ended, _id: "prior", lastPaymentDate: at(29), payments: [{date: at(29),amount:1020000}] };
  const next = { ...legacy, _id: "future", date: at(65) };
  const data = await report([ended, prior, next, flat], "2026-01-01");
  assert.deepEqual(data.totals, {legacy: 20400, flat: 25000, total: 45400});
  assert.deepEqual(data.carried.map(c => c.id), ["older", "newer"]);
  assert.equal((await report([ended], "2026-01-11")).totals.total, 0);
  assert.equal((await report([ended], "2025-12-01", "2025-12-31")).totals.legacy, 20000);
});

test("the 2026 method accepts fractional balances and amount-only receipts", async () => {
  const loan = { ...legacy, amount: 1234567, principalLeft: 1159258.34,
    interestAmount: 24691.34, lastPaymentDate: at(22), payments: [{date: at(22),amount:100000}] };
  const data = await report([loan]);
  assert.deepEqual(data.review, []);
  assert.equal(data.totals.legacy, 24691 + Math.ceil(1159258.34 * 0.02));
  const settled = {...loan, status:"Ended", principalLeft:0, interestAmount: 49876.51,
    lastPaymentDate: at(40), payments:[{date:at(40), amount:1284443.51}]};
  assert.equal((await report([settled])).totals.total, 49877);
});

test("detailed and amount-only legacy payments use the same lifetime statement basis", async () => {
  const loan = {...legacy, principalLeft:800000, interestAmount:20000,
    lastPaymentDate:at(22),payments:[{date:at(22),amount:220000}]};
  const details = {...loan,payments:[{...loan.payments[0], interestAccrued:20000, balanceAfter:800000}]};
  assert.deepEqual(await report([loan]),await report([details]));
  assert.equal((await report([loan])).totals.total,36000);
});

test("a payment after a reporting window never moves the full lifetime total into that window", async () => {
  const loan = {...legacy, interestAmount:40000, principalLeft:0, status:"Ended",lastPaymentDate:at(40),
    payments:[{date:at(40),amount:1040000}]};
  const all = await report([loan]);
  const first = await report([loan],"2025-12-01","2025-12-31");
  const last = await report([loan],"2026-01-01");
  assert.deepEqual(all.months.map(m=>m.legacy),[19802,20198]);
  assert.equal(first.totals.total+last.totals.total,40000);
});

test("legacy cash due reflects point coverage, without changing stored points", async () => {
  const borrower = {id:"member"};
  const points = new Map([["member",1000]]);
  const data = await sumMonthlyInterest(monthlyPeriod("2025-12-01","2026-06-07"),
    [{...legacy,borrower}], {points, asOf:at(188)});
  const gross = 1000000 * Math.pow(1.02,7) - 1000000;
  assert.equal(data.totals.legacy,Math.ceil(gross - gross / 7));
  assert.equal(points.get("member"),1000);
  assert.equal(data.months.at(-1).legacy,0);
});

test("review identifies the field that is missing, without hiding other valid loans",async()=>{
  const result = await report([{...legacy, payments:[{date:at(4),amount:90000}]},flat]);
  assert.deepEqual(result.review,["older"]);
  assert.match(result.issues[0].reason,/paid interest/);
  assert.equal(result.totals.flat,37500);
});
