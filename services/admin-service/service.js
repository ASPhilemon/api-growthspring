import { ClubFundAnnualTransaction } from "./models.js";
import { Loan } from "../loan-service/models.js";

// util
import * as Errors from "../../utils/error-util.js";
import * as DB from "../../utils/db-util.js";
import * as Validator from "../../utils/validator-util.js";

//import * as Schemas from "./schemas.js";

// cash location service (used to resolve account name during transformation)
import * as CashLocationService from "../cash-location-service/service.js";

// financial analytics util (used for standings bucketing)
import {
  ACCOUNT_BALANCE_RANGES,
  categorizeAmounts,
} from "../../utils/financial-analytics-util.js";

/**
 * Create a new club fund transaction record.
 * New records should include `account` (cash-location ObjectId).
 */
export async function addClubFundAnnualTransaction(tx) {
  // expected tx fields:
  // { transaction_type, name, amount, reason, date, account? }
  //Validator.schema(Schemas.addClubFundAnnualTransaction, tx);

  // basic safety (optional—validation should already cover most)
  if (!tx?.transaction_type)
    throw new Errors.BadRequestError("transaction_type is required");
  if (!tx?.name) throw new Errors.BadRequestError("name is required");
  if (!Number.isFinite(Number(tx?.amount)) || Number(tx.amount) < 0) {
    throw new Errors.BadRequestError("amount must be a non-negative number");
  }
  if (!tx?.reason) throw new Errors.BadRequestError("reason is required");
  if (!tx?.date) throw new Errors.BadRequestError("date is required");

  // if account provided, ensure it exists (so FE can resolve it)
  if (tx.account) {
    // relies on cash-location service throwing NotFoundError if not found
    await CashLocationService.getCashLocationById(tx.account);
  }

  const created = await DB.query(
    ClubFundAnnualTransaction.create({
      transaction_type: tx.transaction_type,
      name: tx.name,
      amount: Number(tx.amount),
      reason: tx.reason,
      date: tx.date,
      account: tx.account || undefined,
    })
  );

  return created;
}

/**
 * Fetch all club fund transactions (raw list).
 */
export async function getClubFundAnnualTransactions() {
  return await DB.query(ClubFundAnnualTransaction.find().sort({ date: 1 }));
}

export async function toAnnualSummariesForFrontend(transactions = null) {
  const items = Array.isArray(transactions)
    ? transactions
    : await getClubFundAnnualTransactions();

  const accountIds = Array.from(
    new Set(
      items
        .map((t) => t?.account)
        .filter(Boolean)
        .map((id) => String(id))
    )
  );

  const accountNameById = {};
  if (accountIds.length) {
    const resolved = await Promise.all(
      accountIds.map(async (id) => {
        try {
          const cashLoc = await CashLocationService.getCashLocationById(id);
          return [id, cashLoc?.name || "Unavailable"];
        } catch {
          return [id, "Unavailable"];
        }
      })
    );
    resolved.forEach(([id, name]) => {
      accountNameById[id] = name;
    });
  }

  const out = {};
  for (const t of items) {
    const d = new Date(t?.date);
    const year = !Number.isNaN(d.getTime()) ? String(d.getFullYear()) : "Unknown";

    if (!out[year]) out[year] = { records: [] };

    const accountName = t?.account
      ? accountNameById[String(t.account)] || "Unavailable"
      : "Unavailable";
    const isExpense =
      String(t?.transaction_type || "").toLowerCase() === "expense";

    out[year].records.push({
      date: t?.date,
      name: String(t?.name || ""),
      reason: String(t?.reason || ""),
      amount: Number(t?.amount || 0),
      account: accountName,
      isOutflow: isExpense,
    });
  }

  const yearsSorted = Object.keys(out)
    .filter((y) => /^\d{4}$/.test(y))
    .sort((a, b) => Number(a) - Number(b));

  const nonNumericYears = Object.keys(out)
    .filter((y) => !/^\d{4}$/.test(y))
    .sort();
  const ordered = {};

  [...yearsSorted, ...nonNumericYears].forEach((y) => {
    ordered[y] = out[y];
    ordered[y].records.sort((a, b) => {
      const da = new Date(a.date).getTime();
      const db = new Date(b.date).getTime();
      if (Number.isNaN(da) && Number.isNaN(db)) return 0;
      if (Number.isNaN(da)) return 1;
      if (Number.isNaN(db)) return -1;
      return da - db;
    });
  });
  return ordered;
}
/**
 * Coerces a value into a finite number (or 0).
 * @param {unknown} v
 * @returns {number}
 */
function toFiniteNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Stable month key generator using UTC to avoid server locale/timezone drift.
 * @param {unknown} dateValue
 * @returns {{ monthKey: string|null, date: Date|null }}
 */
function toUtcMonthKey(dateValue) {
  const d = new Date(dateValue);
  if (Number.isNaN(d.getTime())) return { monthKey: null, date: null };
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return { monthKey: `${y}-${m}`, date: d };
}

/* ========================================================================== */
/* Loan standings + activity analytics                                         */
/* ========================================================================== */

import { User as UserModelForLoanAnalytics } from "../user-service/models.js";
import * as LoansServiceManagerForAnalytics from "../loan-service/service.js";

/**
 * Extract borrower id/name robustly across common shapes:
 * - borrower: { id, name }
 * - borrower: { _id, fullName }
 * - borrower: ObjectId/string
 * - borrowerId / borrowerName fallbacks
 *
 * @param {object} record
 * @param {number} idx
 * @returns {{ memberId: string, memberName: string }}
 */
function extractBorrower(record, idx) {
  const borrower = record?.borrower;

  const rawId =
    borrower?._id ??
    borrower?.id ??
    record?.borrowerId ??
    record?.memberId ??
    borrower;

  const rawName =
    borrower?.fullName ??
    borrower?.name ??
    record?.borrowerName ??
    record?.memberName ??
    record?.name;

  const memberId =
    rawId !== undefined && rawId !== null && String(rawId).trim() !== ""
      ? String(rawId)
      : `unknown:${idx}`;

  const memberName =
    rawName !== undefined && rawName !== null && String(rawName).trim() !== ""
      ? String(rawName)
      : "Unknown";

  return { memberId, memberName };
}

/**
 * Returns a valid Date or null.
 *
 * @param {unknown} value
 * @returns {Date|null}
 */
function toValidDate(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Adds calendar months to a date.
 *
 * @param {Date} date
 * @param {number} months
 * @returns {Date}
 */
function addMonths(date, months) {
  const d = new Date(date);
  d.setMonth(d.getMonth() + Number(months || 0));
  return d;
}

/**
 * Returns start of day.
 *
 * @param {Date} date
 * @returns {Date}
 */
function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * Returns end of day.
 *
 * @param {Date} date
 * @returns {Date}
 */
function endOfDay(date) {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
}

/**
 * Returns the start of a month.
 *
 * @param {Date} date
 * @returns {Date}
 */
function startOfMonth(date) {
  return new Date(date.getFullYear(), date.getMonth(), 1, 0, 0, 0, 0);
}

/**
 * Returns the end of a month.
 *
 * @param {Date} date
 * @returns {Date}
 */
function endOfMonth(date) {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0, 23, 59, 59, 999);
}

/**
 * Stable YYYY-MM month key.
 *
 * @param {Date} date
 * @returns {string}
 */
function localMonthKey(date) {
  const d = new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

/**
 * Builds the latest N calendar month windows, including the month of asOfDate.
 *
 * Example if asOfDate is 2026-06-03 and count is 12:
 * 2025-07, 2025-08, ... 2026-06
 *
 * @param {Date} asOfDate
 * @param {number} count
 * @returns {Array<{ monthKey: string, start: Date, end: Date }>}
 */
function buildRecentMonthWindows(asOfDate, count = 12) {
  const asOf = new Date(asOfDate);
  const currentMonthStart = startOfMonth(asOf);

  const months = [];

  for (let i = count - 1; i >= 0; i--) {
    const monthStart = addMonths(currentMonthStart, -i);
    const naturalMonthEnd = endOfMonth(monthStart);

    months.push({
      monthKey: localMonthKey(monthStart),
      start: monthStart,
      end: naturalMonthEnd > asOf ? endOfDay(asOf) : naturalMonthEnd,
    });
  }

  return months;
}

/**
 * Builds a map of members from User records.
 *
 * @param {Array<object>} users
 * @returns {{
 *   memberInfoMap: Record<string, string>,
 *   memberIds: string[],
 *   usersById: Record<string, object>
 * }}
 */
function buildMemberLookup(users = []) {
  const memberInfoMap = {};
  const usersById = {};

  const safeUsers = Array.isArray(users) ? users : [];

  safeUsers.forEach((user, idx) => {
    const id =
      user?._id !== undefined && user?._id !== null
        ? String(user._id)
        : `unknownUser:${idx}`;

    const name =
      user?.fullName !== undefined &&
      user?.fullName !== null &&
      String(user.fullName).trim() !== ""
        ? String(user.fullName)
        : "Unknown";

    memberInfoMap[id] = name;
    usersById[id] = user;
  });

  return {
    memberInfoMap,
    memberIds: Object.keys(memberInfoMap),
    usersById,
  };
}

/**
 * Estimates the current interest attached to a loan.
 *
 * Priority:
 * 1. Recorded interestAmount
 * 2. Existing interestAccrued, if any
 * 3. Current unpaid interest for ongoing standard loans, calculated through loan-service
 *
 * @param {object} loan
 * @param {Date} asOfDate
 * @param {Record<string, object>} usersById
 * @returns {number}
 */
function getLoanInterestForStanding(loan, asOfDate, usersById = {}) {
  const recordedInterest = toFiniteNumber(loan?.interestAmount);
  const storedAccruedInterest = toFiniteNumber(loan?.interestAccrued);

  let currentUnpaidInterest = 0;

  try {
    const { memberId } = extractBorrower(loan, 0);
    const borrower = usersById[String(memberId)];
    const borrowerPoints = toFiniteNumber(borrower?.points);

    if (loan?.status === "Ongoing" && loan?.type === "Standard") {
      const interestInfo =
        LoansServiceManagerForAnalytics.calculateCashInterestDueAmount(
          loan,
          asOfDate,
          borrowerPoints
        );

      currentUnpaidInterest = toFiniteNumber(interestInfo?.totalInterestDue);
    }
  } catch {
    currentUnpaidInterest = 0;
  }

  return Math.max(
    0,
    recordedInterest + storedAccruedInterest + currentUnpaidInterest
  );
}

/**
 * Gets total loan exposure for standings:
 * loan principal amount + interest.
 *
 * @param {object} loan
 * @param {Date} asOfDate
 * @param {Record<string, object>} usersById
 * @returns {number}
 */
function getLoanAmountWithInterest(loan, asOfDate, usersById = {}) {
  const amount = toFiniteNumber(loan?.amount);
  const interest = getLoanInterestForStanding(loan, asOfDate, usersById);

  return amount + interest;
}

/**
 * Generates loan amount standings based on total loans plus interest.
 *
 * @param {Array<object>} loanRecords
 * @param {Array<object>} users
 * @param {{ asOfDate?: Date }} opts
 * @returns {{
 *   standings: any,
 *   memberTotals: Array<{ id: string, name: string, total: number }>
 * }}
 */
export function generateLoanAmountStandings(
  loanRecords = [],
  users = [],
  opts = {}
) {
  const asOfDate = opts?.asOfDate ? new Date(opts.asOfDate) : new Date();
  const { memberInfoMap, memberIds, usersById } = buildMemberLookup(users);

  const totalsById = {};

  memberIds.forEach((id) => {
    totalsById[id] = 0;
  });

  const safeLoans = Array.isArray(loanRecords) ? loanRecords : [];

  safeLoans.forEach((loan, idx) => {
    const { memberId, memberName } = extractBorrower(loan, idx);

    if (!Object.prototype.hasOwnProperty.call(totalsById, memberId)) {
      totalsById[memberId] = 0;
    }

    if (!memberInfoMap[memberId]) {
      memberInfoMap[memberId] = memberName;
    }

    totalsById[memberId] += getLoanAmountWithInterest(
      loan,
      asOfDate,
      usersById
    );
  });

  const memberTotals = Object.keys(totalsById)
    .map((id) => ({
      id,
      name: memberInfoMap[id] || "Unknown",
      total: Math.round(toFiniteNumber(totalsById[id])),
    }))
    .sort((a, b) => {
      if (b.total !== a.total) return b.total - a.total;

      const nameCompare = a.name.localeCompare(b.name);
      if (nameCompare !== 0) return nameCompare;

      return a.id.localeCompare(b.id);
    });

  const standings = categorizeAmounts(totalsById, ACCOUNT_BALANCE_RANGES);

  return {
    standings,
    memberTotals,
  };
}

/**
 * Calculates how many loans each member took in the last 12 months,
 * including members with 0 loans.
 *
 * @param {Array<object>} loanRecords
 * @param {Array<object>} users
 * @param {{ asOfDate?: Date }} opts
 * @returns {{
 *   windowStart: Date,
 *   windowEnd: Date,
 *   categories: Array<{ loans: string, count: number }>,
 *   memberLoanCounts: Array<{ id: string, name: string, count: number }>
 * }}
 */
export function calculateBorrowingFrequencyLast12Months(
  loanRecords = [],
  users = [],
  opts = {}
) {
  const asOfDate = opts?.asOfDate ? endOfDay(new Date(opts.asOfDate)) : endOfDay(new Date());
  const windowStart = startOfDay(addMonths(asOfDate, -12));
  const windowEnd = asOfDate;

  const { memberInfoMap, memberIds } = buildMemberLookup(users);
  const countsById = {};

  memberIds.forEach((id) => {
    countsById[id] = 0;
  });

  const safeLoans = Array.isArray(loanRecords) ? loanRecords : [];

  safeLoans.forEach((loan, idx) => {
    const loanDate = toValidDate(loan?.date || loan?.earliestDate);
    if (!loanDate) return;

    if (loanDate < windowStart || loanDate > windowEnd) return;

    const { memberId, memberName } = extractBorrower(loan, idx);

    if (!Object.prototype.hasOwnProperty.call(countsById, memberId)) {
      countsById[memberId] = 0;
    }

    if (!memberInfoMap[memberId]) {
      memberInfoMap[memberId] = memberName;
    }

    countsById[memberId] += 1;
  });

  const maxLoans = Math.max(0, ...Object.values(countsById).map(toFiniteNumber));

  const categories = [];

  for (let count = 0; count <= maxLoans; count++) {
    const membersInCategory = Object.values(countsById).filter(
      (value) => toFiniteNumber(value) === count
    ).length;

    categories.push({
      loans: count === 1 ? "1 loan" : `${count} loans`,
      count: membersInCategory,
    });
  }

  const memberLoanCounts = Object.keys(countsById)
    .map((id) => ({
      id,
      name: memberInfoMap[id] || "Unknown",
      count: toFiniteNumber(countsById[id]),
    }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;

      const nameCompare = a.name.localeCompare(b.name);
      if (nameCompare !== 0) return nameCompare;

      return a.id.localeCompare(b.id);
    });

  return {
    windowStart,
    windowEnd,
    categories,
    memberLoanCounts,
  };
}

/**
 * Determines the active period of a loan.
 *
 * @param {object} loan
 * @param {Date} asOfDate
 * @returns {{ start: Date|null, end: Date|null }}
 */
function getLoanActivePeriod(loan, asOfDate) {
  const start = toValidDate(loan?.date || loan?.earliestDate);

  if (!start) {
    return { start: null, end: null };
  }

  const endedDate = toValidDate(loan?.lastPaymentDate);

  const end =
    loan?.status === "Ended" && endedDate
      ? endedDate
      : asOfDate;

  return {
    start,
    end,
  };
}

/**
 * Checks whether a loan overlaps a given month window.
 *
 * @param {object} loan
 * @param {{ start: Date, end: Date }} monthWindow
 * @param {Date} asOfDate
 * @returns {boolean}
 */
function loanOverlapsMonth(loan, monthWindow, asOfDate) {
  const { start, end } = getLoanActivePeriod(loan, asOfDate);

  if (!start || !end) return false;

  return start <= monthWindow.end && end >= monthWindow.start;
}

/**
 * Calculates how many months out of the last 12 each member had a running loan.
 *
 * A member is active in a month if at least one loan overlaps that month.
 * Members with 0 running-loan months are included.
 *
 * @param {Array<object>} loanRecords
 * @param {Array<object>} users
 * @param {{ asOfDate?: Date }} opts
 * @returns {{
 *   monthsCovered: string[],
 *   categories: Array<{ activity: string, count: number }>,
 *   memberRunningLoanMonths: Array<{ id: string, name: string, months: number, monthKeys: string[] }>
 * }}
 */
export function calculateRunningLoanMonthActivityLast12Months(
  loanRecords = [],
  users = [],
  opts = {}
) {
  const asOfDate = opts?.asOfDate ? endOfDay(new Date(opts.asOfDate)) : endOfDay(new Date());
  const monthWindows = buildRecentMonthWindows(asOfDate, 12);

  const { memberInfoMap, memberIds } = buildMemberLookup(users);

  const activeMonthsByMember = new Map();

  memberIds.forEach((id) => {
    activeMonthsByMember.set(id, new Set());
  });

  const safeLoans = Array.isArray(loanRecords) ? loanRecords : [];

  safeLoans.forEach((loan, idx) => {
    const { memberId, memberName } = extractBorrower(loan, idx);

    if (!activeMonthsByMember.has(memberId)) {
      activeMonthsByMember.set(memberId, new Set());
    }

    if (!memberInfoMap[memberId]) {
      memberInfoMap[memberId] = memberName;
    }

    monthWindows.forEach((monthWindow) => {
      if (loanOverlapsMonth(loan, monthWindow, asOfDate)) {
        activeMonthsByMember.get(memberId).add(monthWindow.monthKey);
      }
    });
  });

  const categories = [];

  for (let months = 12; months >= 0; months--) {
    let count = 0;

    for (const monthSet of activeMonthsByMember.values()) {
      if ((monthSet?.size || 0) === months) {
        count += 1;
      }
    }

    categories.push({
      activity: `${months} out of 12 months`,
      count,
    });
  }

  const memberRunningLoanMonths = Array.from(activeMonthsByMember.entries())
    .map(([id, monthSet]) => ({
      id,
      name: memberInfoMap[id] || "Unknown",
      months: monthSet.size,
      monthKeys: Array.from(monthSet).sort(),
    }))
    .sort((a, b) => {
      if (b.months !== a.months) return b.months - a.months;

      const nameCompare = a.name.localeCompare(b.name);
      if (nameCompare !== 0) return nameCompare;

      return a.id.localeCompare(b.id);
    });

  return {
    monthsCovered: monthWindows.map((m) => m.monthKey),
    categories,
    memberRunningLoanMonths,
  };
}

/**
 * Returns the agreed end date of a loan based on loan.date + loan.duration months.
 *
 * @param {object} loan
 * @returns {Date|null}
 */
function getLoanAgreedEndDate(loan) {
  const loanStart = toValidDate(loan?.date || loan?.earliestDate);
  const durationMonths = toFiniteNumber(loan?.duration);

  if (!loanStart || durationMonths <= 0) return null;

  return addMonths(loanStart, durationMonths);
}

/**
 * Returns the date used to evaluate repayment behavior.
 *
 * - Ended loans use lastPaymentDate.
 * - Ongoing loans use asOfDate.
 *
 * @param {object} loan
 * @param {Date} asOfDate
 * @returns {Date|null}
 */
function getLoanRepaymentCheckDate(loan, asOfDate) {
  if (loan?.status === "Ended") {
    return toValidDate(loan?.lastPaymentDate) || toValidDate(loan?.date);
  }

  return asOfDate;
}

/**
 * Calculates excess months beyond agreed duration.
 *
 * 0 means within agreed timeframe.
 *
 * @param {object} loan
 * @param {Date} asOfDate
 * @returns {number|null}
 */
function calculateLoanExcessMonths(loan, asOfDate) {
  const agreedEndDate = getLoanAgreedEndDate(loan);
  const checkDate = getLoanRepaymentCheckDate(loan, asOfDate);

  if (!agreedEndDate || !checkDate) return null;

  if (checkDate <= agreedEndDate) return 0;

  const msPerDay = 24 * 60 * 60 * 1000;
  const daysLate = Math.max(
    0,
    (startOfDay(checkDate).getTime() - startOfDay(agreedEndDate).getTime()) /
      msPerDay
  );

  return Math.ceil(daysLate / 30);
}

/**
 * Converts excess months into the requested repayment timing bucket.
 *
 * @param {number|null} excessMonths
 * @returns {string}
 */
function getRepaymentTimingBucket(excessMonths) {
  if (excessMonths === null || excessMonths === undefined) {
    return "Unknown";
  }

  if (excessMonths <= 0) {
    return "Within agreed timeframe";
  }

  if (excessMonths > 12) {
    return "Over 12 excess months";
  }

  return `Within ${excessMonths} excess month${excessMonths === 1 ? "" : "s"}`;
}

/**
 * Creates the ordered repayment timing labels.
 *
 * @param {boolean} includeUnknown
 * @returns {string[]}
 */
function getRepaymentTimingLabels(includeUnknown = true) {
  const labels = ["Within agreed timeframe"];

  for (let i = 1; i <= 12; i++) {
    labels.push(`Within ${i} excess month${i === 1 ? "" : "s"}`);
  }

  labels.push("Over 12 excess months");

  if (includeUnknown) {
    labels.push("Unknown");
  }

  return labels;
}

/**
 * Counts loans by repayment timing bucket.
 *
 * @param {Array<object>} loanRecords
 * @param {{ asOfDate?: Date }} opts
 * @returns {Array<{ bucket: string, count: number }>}
 */
export function calculateLoanRepaymentTimingTable(
  loanRecords = [],
  opts = {}
) {
  const asOfDate = opts?.asOfDate ? endOfDay(new Date(opts.asOfDate)) : endOfDay(new Date());

  const counts = {};

  getRepaymentTimingLabels(true).forEach((label) => {
    counts[label] = 0;
  });

  const safeLoans = Array.isArray(loanRecords) ? loanRecords : [];

  safeLoans.forEach((loan) => {
    const excessMonths = calculateLoanExcessMonths(loan, asOfDate);
    const bucket = getRepaymentTimingBucket(excessMonths);

    counts[bucket] = (counts[bucket] || 0) + 1;
  });

  return getRepaymentTimingLabels(true)
    .filter((label) => counts[label] > 0 || label !== "Unknown")
    .map((label) => ({
      bucket: label,
      count: counts[label] || 0,
    }));
}

/**
 * Converts a percentage to the requested behavior bucket.
 *
 * @param {number} pct
 * @returns {string}
 */
function getOnTimePercentageBucket(pct) {
  const percentage = Math.max(0, Math.min(100, toFiniteNumber(pct)));

  if (percentage === 100) return "100%";
  if (percentage >= 90) return "90-99%";
  if (percentage >= 80) return "80-89%";
  if (percentage >= 70) return "70-79%";
  if (percentage >= 60) return "60-69%";
  if (percentage >= 50) return "50-59%";
  if (percentage >= 40) return "40-49%";
  if (percentage >= 30) return "30-39%";
  if (percentage >= 20) return "20-29%";
  if (percentage >= 10) return "10-19%";
  if (percentage > 0) return "1-9%";

  return "0%";
}

/**
 * Ordered percentage behavior labels.
 *
 * @param {boolean} includeNoLoans
 * @returns {string[]}
 */
function getOnTimePercentageLabels(includeNoLoans = false) {
  const labels = [
    "100%",
    "90-99%",
    "80-89%",
    "70-79%",
    "60-69%",
    "50-59%",
    "40-49%",
    "30-39%",
    "20-29%",
    "10-19%",
    "1-9%",
    "0%",
  ];

  if (includeNoLoans) {
    labels.push("No loans");
  }

  return labels;
}

/**
 * Analyzes members by percentage of loans that are on time.
 *
 * A loan is on time if excessMonths === 0.
 * Ongoing loans still within their agreed duration count as on time.
 *
 * Members with no loans are returned separately as "No loans".
 *
 * @param {Array<object>} loanRecords
 * @param {Array<object>} users
 * @param {{ asOfDate?: Date, includeNoLoans?: boolean }} opts
 * @returns {{
 *   categories: Array<{ bucket: string, count: number }>,
 *   memberBehavior: Array<{
 *     id: string,
 *     name: string,
 *     totalLoans: number,
 *     onTimeLoans: number,
 *     onTimePercentage: number,
 *     bucket: string
 *   }>
 * }}
 */
export function calculateMemberRepaymentBehaviorByOnTimePercentage(
  loanRecords = [],
  users = [],
  opts = {}
) {
  const asOfDate = opts?.asOfDate ? endOfDay(new Date(opts.asOfDate)) : endOfDay(new Date());
  const includeNoLoans = opts?.includeNoLoans === true;

  const { memberInfoMap, memberIds } = buildMemberLookup(users);

  const statsById = {};

  memberIds.forEach((id) => {
    statsById[id] = {
      totalLoans: 0,
      onTimeLoans: 0,
    };
  });

  const safeLoans = Array.isArray(loanRecords) ? loanRecords : [];

  safeLoans.forEach((loan, idx) => {
    const { memberId, memberName } = extractBorrower(loan, idx);

    if (!statsById[memberId]) {
      statsById[memberId] = {
        totalLoans: 0,
        onTimeLoans: 0,
      };
    }

    if (!memberInfoMap[memberId]) {
      memberInfoMap[memberId] = memberName;
    }

    const excessMonths = calculateLoanExcessMonths(loan, asOfDate);
    const isOnTime = excessMonths === 0;

    statsById[memberId].totalLoans += 1;
    if (isOnTime) {
      statsById[memberId].onTimeLoans += 1;
    }
  });

  const counts = {};

  getOnTimePercentageLabels(includeNoLoans).forEach((label) => {
    counts[label] = 0;
  });

  const memberBehavior = Object.keys(statsById).map((id) => {
    const totalLoans = statsById[id].totalLoans;
    const onTimeLoans = statsById[id].onTimeLoans;

    let onTimePercentage = 0;
    let bucket = "No loans";

    if (totalLoans > 0) {
      onTimePercentage = (onTimeLoans / totalLoans) * 100;
      bucket = getOnTimePercentageBucket(onTimePercentage);
    }

    if (totalLoans > 0 || includeNoLoans) {
      counts[bucket] = (counts[bucket] || 0) + 1;
    }

    return {
      id,
      name: memberInfoMap[id] || "Unknown",
      totalLoans,
      onTimeLoans,
      onTimePercentage: Number(onTimePercentage.toFixed(2)),
      bucket,
    };
  });

  const categories = getOnTimePercentageLabels(includeNoLoans)
    .filter((label) => includeNoLoans || label !== "No loans")
    .map((label) => ({
      bucket: label,
      count: counts[label] || 0,
    }));

  memberBehavior.sort((a, b) => {
    if (b.onTimePercentage !== a.onTimePercentage) {
      return b.onTimePercentage - a.onTimePercentage;
    }

    if (b.totalLoans !== a.totalLoans) {
      return b.totalLoans - a.totalLoans;
    }

    const nameCompare = a.name.localeCompare(b.name);
    if (nameCompare !== 0) return nameCompare;

    return a.id.localeCompare(b.id);
  });

  return {
    categories,
    memberBehavior,
  };
}

/* ========================================================================== */
/* Paste-friendly console logger                                               */
/* ========================================================================== */

/**
 * Runs all loan analytics and logs:
 * 1) Loan amount standings based on loan amount + interest
 * 2) Borrowing frequency in the last 12 months
 * 3) Running-loan month activity in the last 12 months
 * 4) Repayment timing by loan count
 * 5) Member repayment behavior by on-time percentage
 *
 * @param {{
 *   asOfDate?: Date|string,
 *   onlyActiveMembers?: boolean,
 *   includeNoLoansInRepaymentBehavior?: boolean
 * }=} opts
 * @returns {Promise<{
 *   loanAmountStandings: any,
 *   borrowingFrequencyLast12Months: any,
 *   runningLoanMonthActivityLast12Months: any,
 *   loanRepaymentTiming: any,
 *   memberRepaymentBehavior: any
 * }>}
 */
export async function demoLoanAnalyticsLogging(opts = {}) {
  const asOfDate = opts?.asOfDate ? endOfDay(new Date(opts.asOfDate)) : endOfDay(new Date());
  const onlyActiveMembers = opts?.onlyActiveMembers === true;
  const includeNoLoansInRepaymentBehavior =
    opts?.includeNoLoansInRepaymentBehavior === true;

  const sampleLoans = [
    {
      _id: "l1",
      borrower: { id: "u1", name: "Amina" },
      amount: 250000,
      interestAmount: 20000,
      date: "2025-07-15",
      duration: 3,
      status: "Ended",
      lastPaymentDate: "2025-10-10",
      type: "Standard",
      principalLeft: 0,
      payments: [],
    },
    {
      _id: "l2",
      borrower: { id: "u2", name: "Brian" },
      amount: 500000,
      interestAmount: 60000,
      date: "2025-08-10",
      duration: 3,
      status: "Ended",
      lastPaymentDate: "2026-01-10",
      type: "Standard",
      principalLeft: 0,
      payments: [],
    },
    {
      _id: "l3",
      borrower: { id: "u1", name: "Amina" },
      amount: 100000,
      interestAmount: 0,
      date: "2026-02-01",
      duration: 6,
      status: "Ongoing",
      lastPaymentDate: "2026-02-01",
      type: "Standard",
      principalLeft: 100000,
      payments: [],
    },
  ];

  const sampleUsers = [
    {
      _id: "u1",
      fullName: "Amina",
      isActive: true,
      points: 0,
      permanentInvestment: {
        amount: 300000,
        units: 0,
        unitsDate: new Date("2025-01-01"),
      },
    },
    {
      _id: "u2",
      fullName: "Brian",
      isActive: true,
      points: 0,
      permanentInvestment: {
        amount: 500000,
        units: 0,
        unitsDate: new Date("2025-01-01"),
      },
    },
    {
      _id: "u3",
      fullName: "Chao",
      isActive: true,
      points: 0,
      permanentInvestment: {
        amount: 100000,
        units: 0,
        unitsDate: new Date("2025-01-01"),
      },
    },
  ];

  let loanRecords;
  let userRecords;

  try {
    loanRecords = await DB.query(
      Loan.find({
        status: { $in: ["Ongoing", "Ended"] },
      })
        .sort({ date: 1 })
        .lean()
    );

    if (!Array.isArray(loanRecords)) {
      loanRecords = sampleLoans;
    }
  } catch {
    loanRecords = sampleLoans;
  }

  try {
    userRecords = await DB.query(
      UserModelForLoanAnalytics.find(onlyActiveMembers ? { isActive: true } : {})
        .select({
          _id: 1,
          fullName: 1,
          isActive: 1,
          points: 1,
          permanentInvestment: 1,
        })
        .lean()
    );

    if (!Array.isArray(userRecords)) {
      userRecords = sampleUsers;
    }
  } catch {
    userRecords = sampleUsers;
  }

  const loanAmountStandings = generateLoanAmountStandings(
    loanRecords,
    userRecords,
    { asOfDate }
  );

  const borrowingFrequencyLast12Months =
    calculateBorrowingFrequencyLast12Months(
      loanRecords,
      userRecords,
      { asOfDate }
    );

  const runningLoanMonthActivityLast12Months =
    calculateRunningLoanMonthActivityLast12Months(
      loanRecords,
      userRecords,
      { asOfDate }
    );

  const loanRepaymentTiming = calculateLoanRepaymentTimingTable(
    loanRecords,
    { asOfDate }
  );

  const memberRepaymentBehavior =
    calculateMemberRepaymentBehaviorByOnTimePercentage(
      loanRecords,
      userRecords,
      {
        asOfDate,
        includeNoLoans: includeNoLoansInRepaymentBehavior,
      }
    );

  const block = (title, obj) => {
    console.log("\n" + "=".repeat(80));
    console.log(title);
    console.log("-".repeat(80));
    console.log(JSON.stringify(obj, null, 2));
  };

  const table = (title, rows, cols) => {
    const safeRows = Array.isArray(rows) ? rows : [];

    console.log("\n" + "-".repeat(80));
    console.log(title);
    console.log("-".repeat(80));

    const widths = cols.map((col) =>
      Math.max(
        col.length,
        ...safeRows.map((row) => String(row[col] ?? "").length)
      )
    );

    const line = (vals) =>
      vals
        .map((val, i) => String(val ?? "").padEnd(widths[i], " "))
        .join(" | ");

    console.log(line(cols));
    console.log(widths.map((width) => "-".repeat(width)).join("-+-"));

    safeRows.forEach((row) => {
      console.log(line(cols.map((col) => row[col])));
    });
  };

  console.log("\n" + "#".repeat(80));
  console.log("LOAN ANALYTICS OUTPUT");
  console.log("#".repeat(80));

  table(
    "1) Loan amount standings — loan amount + interest",
    loanAmountStandings.memberTotals.map((row) => ({
      id: row.id,
      name: row.name,
      total: row.total,
    })),
    ["id", "name", "total"]
  );

  block("1b) Loan amount account standings", {
    standings: loanAmountStandings.standings,
  });

  table(
    "2) Borrowing frequency — number of loans taken in the last 12 months",
    borrowingFrequencyLast12Months.categories,
    ["loans", "count"]
  );

  table(
    "3) Running-loan month activity — active loan months in the last 12 months",
    runningLoanMonthActivityLast12Months.categories,
    ["activity", "count"]
  );

  table(
    "4) Repayment timing by loan count",
    loanRepaymentTiming,
    ["bucket", "count"]
  );

  table(
    "5) Member repayment behavior — percentage of loans on time",
    memberRepaymentBehavior.categories,
    ["bucket", "count"]
  );

  console.log("\n" + "#".repeat(80));
  console.log("END");
  console.log("#".repeat(80) + "\n");

  return {
    loanAmountStandings,
    borrowingFrequencyLast12Months,
    runningLoanMonthActivityLast12Months,
    loanRepaymentTiming,
    memberRepaymentBehavior,
  };
}

/* ========================================================================== */
/* Deposit standings + activity analytics                                     */
/* ========================================================================== */

import { Deposit } from "../deposit-service/models.js";
import { User } from "../user-service/models.js";

/**
 * Extracts depositor id/name robustly for the Deposit schema:
 * - depositor: { _id, fullName }
 *
 * Falls back gracefully if badly-shaped data arrives.
 *
 * @param {object} record
 * @param {number} idx
 * @returns {{ memberId: string, memberName: string }}
 */
function extractDepositor(record, idx) {
  const depositor = record?.depositor;

  const rawId =
    depositor?._id ??
    record?.depositorId ??
    record?.memberId ??
    depositor;

  const rawName =
    depositor?.fullName ??
    record?.depositorName ??
    record?.memberName ??
    record?.name;

  const memberId =
    rawId !== undefined && rawId !== null && String(rawId).trim() !== ""
      ? String(rawId)
      : `unknown:${idx}`;

  const memberName =
    rawName !== undefined && rawName !== null && String(rawName).trim() !== ""
      ? String(rawName)
      : "Unknown";

  return { memberId, memberName };
}

/**
 * Aggregates total deposit amounts and monthly activity by depositor.
 *
 * If depositRecords is not provided, it fetches deposits from DB.
 * Optional date range supported:
 * - range.start is inclusive
 * - range.endExclusive is exclusive
 *
 * @param {Array<object>|null} depositRecords
 * @param {{ start?: Date, endExclusive?: Date }=} range
 * @returns {Promise<{
 *   memberDepositTotalsById: Record<string, number>,
 *   memberInfoMap: Record<string, string>,
 *   memberMonthlyActivity: Map<string, Set<string>>,
 *   allUniqueMonths: string[]
 * }>}
 */
export async function aggregateDepositRecordData(
  depositRecords = null,
  range = undefined
) {
  const records = Array.isArray(depositRecords)
    ? depositRecords
    : await (async () => {
        const query = {};

        if (range?.start || range?.endExclusive) {
          query.date = {};
          if (range?.start) query.date.$gte = range.start;
          if (range?.endExclusive) query.date.$lt = range.endExclusive;
        }

        return await DB.query(
          Deposit.find(query)
            .sort({ date: 1 })
            .lean()
        );
      })();

  const memberDepositTotalsById = {};
  const memberInfoMap = {};
  const memberMonthlyActivity = new Map();
  const allUniqueMonthsSet = new Set();

  const safeRecords = Array.isArray(records) ? records : [];

  safeRecords.forEach((record, idx) => {
    const { memberId, memberName } = extractDepositor(record, idx);
    const amount = toFiniteNumber(record?.amount);

    if (!Object.prototype.hasOwnProperty.call(memberDepositTotalsById, memberId)) {
      memberDepositTotalsById[memberId] = 0;
    }

    memberDepositTotalsById[memberId] += amount;

    if (!memberInfoMap[memberId]) {
      memberInfoMap[memberId] = memberName;
    }

    const { monthKey } = toUtcMonthKey(record?.date);

    if (monthKey) {
      if (!memberMonthlyActivity.has(memberId)) {
        memberMonthlyActivity.set(memberId, new Set());
      }

      memberMonthlyActivity.get(memberId).add(monthKey);
      allUniqueMonthsSet.add(monthKey);
    }
  });

  return {
    memberDepositTotalsById,
    memberInfoMap,
    memberMonthlyActivity,
    allUniqueMonths: Array.from(allUniqueMonthsSet).sort(),
  };
}

/**
 * Formats member deposit totals into a stable, sorted table array.
 *
 * @param {Record<string, number>} memberDepositTotalsById
 * @param {Record<string, string>} memberInfoMap
 * @returns {Array<{ id: string, name: string, total: number }>}
 */
export function formatMemberDepositTotals(
  memberDepositTotalsById = {},
  memberInfoMap = {}
) {
  const rows = Object.keys(memberDepositTotalsById).map((memberId) => ({
    id: String(memberId),
    name: String(memberInfoMap?.[memberId] ?? "Unknown"),
    total: toFiniteNumber(memberDepositTotalsById[memberId]),
  }));

  rows.sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total;

    const nameCompare = a.name.localeCompare(b.name);
    if (nameCompare !== 0) return nameCompare;

    return a.id.localeCompare(b.id);
  });

  return rows;
}

/**
 * Calculates how frequently members deposited across the covered months.
 *
 * Example result:
 * - 5 out of 5 months: 8 members
 * - 3 out of 5 months: 4 members
 *
 * @param {Map<string, Set<string>>|Array<object>|null} memberMonthlyActivityOrDepositRecords
 * @param {string[]=} allUniqueMonths
 * @param {Record<string, number>=} memberDepositTotalsById
 * @returns {Promise<{
 *   totalMonthsCovered: number,
 *   uniqueMonths: string[],
 *   categories: Array<{ activity: string, count: number }>
 * }>}
 */
export async function calculateDepositActivityFrequency(
  memberMonthlyActivityOrDepositRecords = null,
  allUniqueMonths = null,
  memberDepositTotalsById = null
) {
  if (
    Array.isArray(memberMonthlyActivityOrDepositRecords) ||
    memberMonthlyActivityOrDepositRecords === null
  ) {
    const agg = await aggregateDepositRecordData(
      Array.isArray(memberMonthlyActivityOrDepositRecords)
        ? memberMonthlyActivityOrDepositRecords
        : null
    );

    return calculateDepositActivityFrequency(
      agg.memberMonthlyActivity,
      agg.allUniqueMonths,
      agg.memberDepositTotalsById
    );
  }

  const memberMonthlyActivity =
    memberMonthlyActivityOrDepositRecords instanceof Map
      ? memberMonthlyActivityOrDepositRecords
      : new Map();

  const uniqueMonths = Array.isArray(allUniqueMonths)
    ? [...allUniqueMonths].sort()
    : [];

  const totalMonthsCovered = uniqueMonths.length;

  const totalsById =
    memberDepositTotalsById && typeof memberDepositTotalsById === "object"
      ? memberDepositTotalsById
      : {};

  const activityCountsByMembers = {};

  for (let i = 0; i <= totalMonthsCovered; i++) {
    activityCountsByMembers[i] = 0;
  }

  for (const memberId of Object.keys(totalsById)) {
    const activeMonthsForMember =
      memberMonthlyActivity.get(memberId)?.size || 0;

    activityCountsByMembers[activeMonthsForMember] =
      (activityCountsByMembers[activeMonthsForMember] || 0) + 1;
  }

  const categories = Object.keys(activityCountsByMembers)
    .map((key) => Number(key))
    .sort((a, b) => b - a)
    .filter((numMonths) => activityCountsByMembers[numMonths] > 0)
    .map((numMonths) => ({
      activity: `${numMonths} out of ${totalMonthsCovered} months`,
      count: activityCountsByMembers[numMonths],
    }));

  return {
    totalMonthsCovered,
    uniqueMonths,
    categories,
  };
}

/**
 * Generates deposit account standings.
 *
 * This uses deposit sums within the provided records/range.
 *
 * @param {Array<object>|null} depositRecords
 * @param {{ start?: Date, endExclusive?: Date }=} range
 * @returns {Promise<{
 *   standings: any,
 *   memberTotals: Array<{ id: string, name: string, total: number }>,
 *   activityFrequency: {
 *     totalMonthsCovered: number,
 *     uniqueMonths: string[],
 *     categories: Array<{ activity: string, count: number }>
 *   }
 * }>}
 */
export async function generateDepositAccountStandings(
  depositRecords = null,
  range = undefined
) {
  const {
    memberDepositTotalsById,
    memberInfoMap,
    memberMonthlyActivity,
    allUniqueMonths,
  } = await aggregateDepositRecordData(depositRecords, range);

  const memberTotals = formatMemberDepositTotals(
    memberDepositTotalsById,
    memberInfoMap
  );

  const standings = categorizeAmounts(
    memberDepositTotalsById,
    ACCOUNT_BALANCE_RANGES
  );

  const activityFrequency = await calculateDepositActivityFrequency(
    memberMonthlyActivity,
    allUniqueMonths,
    memberDepositTotalsById
  );

  return {
    standings,
    memberTotals,
    activityFrequency,
  };
}

/**
 * Generates worth standings based on current permanent savings.
 *
 * This is similar to deposit account standings, but instead of summing deposits,
 * it uses user.permanentInvestment.amount.
 *
 * @param {Array<object>|null} users
 * @param {{ onlyActive?: boolean }=} opts
 * @returns {Promise<{
 *   standings: any,
 *   memberTotals: Array<{ id: string, name: string, total: number }>
 * }>}
 */
export async function generateWorthStandings(users = null, opts = {}) {
  const onlyActive = opts?.onlyActive === true;

  const records = Array.isArray(users)
    ? users
    : await DB.query(
        User.find(onlyActive ? { isActive: true } : {})
          .select({
            _id: 1,
            fullName: 1,
            permanentInvestment: 1,
            isActive: 1,
          })
          .lean()
      );

  const worthTotalsById = {};
  const memberTotals = [];

  const safeRecords = Array.isArray(records) ? records : [];

  safeRecords.forEach((user, idx) => {
    const id =
      user?._id !== undefined && user?._id !== null
        ? String(user._id)
        : `unknown:${idx}`;

    const name =
      user?.fullName !== undefined &&
      user?.fullName !== null &&
      String(user.fullName).trim() !== ""
        ? String(user.fullName)
        : "Unknown";

    const total = toFiniteNumber(user?.permanentInvestment?.amount);

    worthTotalsById[id] = total;

    memberTotals.push({
      id,
      name,
      total,
    });
  });

  memberTotals.sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total;

    const nameCompare = a.name.localeCompare(b.name);
    if (nameCompare !== 0) return nameCompare;

    return a.id.localeCompare(b.id);
  });

  const standings = categorizeAmounts(worthTotalsById, ACCOUNT_BALANCE_RANGES);

  return {
    standings,
    memberTotals,
  };
}

/* ========================================================================== */
/* Paste-friendly console logger                                               */
/* ========================================================================== */

/**
 * Runs deposit analytics and logs ONLY:
 * 1) member deposit totals table
 * 2) deposit frequency activity
 * 3) deposit account standings
 * 4) worth standings based on permanent savings
 *
 * @param {{ start?: Date, endExclusive?: Date }=} range
 * @param {{ onlyActiveMembers?: boolean }=} opts
 * @returns {Promise<{
 *   memberDepositTotals: Array<{ id: string, name: string, total: number }>,
 *   depositActivityFrequency: any,
 *   depositAccountStandings: any,
 *   worthStandings: any
 * }>}
 */
export async function demoDepositAnalyticsLogging(range = undefined, opts = {}) {
  const onlyActiveMembers = opts?.onlyActiveMembers === true;

  const sampleDeposits = [
    {
      _id: "d1",
      depositor: { _id: "u1", fullName: "Amina" },
      date: "2025-01-15",
      amount: 250000,
      type: "Permanent",
      source: "Savings",
      cashLocation: { _id: "c1", name: "Main Cash" },
      balanceBefore: 0,
      pointsBefore: 0,
    },
    {
      _id: "d2",
      depositor: { _id: "u2", fullName: "Brian" },
      date: "2025-02-10",
      amount: "500000",
      type: "Temporary",
      source: "Profits",
      cashLocation: { _id: "c1", name: "Main Cash" },
      balanceBefore: 0,
      pointsBefore: 0,
    },
    {
      _id: "d3",
      depositor: { _id: "u1", fullName: "Amina" },
      date: "invalid-date",
      amount: 100000,
      type: "Permanent",
      source: "Interest",
      cashLocation: { _id: "c2", name: "Branch Cash" },
      balanceBefore: 0,
      pointsBefore: 0,
    },
  ];

  const sampleUsers = [
    {
      _id: "u1",
      fullName: "Amina",
      isActive: true,
      permanentInvestment: {
        amount: 350000,
        units: 0,
        unitsDate: new Date("2025-01-01"),
      },
    },
    {
      _id: "u2",
      fullName: "Brian",
      isActive: true,
      permanentInvestment: {
        amount: 500000,
        units: 0,
        unitsDate: new Date("2025-01-01"),
      },
    },
  ];

  let depositRecords;
  let userRecords;

  try {
    const query = {};

    if (range?.start || range?.endExclusive) {
      query.date = {};
      if (range?.start) query.date.$gte = range.start;
      if (range?.endExclusive) query.date.$lt = range.endExclusive;
    }

    depositRecords = await DB.query(
      Deposit.find(query)
        .sort({ date: 1 })
        .lean()
    );

    if (!Array.isArray(depositRecords)) {
      depositRecords = sampleDeposits;
    }
  } catch {
    depositRecords = sampleDeposits;
  }

  try {
    userRecords = await DB.query(
      User.find(onlyActiveMembers ? { isActive: true } : {})
        .select({
          _id: 1,
          fullName: 1,
          permanentInvestment: 1,
          isActive: 1,
        })
        .lean()
    );

    if (!Array.isArray(userRecords)) {
      userRecords = sampleUsers;
    }
  } catch {
    userRecords = sampleUsers;
  }

  const depositAgg = await aggregateDepositRecordData(depositRecords);

  const memberDepositTotals = formatMemberDepositTotals(
    depositAgg.memberDepositTotalsById,
    depositAgg.memberInfoMap
  );

  const depositActivityFrequency = await calculateDepositActivityFrequency(
    depositAgg.memberMonthlyActivity,
    depositAgg.allUniqueMonths,
    depositAgg.memberDepositTotalsById
  );

  const depositAccountStandings = await generateDepositAccountStandings(
    depositRecords
  );

  const worthStandings = await generateWorthStandings(userRecords, {
    onlyActive: onlyActiveMembers,
  });

  const block = (title, obj) => {
    console.log("\n" + "=".repeat(80));
    console.log(title);
    console.log("-".repeat(80));
    console.log(JSON.stringify(obj, null, 2));
  };

  const table = (title, rows, cols) => {
    const safeRows = Array.isArray(rows) ? rows : [];

    console.log("\n" + "-".repeat(80));
    console.log(title);
    console.log("-".repeat(80));

    const widths = cols.map((col) =>
      Math.max(
        col.length,
        ...safeRows.map((row) => String(row[col] ?? "").length)
      )
    );

    const line = (vals) =>
      vals
        .map((val, i) => String(val ?? "").padEnd(widths[i], " "))
        .join(" | ");

    console.log(line(cols));
    console.log(widths.map((width) => "-".repeat(width)).join("-+-"));

    safeRows.forEach((row) => {
      console.log(line(cols.map((col) => row[col])));
    });
  };

  console.log("\n" + "#".repeat(80));
  console.log("DEPOSIT ANALYTICS OUTPUT");
  console.log("#".repeat(80));

  table(
    "1) Member deposit totals",
    memberDepositTotals.map((row) => ({
      id: row.id,
      name: row.name,
      total: row.total,
    })),
    ["id", "name", "total"]
  );

  block("2) Deposit frequency activity", depositActivityFrequency);

  block("3) Deposit account standings", {
    standings: depositAccountStandings.standings,
  });

  block("4) Worth standings", {
    standings: worthStandings.standings,
    memberTotals: worthStandings.memberTotals,
  });

  console.log("\n" + "#".repeat(80));
  console.log("END");
  console.log("#".repeat(80) + "\n");

  return {
    memberDepositTotals,
    depositActivityFrequency,
    depositAccountStandings,
    worthStandings,
  };
}

/**
 * Optional helper to build an inclusive UTC range.
 *
 * Example for 1 Jan 2025 .. 30 Nov 2025 inclusive:
 *   const range = makeInclusiveUtcRange(2025, 0, 1, 2025, 10, 30);
 *   await demoDepositAnalyticsLogging(range);
 *
 * @param {number} y1
 * @param {number} m1 - 0-based month, Jan = 0
 * @param {number} d1
 * @param {number} y2
 * @param {number} m2 - 0-based month, Nov = 10
 * @param {number} d2
 * @returns {{ start: Date, endExclusive: Date }}
 */
export function makeInclusiveUtcRange(y1, m1, d1, y2, m2, d2) {
  const start = new Date(Date.UTC(y1, m1, d1));
  const endExclusive = new Date(Date.UTC(y2, m2, d2 + 1));

  return {
    start,
    endExclusive,
  };
}

/* ========================================================================== */
/* Savings-to-loans utilization analytics                                     */
/* ========================================================================== */

/**
 * Builds the last N month-end checkpoints, including the month of asOfDate.
 *
 * Example if asOfDate is 2026-06-03:
 * 2025-07, 2025-08, ... 2026-06
 *
 * For the current month, the checkpoint is asOfDate, not the natural month-end,
 * because the future month-end is not yet known.
 *
 * @param {Date|string} asOfDate
 * @param {number} count
 * @returns {Array<{ month: string, monthStart: Date, monthEnd: Date }>}
 */
function buildLastMonthEndCheckpoints(asOfDate = new Date(), count = 12) {
  const asOf = endOfDay(new Date(asOfDate));

  const currentMonthStart = new Date(
    asOf.getFullYear(),
    asOf.getMonth(),
    1,
    0,
    0,
    0,
    0
  );

  const months = [];

  for (let i = count - 1; i >= 0; i--) {
    const monthStart = addMonths(currentMonthStart, -i);
    const naturalMonthEnd = endOfMonth(monthStart);

    months.push({
      month: localMonthKey(monthStart),
      monthStart,
      monthEnd: naturalMonthEnd > asOf ? asOf : naturalMonthEnd,
    });
  }

  return months;
}

/**
 * Gets the current total permanent savings from users.
 *
 * Current permanent savings is stored as:
 * user.permanentInvestment.amount
 *
 * @param {Array<object>} users
 * @returns {number}
 */
function getCurrentTotalPermanentSavings(users = []) {
  return (Array.isArray(users) ? users : []).reduce((sum, user) => {
    return sum + toFiniteNumber(user?.permanentInvestment?.amount);
  }, 0);
}

/**
 * Gets total permanent deposits for a specific calendar month.
 *
 * This is used while walking backwards:
 *
 * previous month end savings =
 * current month end savings - permanent deposits made during current month.
 *
 * @param {Array<object>} deposits
 * @param {Date} monthStart
 * @param {Date} monthEnd
 * @returns {number}
 */
function getPermanentDepositsForMonth(deposits = [], monthStart, monthEnd) {
  return (Array.isArray(deposits) ? deposits : []).reduce((sum, deposit) => {
    const depositDate = toValidDate(deposit?.date);
    if (!depositDate) return sum;

    if (depositDate < monthStart || depositDate > monthEnd) return sum;

    const type = String(deposit?.type || "").trim().toLowerCase();

    // Count only permanent savings deposits.
    if (type !== "permanent") return sum;

    return sum + toFiniteNumber(deposit?.amount);
  }, 0);
}

/**
 * Reconstructs end-of-month total permanent savings by walking backwards
 * from the current actual permanent savings total.
 *
 * Logic:
 *
 * current month savings =
 *   sum of all members' permanentInvestment.amount
 *
 * previous month savings =
 *   current month savings - permanent deposits made during current month
 *
 * month before that =
 *   previous month savings - permanent deposits made during previous month
 *
 * and so on.
 *
 * Example:
 * If current month is June:
 *
 * June savings =
 *   current permanentInvestment.amount total
 *
 * May savings =
 *   June savings - June permanent deposits
 *
 * April savings =
 *   May savings - May permanent deposits
 *
 * March savings =
 *   April savings - April permanent deposits
 *
 * @param {Array<object>} users
 * @param {Array<object>} deposits
 * @param {Array<{ month: string, monthStart: Date, monthEnd: Date }>} monthCheckpoints
 * @param {{ debug?: boolean }=} opts
 * @returns {Map<string, number>}
 */
function buildMonthlyTotalSavingsMap(
  users = [],
  deposits = [],
  monthCheckpoints = [],
  opts = {}
) {
  const savingsByMonth = new Map();
  const debug = opts?.debug === true;

  let savingsAtEndOfCurrentStep = getCurrentTotalPermanentSavings(users);

  // Walk backwards from the latest month to the earliest month.
  for (let i = monthCheckpoints.length - 1; i >= 0; i--) {
    const currentMonth = monthCheckpoints[i];

    const roundedSavingsAtEndOfMonth = Math.max(
      0,
      Math.round(savingsAtEndOfCurrentStep)
    );

    // First record this month's end/as-of savings.
    savingsByMonth.set(currentMonth.month, roundedSavingsAtEndOfMonth);

    // Then subtract deposits made during this month to reconstruct
    // the previous month's end savings.
    const depositsMadeDuringCurrentMonth = getPermanentDepositsForMonth(
      deposits,
      currentMonth.monthStart,
      currentMonth.monthEnd
    );

    if (debug) {
      console.log({
        month: currentMonth.month,
        savingsAtEndOfMonth: roundedSavingsAtEndOfMonth,
        depositsMadeDuringCurrentMonth: Math.round(depositsMadeDuringCurrentMonth),
        previousMonthSavingsWillBecome: Math.max(
          0,
          Math.round(savingsAtEndOfCurrentStep - depositsMadeDuringCurrentMonth)
        ),
      });
    }

    savingsAtEndOfCurrentStep -= depositsMadeDuringCurrentMonth;
  }

  return savingsByMonth;
}

/**
 * Returns the principal unpaid for a loan as of a given date.
 *
 * Current/asOf month:
 * - If the loan is ongoing and monthEnd is in the same month as asOfDate,
 *   current principalLeft is the best available value.
 *
 * Historical months:
 * - Reconstructs as amount - payments made up to the month end.
 * - This is an estimate because loan payments do not store a principal/interest split.
 *
 * @param {object} loan
 * @param {Date} monthEnd
 * @param {Date} asOfDate
 * @returns {number}
 */
function estimateLoanPrincipalUnpaidAsOf(loan, monthEnd, asOfDate) {
  const loanStart = toValidDate(loan?.date || loan?.earliestDate);
  if (!loanStart || loanStart > monthEnd) return 0;

  const endedDate = toValidDate(loan?.lastPaymentDate);

  if (loan?.status === "Ended" && endedDate && endedDate <= monthEnd) {
    return 0;
  }

  const isCurrentCheckpoint =
    monthEnd.getFullYear() === asOfDate.getFullYear() &&
    monthEnd.getMonth() === asOfDate.getMonth();

  if (loan?.status === "Ongoing" && isCurrentCheckpoint) {
    return Math.max(0, toFiniteNumber(loan?.principalLeft));
  }

  const originalPrincipal = toFiniteNumber(loan?.amount);

  const paymentsUpToMonthEnd = (Array.isArray(loan?.payments) ? loan.payments : [])
    .filter((payment) => {
      const paymentDate = toValidDate(payment?.date);
      return paymentDate && paymentDate <= monthEnd;
    })
    .reduce((sum, payment) => {
      return sum + toFiniteNumber(payment?.amount);
    }, 0);

  return Math.max(0, originalPrincipal - paymentsUpToMonthEnd);
}

/**
 * Gets total unpaid loan principal as of the end/as-of point of a month.
 *
 * @param {Array<object>} loans
 * @param {Date} monthEnd
 * @param {Date} asOfDate
 * @returns {number}
 */
function getTotalUnpaidLoanPrincipalAsOf(loans = [], monthEnd, asOfDate) {
  return (Array.isArray(loans) ? loans : []).reduce((sum, loan) => {
    if (loan?.status === "Pending Approval" || loan?.status === "Cancelled") {
      return sum;
    }

    return sum + estimateLoanPrincipalUnpaidAsOf(loan, monthEnd, asOfDate);
  }, 0);
}

/**
 * Generates month-end savings-to-loans utilization rows for the last 12 months.
 *
 * Columns:
 * - Month
 * - Total savings
 * - Total loans, unpaid principal
 * - % utilized
 *
 * Total savings reconstruction:
 * - Current month savings is the current sum of all permanentInvestment.amount.
 * - Previous month savings is current month savings less current month permanent deposits.
 * - The month before that is previous month savings less previous month permanent deposits.
 *
 * @param {{
 *   asOfDate?: Date|string,
 *   onlyActiveMembers?: boolean,
 *   debugSavingsWalkback?: boolean
 * }=} opts
 * @returns {Promise<Array<{
 *   month: string,
 *   totalSavings: number,
 *   totalLoansUnpaidPrincipal: number,
 *   percentUtilized: number
 * }>>}
 */
export async function generateSavingsLoanUtilizationLast12Months(opts = {}) {
  const asOfDate = opts?.asOfDate
    ? endOfDay(new Date(opts.asOfDate))
    : endOfDay(new Date());

  const onlyActiveMembers = opts?.onlyActiveMembers === true;
  const debugSavingsWalkback = opts?.debugSavingsWalkback === true;

  const monthCheckpoints = buildLastMonthEndCheckpoints(asOfDate, 12);

  const firstMonthStart = monthCheckpoints[0]?.monthStart;
  const lastMonthEnd = monthCheckpoints[monthCheckpoints.length - 1]?.monthEnd;

  const sampleUsers = [
    {
      _id: "u1",
      fullName: "Amina",
      isActive: true,
      permanentInvestment: {
        amount: 700000,
        units: 0,
        unitsDate: new Date("2025-01-01"),
      },
    },
    {
      _id: "u2",
      fullName: "Brian",
      isActive: true,
      permanentInvestment: {
        amount: 500000,
        units: 0,
        unitsDate: new Date("2025-01-01"),
      },
    },
  ];

  const sampleDeposits = [
    {
      depositor: { _id: "u1", fullName: "Amina" },
      date: "2026-05-10",
      amount: 100000,
      type: "Permanent",
    },
    {
      depositor: { _id: "u2", fullName: "Brian" },
      date: "2026-06-01",
      amount: 50000,
      type: "Permanent",
    },
  ];

  const sampleLoans = [
    {
      _id: "l1",
      borrower: { id: "u1", name: "Amina" },
      amount: 300000,
      date: "2026-02-01",
      duration: 6,
      status: "Ongoing",
      principalLeft: 200000,
      payments: [
        { date: "2026-03-01", amount: 50000 },
        { date: "2026-04-01", amount: 50000 },
      ],
    },
  ];

  let users;
  let deposits;
  let loans;

  try {
    users = await DB.query(
      User.find(onlyActiveMembers ? { isActive: true } : {})
        .select({
          _id: 1,
          fullName: 1,
          isActive: 1,
          permanentInvestment: 1,
        })
        .lean()
    );

    if (!Array.isArray(users)) users = sampleUsers;
  } catch {
    users = sampleUsers;
  }

  try {
    const depositQuery = {
      type: "Permanent",
    };

    if (firstMonthStart || lastMonthEnd) {
      depositQuery.date = {};

      if (firstMonthStart) {
        depositQuery.date.$gte = firstMonthStart;
      }

      if (lastMonthEnd) {
        depositQuery.date.$lte = lastMonthEnd;
      }
    }

    deposits = await DB.query(
      Deposit.find(depositQuery)
        .sort({ date: 1 })
        .lean()
    );

    if (!Array.isArray(deposits)) deposits = sampleDeposits;
  } catch {
    deposits = sampleDeposits;
  }

  try {
    loans = await DB.query(
      Loan.find({
        status: { $in: ["Ongoing", "Ended"] },
        date: { $lte: lastMonthEnd || asOfDate },
      })
        .sort({ date: 1 })
        .lean()
    );

    if (!Array.isArray(loans)) loans = sampleLoans;
  } catch {
    loans = sampleLoans;
  }

  const savingsByMonth = buildMonthlyTotalSavingsMap(
    users,
    deposits,
    monthCheckpoints,
    { debug: debugSavingsWalkback }
  );

  const rows = monthCheckpoints.map((checkpoint) => {
    const totalSavings = Math.round(
      toFiniteNumber(savingsByMonth.get(checkpoint.month))
    );

    const totalLoansUnpaidPrincipal = Math.round(
      getTotalUnpaidLoanPrincipalAsOf(
        loans,
        checkpoint.monthEnd,
        asOfDate
      )
    );

    const percentUtilized =
      totalSavings > 0
        ? Number(((totalLoansUnpaidPrincipal / totalSavings) * 100).toFixed(2))
        : 0;

    return {
      month: checkpoint.month,
      totalSavings,
      totalLoansUnpaidPrincipal,
      percentUtilized,
    };
  });

  return rows;
}

/**
 * Logs the savings-to-loans utilization table.
 *
 * @param {{
 *   asOfDate?: Date|string,
 *   onlyActiveMembers?: boolean,
 *   debugSavingsWalkback?: boolean
 * }=} opts
 * @returns {Promise<Array<{
 *   month: string,
 *   totalSavings: number,
 *   totalLoansUnpaidPrincipal: number,
 *   percentUtilized: number
 * }>>}
 */
export async function demoSavingsLoanUtilizationLogging(opts = {}) {
  const rows = await generateSavingsLoanUtilizationLast12Months(opts);

  const table = (title, tableRows, cols) => {
    const safeRows = Array.isArray(tableRows) ? tableRows : [];

    console.log("\n" + "-".repeat(100));
    console.log(title);
    console.log("-".repeat(100));

    const widths = cols.map((col) =>
      Math.max(
        col.length,
        ...safeRows.map((row) => String(row[col] ?? "").length)
      )
    );

    const line = (vals) =>
      vals
        .map((val, i) => String(val ?? "").padEnd(widths[i], " "))
        .join(" | ");

    console.log(line(cols));
    console.log(widths.map((width) => "-".repeat(width)).join("-+-"));

    safeRows.forEach((row) => {
      console.log(line(cols.map((col) => row[col])));
    });
  };

  console.log("\n" + "#".repeat(100));
  console.log("SAVINGS-TO-LOANS UTILIZATION OUTPUT");
  console.log("#".repeat(100));

  table(
    "Savings used up in loans over the last 12 months",
    rows.map((row) => ({
      month: row.month,
      totalSavings: row.totalSavings,
      totalLoansUnpaidPrincipal: row.totalLoansUnpaidPrincipal,
      percentUtilized: `${row.percentUtilized}%`,
    })),
    ["month", "totalSavings", "totalLoansUnpaidPrincipal", "percentUtilized"]
  );

  console.log("\n" + "#".repeat(100));
  console.log("END");
  console.log("#".repeat(100) + "\n");

  return rows;
}