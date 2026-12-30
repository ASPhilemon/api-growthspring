import { monthlyPeriod, sumMonthlyInterest } from "./monthly-interest.js";
import { Loan } from "./models.js";
import { User } from "../user-service/models.js";
import { rules, SYSTEM } from "./constants.js";
import { objectId } from "./schemas.js";
import * as C from "./calculations.js";
import * as Legacy from "./legacy.js";
const { day, plusDays, sum, check, isFlat } = C;

function period({ periodStart = new Date(0), periodEnd = new Date(), asOf = periodEnd }) {
  check(day(periodStart) <= day(periodEnd), "Invalid reporting period");
  return { periodStart, periodEnd, asOf };
}
function query(options = {}, cutoff = options.asOf ?? new Date()) {
  const filter = { status: { $in: ["Ongoing", "Ended"] }, date: { $lt: plusDays(cutoff, 1) } };
  if (options.userId) filter["borrower.id"] = objectId(options.userId);
  else if (options.memberIds) filter["borrower.id"] = { $in: options.memberIds.map(objectId) };
  if (options.type) {
    check(typeof options.type === "string", "Invalid report type");
    filter.type = options.type;
  }
  return Loan.find(filter).sort({ date: 1, _id: 1 }).lean().cursor();
}
function historical(l, date) {
  check(!l.loanSystem || isFlat(l), "Unsupported loan system");
  const payments = l.payments.filter((p) => day(p.date) <= day(date));
  if (isFlat(l)) {
    const loan = { ...l, payments, principalLeft: l.amount - sum(payments, (p) => p.principalPaid) };
    return { ...loan, status: C.calculateOutstandingDebt(loan) === 0 ? "Ended" : "Ongoing" };
  }
  // Current legacy balances are authoritative. Do not invent old allocations.
  if (payments.length === l.payments.length) return l;
  const last = payments.at(-1);
  const principalLeft = last ? last.balanceAfter : l.amount;
  check(Number.isFinite(principalLeft), "Historical principal unavailable for " + l._id);
  return {
    ...l,
    payments,
    principalLeft,
    status: principalLeft === 0 ? "Ended" : "Ongoing",
    lastPaymentDate: last?.date ?? l.date,
  };
}
function requireFlat(l) {
  check(
    l && isFlat(l) && l.date && ["Ongoing", "Ended"].includes(l.status),
    "Approved flat Standard loan required",
  );
}
// Rows are computed on demand. Each month spans 30 EAT days from approval.
// Revenue accrues over elapsed days. Settlement recognizes the residual immediately.
export function breakdown(loan, asOf = new Date()) {
  requireFlat(loan);
  const l = historical(loan, asOf);
  const days = rules(l.rulesVersion).monthDays;
  const elapsed = C.elapsed(l, asOf);
  const paid = Array(l.duration + 1).fill(0);
  for (const p of l.payments) for (const item of p.interest) paid[item.month] += item.amount;
  const rows = [];
  for (let month = 1; month <= l.duration; month++) {
    const offset = (month - 1) * days;
    const scheduled = C.monthInterest(l, month);
    const charged = l.status === "Ended" || month <= C.calculateLoanDuration(l, asOf) ? scheduled : 0;
    const earned =
      l.status === "Ended"
        ? scheduled
        : C.ratio(scheduled, Math.max(0, Math.min(days, elapsed - offset)), days);
    rows.push({
      month,
      from: plusDays(l.date, offset),
      through: plusDays(l.date, offset + days),
      scheduled,
      charged,
      earned,
      paid: paid[month],
      pending: Math.max(0, charged - paid[month]),
      outstanding: scheduled - paid[month],
      projected: scheduled - earned,
    });
  }
  return rows;
}
export async function getLoanInterestBreakdown(id, asOf) {
  return breakdown(await Loan.findById(objectId(id)).lean(), asOf);
}
export function statement(loan, asOf = new Date()) {
  requireFlat(loan);
  check(day(asOf) >= day(loan.date), "Loan had not started");
  const l = historical(loan, asOf);
  let principal = l.amount,
    interest = C.contractualInterest(l);
  const entries = [{ event: "Approval", date: l.date, principal, interest, pointsSpent: l.pointsSpent }];
  for (const p of l.payments) {
    principal -= p.principalPaid;
    interest -= C.interestPaid(p);
    entries.push({ event: "Payment", ...p, principal, interest, balance: principal + interest });
  }
  for (const penalty of l.penalties ?? [])
    if (day(penalty.date) <= day(asOf)) {
      const { basis, ...entry } = penalty;
      entries.push({ event: "Penalty", ...entry });
    }
  if (l.status === "Ended")
    entries.push({ event: "Settlement", date: C.settlementPayment(l).date, ...l.settlement });
  return {
    loanId: l._id,
    borrower: l.borrower,
    asOf,
    classification: C.calculateLoanStatus(l, asOf),
    principalLeft: principal,
    outstandingInterest: interest,
    balance: principal + interest,
    entries: entries.sort((a, b) => day(a.date) - day(b.date)),
  };
}
export async function getLoanStatement(id, asOf) {
  return statement(await Loan.findById(objectId(id)).lean(), asOf);
}

export function interestForPeriod(l, options) {
  const { periodStart, periodEnd, asOf } = period(options);
  const opening = breakdown(l, plusDays(periodStart, -1));
  const closing = breakdown(l, periodEnd);
  const collected = breakdown(l, asOf);
  const totals = {
    charged: 0,
    earned: 0,
    collected: 0,
    distributable: 0,
    unpaidContractual: 0,
    projected: 0,
  };
  for (const [i, end] of closing.entries()) {
    const start = opening[i],
      paid = collected[i].paid;
    totals.charged += end.charged - start.charged;
    totals.earned += end.earned - start.earned;
    totals.collected += end.paid - start.paid;
    // Paid money fills the earliest earned days of its allocated month first.
    totals.distributable += Math.min(paid, end.earned) - Math.min(paid, start.earned);
    totals.unpaidContractual += end.outstanding;
    totals.projected += end.projected;
  }
  return totals;
}
export async function getLoanInterestReport(options = {}) {
  const window = period(options);
  const totals = {
    charged: 0,
    earned: 0,
    collected: 0,
    distributable: 0,
    unpaidContractual: 0,
    projected: 0,
  };
  const rows = [],
    excluded = [];
  for await (const l of query(options, window.periodEnd)) {
    if (!isFlat(l)) {
      excluded.push(l._id);
      continue;
    }
    const values = interestForPeriod(l, window);
    for (const key of Object.keys(totals)) totals[key] += values[key];
    rows.push({ loanId: l._id, borrowerId: l.borrower.id, ...values });
  }
  return { ...window, totals, rows, excluded };
}
export async function getMonthlyLoanInterestReport({ periodStart, periodEnd, userId }, session = null) {
  const months = monthlyPeriod(periodStart, periodEnd);
  // Earlier approvals can still generate charges in this window. There is no
  // lower bound on issue date. Closed loans are checked against settlement.
  const before = { $lt: plusDays(periodEnd, 1) };
  const filter = {
    type: "Standard", status: { $in: ["Ongoing", "Ended"] },
    $or: [{ date: before }, { date: null, earliestDate: before }],
  };
  const id = userId ? objectId(userId) : null;
  if (id) filter.$and = [{ $or: [{ "borrower.id": id }, { "borrower._id": id }] }];
  const members = await User.find(id ? { _id: id } : {}).select("_id points").session(session).lean();
  const points = new Map(members.map((m) => [String(m._id), m.points ?? 0]));
  const loans = Loan.find(filter).sort({ date: 1, _id: 1 }).session(session).lean().cursor();
  return sumMonthlyInterest(months, loans, { points });
}

export async function getAggregatedLoanInterestByPeriod(options = {}) {
  const { periodStart, periodEnd } = period(options);
  let total = 0;
  for await (const l of query({ ...options, type: "Standard" }, periodEnd)) {
    if (isFlat(l)) total += interestForPeriod(l, options).earned;
    else {
      check(!l.loanSystem, "Unsupported historical loan");
      total += Legacy.accrued(l, periodEnd) - Legacy.accrued(l, plusDays(periodStart, -1));
    }
  }
  return total;
}
export async function getLoanPaymentsReport(options = {}) {
  const { periodStart, periodEnd } = period(options);
  const rows = [];
  for await (const l of query(options, periodEnd)) {
    for (const p of l.payments) {
      if (day(p.date) < day(periodStart) || day(p.date) > day(periodEnd)) continue;
      rows.push({
        ...p,
        loanId: l._id,
        borrower: l.borrower,
        interestPaid: isFlat(l) ? C.interestPaid(p) : (p.interestPaid ?? null),
        principalPaid: p.principalPaid ?? null,
        received: C.receipt(p),
      });
    }
  }
  return rows.sort((a, b) => day(a.date) - day(b.date));
}
export async function getMembersLoanPerformance(options = {}) {
  const members = new Map(),
    asOf = options.asOf ?? new Date();
  for await (const record of query(options, asOf)) {
    const l = historical(record, asOf);
    if (l.status !== "Ongoing") continue;
    const key = String(l.borrower.id);
    const row = members.get(key) ?? {
      memberId: key,
      memberName: l.borrower.name,
      numberOfLoans: 0,
      totalPrincipal: 0,
      paidPrincipal: 0,
      outstandingPrincipal: 0,
      outstandingInterest: 0,
    };
    row.numberOfLoans++;
    row.totalPrincipal += l.amount;
    row.outstandingPrincipal += l.principalLeft;
    row.paidPrincipal += l.amount - l.principalLeft;
    if (isFlat(l)) row.outstandingInterest += C.remainingInterest(l);
    else if (l.type === "Standard")
      row.outstandingInterest += Legacy.calculateCashInterestDueAmount({
        loan: l,
        dueDate: asOf,
        availablePoints: 0,
      }).gross;
    members.set(key, row);
  }
  return [...members.values()];
}
export async function getLoanPortfolioSummary(options = {}) {
  const members = await getMembersLoanPerformance(options);
  const totals = {};
  for (const key of [
    "numberOfLoans",
    "totalPrincipal",
    "paidPrincipal",
    "outstandingPrincipal",
    "outstandingInterest",
  ]) {
    totals[key] = sum(members, (m) => m[key]);
  }
  return { totals, members };
}
export async function getMemberLoanSummary(userId, asOf) {
  const { totals } = await getLoanPortfolioSummary({ userId, asOf });
  return { userId, ...totals };
}
export async function getLoanProjections(options = {}) {
  const asOf = options.asOf ?? new Date(),
    rows = [];
  for await (const record of query({ ...options, type: "Standard" }, asOf)) {
    if (record.loanSystem !== SYSTEM) continue;
    const l = historical(record, asOf);
    if (l.status === "Ended") continue;
    const dueDate = plusDays(l.date, C.maturityDays(l));
    if (options.periodStart && day(dueDate) < day(options.periodStart)) continue;
    if (options.periodEnd && day(dueDate) > day(options.periodEnd)) continue;
    rows.push({
      loanId: l._id,
      borrowerId: l.borrower.id,
      dueDate,
      pastMaturity: day(asOf) > day(dueDate),
      principal: l.principalLeft,
      interest: C.remainingInterest(l),
      expectedPayment: C.calculateOutstandingDebt(l),
      remainingEarnings: sum(breakdown(l, asOf), (row) => row.projected),
    });
  }
  return rows.sort((a, b) => a.dueDate - b.dueDate);
}
