// Place in services/loan-service/ alongside service.js. Read-only, inclusive EAT cutoff, payments through today.
// Pass preview.members (memberId, memberName, earnings) or omit earnings for
// interest alone. With no argument, list Standard borrowers active today.
import * as Loans from "./service.js";

function day(value) {
  const time = new Date(value).getTime();
  if (value == null || !Number.isFinite(time)) throw new RangeError("Invalid loan date");
  return Math.floor((time + 10800000) / 86400000);
}

// The legacy date utility compares local calendar fields. Preserve the EAT day.
function localDate(value) {
  const d = new Date(day(value) * 86400000);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12);
}

function money(value, label = "UGX") {
  if (!Number.isSafeInteger(value) || value < 0) throw Error("Invalid " + label);
  return value;
}

export async function getMembersUnclearedInterest(members, asOf = new Date()) {
  // Accept a calendar date or an instant, interpreted in East Africa Time.
  if (!(asOf instanceof Date) && (typeof asOf !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(asOf) ||
      !Number.isFinite(Date.parse(asOf)) ||
      new Date(asOf).toISOString().slice(0, 10) !== asOf))
    throw new RangeError("Expected a valid YYYY-MM-DD or Date");
  asOf = new Date(asOf);
  const cutoff = day(asOf);
  const cutoffDate = new Date(cutoff * 86400000).toISOString().slice(0, 10);
  const today = new Date();
  const through = day(today);
  if (cutoff > through) throw new RangeError("Cutoff cannot be in the future");
  const paymentsThrough = new Date(through * 86400000).toISOString().slice(0, 10);
  // Keep the December label specific to a November close reviewed in December.
  const excludedKey = cutoffDate.endsWith("-11-30") &&
    paymentsThrough.slice(0, 7) === cutoffDate.slice(0, 4) + "-12"
    ? "decemberInterestDeducted" : "postCutoffInterestDeducted";
  const rows = new Map();
  const balances = new Map();
  const seen = new Set();
  const id = value => {
    const key = String(value ?? "").trim().toLowerCase();
    if (!/^[a-f0-9]{24}$/.test(key)) throw Error("Invalid MongoDB ID: " + key);
    return key;
  };
  function add({ memberId, memberName, earnings }) {
    const key = id(memberId);
    if (rows.has(key)) throw Error("Duplicate member: " + key);
    const row = { memberId: key, memberName, asOf: cutoffDate, paymentsThrough,
      hasLaterPayments: false, grossUnclearedInterest: 0, interestCoveredByPoints: 0,
      currentUnclearedInterest: 0, [excludedKey]: 0,
      totalUnclearedInterest: 0, loans: [] };
    if (earnings !== undefined) row.grossDividend = money(earnings, "earnings for " + key);
    rows.set(key, row);
    return row;
  }
  if (members !== undefined) {
    if (!Array.isArray(members)) throw TypeError("Expected an array of members");
    members.forEach(add);
    if (!members.length) return [];
  }

  const perPage = 100;
  for (let page = 1; ; page++) {
    const batch = await Loans.getLoans({
      status: "Ongoing", type: "Standard",
      sort: { field: "_id", order: 1 },
      pagination: { page, perPage },
    });
    for (const loan of batch) {
      if (loan.status !== "Ongoing" || loan.type !== "Standard") continue;
      const memberId = id(loan.borrower?._id ?? loan.borrower?.id);
      if (members !== undefined && !rows.has(memberId)) continue;
      const loanId = id(loan._id);
      if (seen.has(loanId)) throw Error("Repeated loan during pagination: " + loanId);
      seen.add(loanId);
      const start = day(loan.date);
      if (start > through) continue;
      if (loan.loanSystem) throw Error("Legacy Standard loans required: " + loanId);
      const name = loan.borrower.fullName || loan.borrower.name || loan.borrower.displayName;
      const payments = loan.payments ?? [];
      const last = payments.length ? loan.lastPaymentDate : loan.date;
      if (day(last) > through || payments.some(p => day(p.date) > through))
        throw Error("Future payment on loan " + loanId);
      const hasLaterPayments = payments.length > 0 &&
        (day(last) > cutoff || payments.some(p => day(p.date) > cutoff));
      // Legacy receipts lack a complete interest/principal split. Flag any
      // potential capitalization instead of charging it a second time.
      const reviewCapitalization = hasLaterPayments && start <= cutoff;
      if (!Number.isFinite(loan.principalLeft) || loan.principalLeft < 0)
        throw Error("Invalid principal on loan " + loanId);
      // Dashboard convention: reuse the full current balance for each loan.
      // This report neither reserves nor redeems points.
      if (!balances.has(memberId)) {
        let balance = loan.borrower.points;
        if (balance == null) {
          const Users = await import("../user-service/service.js");
          balance = (await Users.getUserById(memberId))?.points;
        }
        if (balance == null || !Number.isFinite(Number(balance)) || Number(balance) < 0)
          throw Error("Missing or invalid points for member " + memberId);
        balances.set(memberId, Number(balance));
      }
      const points = balances.get(memberId);
      const record = { ...loan, payments, lastPaymentDate: loan.lastPaymentDate ?? last };
      function due(date) {
        const result = Loans.calculateCashInterestDueAmount(record, date, points);
        for (const n of [result.totalInterestDue, result.pointsInterestDue])
          if (!Number.isFinite(n) || n < 0) throw Error("Invalid interest for loan " + loanId);
        return result;
      }
      const { totalInterestDue: current, pointsInterestDue: covered } = due(today);
      const eligible = start > cutoff || hasLaterPayments || !current ? 0
        : cutoff === through ? current : Math.min(current, due(localDate(asOf)).totalInterestDue);
      const excluded = current - eligible;
      const row = rows.get(memberId) ?? add({ memberId, memberName: name });
      row.memberName ??= name;
      row.hasLaterPayments ||= hasLaterPayments;
      if (reviewCapitalization) row.reviewCapitalization = true;
      row.loans.push({ loanId, hasLaterPayments, reviewCapitalization,
        grossUnclearedInterest: current + covered, interestCoveredByPoints: covered,
        currentUnclearedInterest: current, [excludedKey]: excluded, unclearedInterest: eligible });
      row.grossUnclearedInterest += current + covered;
      row.currentUnclearedInterest += current;
      row.totalUnclearedInterest += eligible;
    }
    if (batch.length < perPage) break;
  }
  return [...rows.values()].map(row => {
    // Dashboard sums unrounded cash interest before displaying whole UGX.
    // Loan details retain precision. Derive differences from the displayed totals.
    for (const key of ["grossUnclearedInterest", "currentUnclearedInterest", "totalUnclearedInterest"])
      row[key] = money(Math.round(row[key]), key);
    row.interestCoveredByPoints = row.grossUnclearedInterest - row.currentUnclearedInterest;
    row[excludedKey] = row.currentUnclearedInterest - row.totalUnclearedInterest;
    if (row.grossDividend !== undefined) {
      row.proposedDeduction = Math.min(row.grossDividend, row.totalUnclearedInterest);
      row.netDividend = row.grossDividend - row.proposedDeduction;
      row.remainingInterest = row.totalUnclearedInterest - row.proposedDeduction;
    }
    return row;
  });
}
