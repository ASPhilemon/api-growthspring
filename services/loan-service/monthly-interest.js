import * as C from "./calculations.js";
import * as Legacy from "./legacy.js";
import config from "../../src/config/constants.js";

const { day, atDay, check, money } = C;
const { ONE_MONTH_DAYS: cycle, GRACE_PERIOD_DAYS: grace, MONTHLY_LENDING_RATE: rate,
  ONE_YEAR_MONTH_THRESHOLD: cashMonths, POINTS_VALUE_PER_UNIT: pointValue } = config;
const iso = (n) => new Date(n * 86400000).toISOString().slice(0, 10);

function dateIndex(value) {
  check(typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value), "Use YYYY-MM-DD.");
  const n = day(value);
  check(iso(n) === value, "Invalid date.");
  return n;
}

// Access the database only after validating the complete date range.
export function monthlyPeriod(start, end) {
  const first = dateIndex(start);
  const last = dateIndex(end);
  check(first <= last && last <= day(new Date()), "Select a valid period through today.");
  const months = [];
  for (let n = first; n <= last;) {
    const month = iso(n).slice(0, 7);
    const next = new Date(month + "-01T00:00:00Z");
    next.setUTCMonth(next.getUTCMonth() + 1);
    const through = Math.min(last, day(next) - 1);
    months.push({ month, from: iso(n), to: iso(through), legacy: 0, flat: 0, total: 0 });
    n = through + 1;
  }
  return months;
}

// Preserve the December 2026 statement calculation, including its fractional
// balances, proportional point coverage and rounding of the final cash due.
function amount(value, label) {
  check(Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER,
    "Missing or invalid " + label + ".");
  return value;
}

function statementTotal(loan, payments, points, asOf) {
  const paid = Math.round(amount(loan.interestAmount ??
    C.sum(payments, (p) => amount(p.interestPaid, "paid interest")), "paid interest"));
  if (loan.status === "Ended") return paid;
  const principal = amount(loan.principalLeft, "outstanding principal");
  const last = loan.lastPaymentDate ?? payments.at(-1)?.date ?? loan.date;
  const monthsAt = (endDate) => Legacy.calculateTotalMonthsDue({startDate: loan.date, endDate});
  const elapsed = monthsAt(asOf);
  const covered = monthsAt(last);
  const due = payments.length ? Math.max(0, elapsed - Math.max(1, covered)) : Math.max(1, elapsed);
  const gross = Math.max(0, principal * Math.pow(1 + rate, due) - principal);
  const pointMonthsAt = (calculationEndDate) =>
    Legacy.calculatePointMonthsAccrued({loanStartDate: loan.date, calculationEndDate});
  const eligible = Math.max(0, pointMonthsAt(asOf) - pointMonthsAt(last));
  const window = payments.length ? elapsed - covered : Math.max(1, elapsed);
  const offset = window > 0 ? Math.min(gross * (eligible / window), Math.max(0, points) * pointValue) : 0;
  return money(paid + Math.ceil(Math.max(0, gross - offset)), "lifetime interest");
}

// The 2026 getMonthlyLoanInterestChargedReport reconstructs weights over the
// loan's life FIRST. Applying the date filter before reconciliation would put
// the full lifetime amount into any partial statement.
function legacyCharges(loan, payments, end, points, asOf) {
  const target = statementTotal(loan, payments, points, asOf);
  const charges = [];
  let principal = amount(loan.amount, "loan amount");
  let outstanding = 0, pos = 0, weight = 0;
  const start = new Date(loan.date).getTime();
  for (let i = 0; ; i++) {
    const time = start + (i * cycle + (i ? grace + 1 : 0)) * 86400000;
    if (time > end) break;
    while (pos < payments.length && payments[pos].time < time) {
      const receipt = payments[pos++].amount;
      const interest = Math.min(receipt, outstanding);
      outstanding -= interest;
      principal = Math.max(0, principal - (receipt - interest));
    }
    if (i % 12 >= cashMonths || !principal) continue;
    const value = (principal + outstanding) * rate;
    outstanding += value;
    weight += value;
    charges.push({ day: day(time), value });
  }
  check(!target || weight > 0, "No charge dates to allocate recorded interest.");
  const factor = weight ? target / weight : 0;
  let left = target;
  for (const [i, charge] of charges.entries()) {
    charge.value = i === charges.length - 1 ? left : Math.min(left, Math.round(charge.value * factor));
    left -= charge.value;
  }
  return charges;
}

function calculateLoan(loan, rows, points, asOf) {
  const first = day(rows[0].from), last = day(rows.at(-1).to);
  check(loan.date != null && Number.isFinite(new Date(loan.date).getTime()), "Missing or invalid issue date.");
  const start = day(loan.date);
  if (start > last || start > day(asOf)) return;
  const flat = C.isFlat(loan);
  const payments = loan.payments ?? [];
  check(Array.isArray(payments), "Invalid payment list.");
  const ended = loan.status === "Ended";
  const paidOn = ended && (flat ? C.settlementPayment(loan)?.date :
    loan.lastPaymentDate ?? (payments.length ? Math.max(...payments.map((p) => new Date(p?.date).getTime())) : undefined));
  if (ended && paidOn && day(paidOn) < first) return;
  check(flat || !loan.loanSystem, "Unknown loan system.");
  if (!flat && ended && loan.lastPaymentDate == null && payments.length) {
    check(payments.every((p) => p?.date != null), "Missing payment date.");
  }
  check(!ended || paidOn, "Missing settlement date.");
  check(!ended || day(paidOn) >= start, "Settlement is earlier than approval.");
  const end = ended ? Math.min(+asOf, new Date(paidOn).getTime()) : +asOf;
  if (flat) {
    const through = (n) => ended && n >= day(paidOn) ? C.contractualInterest(loan)
      : C.calculateInterestCharged(loan, atDay(n));
    let prior = through(first - 1);
    return rows.map((row) => {
      const current = through(day(row.to));
      const value = money(current - prior);
      prior = current;
      return value;
    });
  }
  const receipts = payments.map((p) => {
    const time = new Date(p?.date).getTime();
    check(p?.date != null && Number.isFinite(time), "Missing or invalid payment date.");
    return { date: p.date, time, amount: amount(p.amount, "payment amount"), interestPaid: p.interestPaid };
  }).filter((p) => p.amount > 0 && p.time <= end).sort((a, b) => a.time - b.time);
  const amounts = rows.map(() => 0);
  let index = 0;
  for (const charge of legacyCharges(loan, receipts, end, points, asOf)) {
    if (charge.day < first || charge.day > last) continue;
    while (day(rows[index].to) < charge.day) index++;
    amounts[index] += charge.value;
  }
  return amounts;
}

export async function sumMonthlyInterest(months, loans, {points = new Map(), asOf = new Date()} = {}) {
  check(Number.isInteger(cycle) && cycle > 0 && Number.isInteger(grace) && grace >= 0 &&
    Number.isInteger(cashMonths) && cashMonths >= 1 && cashMonths <= 12 && rate >= 0 && pointValue > 0,
    "Check legacy interest settings.");
  const issues = [], carried = [];
  let reconstructed = 0;
  for await (const record of loans) {
    if (record.type !== "Standard" || !["Ongoing", "Ended"].includes(record.status)) continue;
    const loan = { ...record, date: record.date ?? record.earliestDate };
    const memberId = String(loan.borrower?._id ?? loan.borrower?.id ?? "");
    const key = C.isFlat(loan) ? "flat" : "legacy";
    const info = { id: String(loan._id), memberId, system: key };
    let amounts;
    try {
      amounts = calculateLoan(loan, months, points.get(memberId) ?? 0, asOf);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      issues.push({ ...info, reason: error.message });
      continue;
    }
    if (!amounts) continue;
    if (key === "legacy") reconstructed++;
    if (day(loan.date) < day(months[0].from)) {
      carried.push({ ...info, date: iso(day(loan.date)), total: C.sum(amounts, (x) => x) });
    }
    amounts.forEach((value, i) => {
      months[i][key] += value;
      months[i].total += value;
    });
  }
  const totals = {};
  for (const key of ["legacy", "flat", "total"]) totals[key] = money(C.sum(months, (r) => r[key]));
  return { months, totals, reconstructed, carried, issues, review: issues.map((s) => s.id) };
}
