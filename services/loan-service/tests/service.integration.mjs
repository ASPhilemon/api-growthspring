import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server-core";
import express from "express";
import supertest from "supertest";
import { fixture } from "./mocks.js";
import { plusDays, day } from "../calculations.js";
const root = await fixture();
const load = (path) => import(pathToFileURL(root + "/services/" + path).href);
const S = await load("loan-service/service.js");
const { Loan, LoanActivity } = await load("loan-service/models.js");
const { User } = await load("user-service/models.js");
const { Deposit, YearlyDeposit } = await load("deposit-service/models.js");
const { CashLocation } = await load("cash-location-service/models.js");
const { notices } = await load("email-service/service.js");
const router = (await load("loan-service/routes.js")).default;
const repl = await MongoMemoryReplSet.create({
  binary: { version: "7.0.14" },
  replSet: { count: 1, args: process.platform === "win32" ? [] : ["--nounixsocket"] },
});
after(async () => {
  await mongoose.disconnect();
  await repl.stop();
  await rm(root, { recursive: true, force: true });
});
mongoose.set("transactionAsyncLocalStorage", true);
await mongoose.connect(repl.getUri(), { dbName: "loan_fixture" });
const models = [User, Loan, LoanActivity, Deposit, YearlyDeposit, CashLocation];
await Promise.all(models.map((m) => m.init()));
const app = express();
const admin = { _id: new mongoose.Types.ObjectId(), fullName: "Test Admin" };
app.use(
  express.json(),
  (req, res, next) => {
    req.user = admin;
    next();
  },
  router,
);
app.use((err, req, res, next) => res.status(err.statusCode ?? 500).json({ error: err.message }));
const http = supertest(app);
let id, cash, now;
const date = (n) => plusDays(now, n);
const pending = (amount = 1000000, duration = 12, type = "Standard") =>
  S.initiateLoan(amount, duration, date(-10), id, admin, type);
const approve = (l) => S.approveLoan(l._id, admin, [{ id: cash, amount: l.amount }]);
const pay = (l, amount, key, when = date(0)) =>
  S.processLoanPayment(l._id, amount, cash, admin, when, key);
const balance = async () => (await CashLocation.findById(cash)).amount;
const user = () => User.findById(id).lean();
async function old(days = 69) {
  const l = await approve(await pending());
  await Loan.updateOne({ _id: l._id }, { $set: { date: date(-days) } });
  return l;
}
beforeEach(async () => {
  for (const model of models) await model.deleteMany({});
  notices.length = 0;
  now = new Date();
  const u = await User.create({
    fullName: "Test Member",
    email: "test@example.invalid",
    membershipDate: date(-900),
    points: 900,
    paymentBehaviorBonus: 200000,
    permanentInvestment: { amount: 4000000, units: 0, unitsDate: date(-500) },
    temporaryInvestment: { amount: 1000000, units: 100000000, unitsDate: date(0) },
    isActive: true,
  });
  id = String(u._id);
  cash = String((await CashLocation.create({ name: "Mobile Money", amount: 10000000 }))._id);
});
test("quote, approval date, 90-point debit once, suggested installment, notices", async () => {
  const l = await approve(await pending());
  assert.equal(day(l.date), day(now));
  assert.equal(l.monthlyRate, 0.0175);
  assert.equal(l.availableLimitAtApproval, 5000000);
  assert.equal((await user()).points, 810);
  assert.equal((await S.calculateStandardLoanLimit(id)).loanLimit, 3790000);
  assert.equal(await balance(), 9000000);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /1.7500/);
  const db = await Loan.findById(l._id).lean();
  assert.equal(db.interestAmount, undefined);
  assert.equal(db.installmentAmount, undefined);
  assert.equal(db.penalties, undefined);
  assert.equal((await S.getLoans({ userId: id }))[0].borrower.fullName, "Test Member");
});
test("pending capacity, HTTP 409 and refreshed confirmation, stale quote rejected", async () => {
  const l = await pending();
  await User.updateOne({ _id: id }, { $inc: { points: -450 } });
  const url = "/approve/" + l._id,
    sources = [{ id: cash, amount: l.amount }];
  const changed = await http.post(url).send({ sources }).expect(409);
  assert.equal(await balance(), 10000000);
  await User.updateOne({ _id: id }, { $inc: { points: -50 } });
  const revised = await http
    .post(url)
    .send({ sources, confirmationToken: changed.body.data.confirmationToken })
    .expect(409);
  await http
    .post(url)
    .send({ sources, confirmationToken: revised.body.data.confirmationToken })
    .expect(200);
  assert.equal(await balance(), 9000000);
});
test("insufficient second source rolls back first debit, points and status", async () => {
  const l = await pending();
  const other = await CashLocation.create({ name: "Unit Trust", amount: 0 });
  await assert.rejects(
    S.approveLoan(l._id, admin, [
      { id: cash, amount: 900000 },
      { id: other._id, amount: 100000 },
    ]),
    /Insufficient/,
  );
  assert.equal(await balance(), 10000000);
  assert.equal((await user()).points, 900);
  assert.equal((await Loan.findById(l._id)).status, "Pending Approval");
  assert.equal(notices.length, 0);
});
test("duplicate approval and cancellation cannot disburse twice", async () => {
  const l = await pending(),
    other = await pending();
  await S.cancelLoanRequest(other._id);
  await assert.rejects(approve(other));
  const results = await Promise.allSettled([approve(l), approve(l)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(await balance(), 9000000);
});
test("simultaneous approvals on separate loans with zero points cannot overspend limit", async () => {
  await User.updateOne({ _id: id }, { $set: { points: 0 } });
  const a = await pending(3000000),
    b = await pending(3000000);
  const outcomes = await Promise.allSettled([approve(a), approve(b)]);
  assert.equal(outcomes.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(await balance(), 7000000);
});
test("retrying same submission concurrently returns same payment, later reversal retires reference", async () => {
  const l = await old();
  const [a, b] = await Promise.all([pay(l, 500000, "tx1"), pay(l, 500000, "tx1")]);
  assert.equal(String(a._id), String(b._id));
  assert.equal(await balance(), 9500000);
  assert.equal(a.principalPaid, 447500);
  assert.equal((await S.getLoanPayment(l._id, a._id)).amount, 500000);
  await assert.rejects(pay(l, 400000, "tx1"), /reference/);
  await S.deleteLoanPayment(l._id, a._id, "duplicate", admin);
  await assert.rejects(pay(l, 500000, "tx1"), /reversed/);
  assert.equal(await balance(), 9000000);
  assert.equal((await S.getLoanActivities(l._id)).length, 1);
});
test("two distinct concurrent payments are allocated once each", async () => {
  const l = await old();
  await Promise.all([pay(l, 50000, "first"), pay(l, 70000, "second")]);
  const row = await S.getLoanById(l._id);
  assert.equal(row.payments.length, 2);
  assert.equal(row.interestAmount, 52500);
  assert.equal(row.principalLeft, 932500);
});
test("correct first payment and recompute later allocations, cash and activity", async () => {
  const l = await old(75);
  const first = await pay(l, 100000, "1", date(-60));
  await pay(l, 200000, "2", date(-30));
  await pay(l, 300000, "3");
  const changed = await S.updateLoanPayment(
    l._id,
    first._id,
    { paymentAmount: 10000, reason: "Receipt" },
    admin,
  );
  assert.equal(changed.payments[1].principalPaid, 175000);
  assert.equal(changed.principalLeft, 542500);
  assert.equal(await balance(), 9510000);
  assert.equal((await S.getLoanActivities(l._id))[0].previous.payments[0].amount, 100000);
});
test("reopening changes rewards and reverses the deposit while preserving later approvals", async () => {
  const l = await old(180);
  const p = await pay(l, 1300000, "A");
  assert.equal(p.amount, 1210000);
  assert.equal(await balance(), 10300000);
  assert.equal((await user()).paymentBehaviorBonus, 578000);
  assert.equal((await user()).points, 846);
  assert.equal((await Deposit.findOne()).amount, 90000);
  const later = await approve(await pending(200000));
  const corrected = await S.updateLoanPayment(
    l._id,
    p._id,
    { paymentAmount: 1100000, reason: "Correction" },
    admin,
  );
  assert.equal(corrected.status, "Ongoing");
  assert.equal(corrected.principalLeft, 5000);
  assert.equal(corrected.settlement, undefined);
  assert.equal(await balance(), 9900000);
  assert.equal((await user()).paymentBehaviorBonus, 200000);
  assert.equal(await Deposit.countDocuments(), 0);
  assert.equal((await YearlyDeposit.findOne()).total, 0);
  assert.equal((await Loan.findById(later._id)).monthlyRate, later.monthlyRate);
});
test("one shilling excess, fractional points, same linked deposit edited, no duplicate cash", async () => {
  const l = await old();
  const p = await pay(l, 1210001, "tiny");
  assert.equal((await Deposit.findOne()).amount, 1);
  await S.updateLoanPayment(l._id, p._id, { paymentAmount: 1210125, reason: "Amount" }, admin);
  assert.equal((await Deposit.findOne()).amount, 125);
  assert.equal((await user()).points, 810.05);
  assert.equal(await balance(), 10210125);
});
test("insufficient savings blocks correction and rolls back cash and activity", async () => {
  const l = await old(180);
  const p = await pay(l, 1300000, "withdrawn");
  await User.updateOne({ _id: id }, { $set: { "permanentInvestment.amount": 0 } });
  await assert.rejects(S.deleteLoanPayment(l._id, p._id, "Correction", admin), /Insufficient savings/);
  assert.equal(await balance(), 10300000);
  assert.equal(await Deposit.countDocuments(), 1);
  assert.equal(await LoanActivity.countDocuments(), 0);
  assert.equal((await Loan.findById(l._id)).status, "Ended");
});
test("late penalty is idempotent, reversed by effective date, includes unpaid interest", async () => {
  const l = await old(370);
  await Promise.all([S.assessOverdueLoans(), S.assessOverdueLoans()]);
  assert.equal(await S.assessOverdueLoans(), 0);
  assert.equal((await user()).paymentBehaviorBonus, 79000);
  assert.equal((await S.getLoans({ status: "Overdue" })).length, 1);
  const row = await S.getLoanById(l._id);
  assert.equal(row.penalties.length, 1);
  assert.equal(day(row.penalties[0].date), day(date(-10)));
  await pay(l, 1210000, "before", date(-14));
  assert.equal((await user()).paymentBehaviorBonus, 200000 + 252000 + 2800);
  assert.equal((await user()).points, 810);
  assert.equal((await S.getLoans({ status: "Overdue" })).length, 0);
});
test("reject future payments, duplicate requests and dates before approval", async () => {
  const l = await old();
  await assert.rejects(pay(l, 100000, "future", date(1)), /Future/);
  await assert.rejects(pay(l, 100000, "past", date(-72)), /predates/);
  assert.equal(await balance(), 9000000);
});
test("interest-free units and old eligibility in days", async () => {
  const eligibility = S.calculateFreeLoanEligibility(await user(), 1000000, 100);
  assert.equal(eligibility.loanLimit, 1000000);
  const l = await approve(await pending(1000000, 2, "Interest-Free"));
  assert.equal((await user()).temporaryInvestment.units, 40000000);
  await pay(l, 1000000, "free");
  assert.equal((await Loan.findById(l._id)).status, "Ended");
  assert.equal((await user()).paymentBehaviorBonus, 200000);
});
test("untagged compound debt, no new penalties, no interference with old documents", async () => {
  const l = await Loan.create({
    amount: 1000000,
    duration: 12,
    type: "Standard",
    rate: 0.24,
    principalLeft: 1000000,
    interestAmount: 0,
    date: date(-30),
    earliestDate: date(-30),
    latestDate: date(-30),
    lastPaymentDate: date(-30),
    borrower: { id, name: "Test Member" },
    initiatedBy: { id: admin._id, name: admin.fullName },
    status: "Ongoing",
  });
  assert.equal((await S.getBorrowingPosition(id)).availableLimit, 3980000);
  await pay(l, 120000, "legacy");
  const row = await S.getLoanById(l._id);
  assert.equal(row.principalLeft, 900000);
  assert.equal(row.interestAmount, 20000);
  assert.equal(row.loanSystem, undefined);
  assert.equal(await S.assessOverdueLoans(), 0);
});
test("old HTTP routes, filters, dashboards and period reports", async () => {
  const l = await old();
  await pay(l, 100000, "receipt");
  const get = async (url) => (await http.get(url).expect(200)).body.data;
  assert.equal((await get("/?status=Ended")).length, 0);
  assert.equal((await get("/?borrowerId=" + id)).length, 1);
  assert.equal((await get("/standard/limit/" + id)).interestPaidInLastYear, 52500);
  assert.equal((await get("/" + l._id + "/statement")).balance, 1110000);
  assert.equal((await get("/reports/interest")).totals.collected, 52500);
  assert.equal((await get("/reports/payments"))[0].received, 100000);
  assert.equal((await get("/reports/performance"))[0].paidPrincipal, 47500);
  assert.equal((await get("/reports/projections"))[0].expectedPayment, 1110000);
});
test("new loan request via the existing HTTP interface and single payment receipt", async () => {
  const response = await http
    .post("/initiate")
    .send({
      amount: "1000000",
      duration: 12,
      borrowerId: id,
      loanType: "Standard",
      earliestDate: date(-8),
      latestDate: date(-4),
    })
    .expect(200);
  const req = response.body.data;
  assert.equal(req.status, "Pending Approval");
  assert.equal(day(req.latestDate), day(date(-4)));
  const l = await approve(req);
  const payload = { paymentAmount: 45000, cashLocationId: cash, paymentDate: date(0) };
  const url = "/payment/" + l._id;
  const { body } = await http.post(url).set("Idempotency-Key", "REF-102").send(payload).expect(200);
  await http.post(url).set("Idempotency-Key", "REF-102").send(payload).expect(200);
  assert.equal(await balance(), 9045000);
  const endpoint = "/" + l._id + "/payments/" + body.data._id;
  await http.patch(endpoint).send({ reason: "Transposition", paymentAmount: 54000 }).expect(200);
  await http.delete(endpoint).send({ reason: "Duplicate" }).expect(200);
  assert.equal(await balance(), 9000000);
  assert.equal((await S.getLoanActivities(l._id)).length, 2);
});
test("existing untagged payment without a Mongo id remains readable and unchanged", async () => {
  const result = await Loan.collection.insertOne({
    amount: 1000000,
    duration: 12,
    type: "Standard",
    rate: 0.24,
    status: "Ongoing",
    principalLeft: 800000,
    interestAmount: 20000,
    borrower: { id: new mongoose.Types.ObjectId(id), name: "Member" },
    initiatedBy: { id: admin._id, name: admin.fullName },
    date: date(-60),
    lastPaymentDate: date(-30),
    earliestDate: date(-60),
    latestDate: date(-60),
    payments: [
      {
        date: date(-30),
        amount: 220000,
        location: new mongoose.Types.ObjectId(cash),
        updatedBy: { id: admin._id, name: admin.fullName },
      },
    ],
  });
  const l = { _id: result.insertedId };
  const original = (await S.getLoanPayments(l._id))[0];
  assert.equal(original._id, undefined);
  await pay(l, 116000, "after-old");
  const applied = await S.getLoanById(l._id);
  assert.equal(applied.principalLeft, 700000);
  assert.equal(applied.payments[0]._id, undefined);
  assert.equal((await S.calculateStandardLoanLimit(id)).historyComplete, false);
});
test("overdue catch-up stops at classification and does not run a second time", async () => {
  const l = await old(800);
  const preview = await S.getBorrowingPosition(id);
  assert.equal((await user()).points, 810);
  assert.equal(await S.assessOverdueLoans(), 12);
  assert.equal(await S.assessOverdueLoans(), 0);
  assert.equal((await S.getLoans({ status: "Bad" })).length, 1);
  assert.equal((await S.getLoans({ status: "Overdue" })).length, 0);
  assert.equal((await user()).points, preview.points);
  assert.equal((await user()).paymentBehaviorBonus, 200000 - 12 * 121000);
  assert.equal((await Loan.findById(l._id)).status, "Ongoing");
});
test("negative points can earn an excess deposit reward without losing the deficit", async () => {
  await User.updateOne({ _id: id }, { $set: { points: -100 } });
  const l = await old();
  assert.equal(l.monthlyRate, 0.025);
  await pay(l, 1400000, "NEG");
  assert.equal((await user()).points, -60);
  assert.equal((await Deposit.findOne()).pointsBefore, -100);
});
test("changing location moves only the actual receipt across loan and savings postings", async () => {
  const l = await old();
  const p = await pay(l, 1300000, "move");
  const other = await CashLocation.create({ name: "Unit Trust", amount: 250 });
  await S.updateLoanPayment(
    l._id,
    p._id,
    { cashLocationId: String(other._id), reason: "Wrong source" },
    admin,
  );
  assert.equal(await balance(), 9000000);
  assert.equal((await CashLocation.findById(other._id)).amount, 1300250);
  assert.equal((await Deposit.findOne())._id, p.excessDeposit.id);
  assert.equal((await user()).permanentInvestment.amount, 4090000);
});
test("late legacy redemption uses one debit in the eligible month", async () => {
  const l = await Loan.create({
    amount: 1000000,
    duration: 12,
    type: "Standard",
    rate: 0.24,
    status: "Ongoing",
    principalLeft: 1000000,
    interestAmount: 0,
    borrower: { id, name: "Member" },
    initiatedBy: { id: admin._id, name: admin.fullName },
    date: date(-210),
    lastPaymentDate: date(-210),
    earliestDate: date(-210),
    latestDate: date(-210),
  });
  const p = await pay(l, 300000, "eligible");
  assert.ok(p.pointsSpent > 0);
  assert.equal((await user()).points, Math.round((900 - p.pointsSpent) * 1000) / 1000);
});
test("the approval calculator and correction path preserve allocations across dates and closures", async () => {
  const l = await old(190);
  const first = await pay(l, 100000, "old-A", date(-180));
  await pay(l, 1110000, "old-B", date(-10));
  const updated = await S.updateLoanPayment(
    l._id,
    first._id,
    { paymentDate: date(-1), reason: "Receipt date" },
    admin,
  );
  assert.equal(updated.payments[0].reference, "old-B");
  assert.equal(updated.payments[0].principalPaid, 1000000);
  assert.equal(updated.status, "Ended");
  assert.equal(updated.settlement.earlyPaymentBonus, 126000);
  assert.equal(updated.settlement.onTimeBonus, 252000);
  const again = await S.getLoanById(l._id);
  assert.equal(again.interestAmount, 210000);
  assert.equal((await user()).paymentBehaviorBonus, 578000);
});
test("correcting the time of a same-day excess receipt does not orphan its deposit", async () => {
  const l = await old(90);
  const first = await pay(l, 1250000, "timestamp", date(-2));
  await S.updateLoanPayment(
    l._id,
    first._id,
    { paymentDate: new Date(+date(-2) + 60000), reason: "Time" },
    admin,
  );
  await S.deleteLoanPayment(l._id, first._id, "Reversed", admin);
  assert.equal(await Deposit.countDocuments(), 0);
  assert.equal(await balance(), 9000000);
});
