import { ACCOUNT_BALANCE_RANGES, categorizeAmounts } from "../../utils/financial-analytics-util.js";
import CONSTANTS from "../../src/config/constants.js";
import { getDaysDifference } from "../../utils/date-util.js";
import * as Errors from "../../utils/error-util.js";
import * as DB from "../../utils/db-util.js";
import { Loan } from "../loan-service/models.js";

// Models
import { Earnings, Units, FundTransactions, MonthlyInterestRecord } from "./models.js";

// Collaborator Services
import * as UserServiceManager from "../user-service/service.js";
import * as DepositServiceManager from "../deposit-service/service.js";
import * as LoansServiceManager from "../loan-service/service.js";
import * as EmailServiceManager from "../email-service/service.js";
import * as DateUtil from "../../utils/date-util.js";
import * as Validator from "../../utils/validator-util.js"
import ejs from 'ejs';
import puppeteer from 'puppeteer';   
import path from 'path';
import { fileURLToPath } from "url";
import fs from 'fs/promises';  

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LOAN_TEMPLATES_PATH = path.resolve(__dirname, "./email-templates");

const MONTHLY_STATEMENT_TEMPLATES_PATH = path.resolve(__dirname, "./email-templates");

const MONTHLY_STATEMENT_TEMPLATES_PDF_PATH = path.resolve(__dirname, "./email-templates/statement-pdf.ejs");

/* ========================================================================== */
/* Helpers                                                                    */
/* ========================================================================== */

function toFiniteNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function roundMoney(v) {
  return Math.round(toFiniteNumber(v));
}

function roundTo(v, decimals = 2) {
  const n = toFiniteNumber(v);
  return Number(n.toFixed(decimals));
}

function safeStr(v, fallback = "") {
  const s = v === undefined || v === null ? "" : String(v);
  return s.trim() ? s : fallback;
}

function safeId(v) {
  if (v === undefined || v === null) return "";
  return String(v);
}

/**
 * Decide if a loan is currently utilizing points (so you exclude it from cash-interest accrual).
 * Adjust this logic to match your real loan schema.
 */
function isLoanCurrentlyUtilizingPoints(loan, asOfDate) {
  const periodDays = toFiniteNumber(CONSTANTS?.POINTS_LOAN_PERIOD_DAYS) || 365;

  if (loan?.utilizesPoints === true) return true;
  if (toFiniteNumber(loan?.usedPoints) > 0) return true;

  const start = new Date(loan?.date);
  const asOf = new Date(asOfDate);
  if (Number.isNaN(start.getTime()) || Number.isNaN(asOf.getTime())) return false;

  const days = Math.max(0, getDaysDifference(start, asOf));
  return days <= periodDays;
}

/**
 * Calculates member units and ownership share based on permanentInvestment.
 *
 * Mirrors your existing logic:
 *   investmentDays = getDaysDifference(permanentInvestment.unitsDate, today)
 *   totalUnits = investmentDays * permanentInvestment.amount + permanentInvestment.units
 */
async function calculateMemberInvestmentUnits(members, asOfDate = DateUtil.getToday()) {
  let allCurrentUnits = 0;
  const people = [];

  for (const m of Array.isArray(members) ? members : []) {
    const id = safeId(m?._id);
    const name = safeStr(m?.fullName, "Unknown");

    const unitsDate = new Date(m?.permanentInvestment?.unitsDate);
    const validUnitsDate = !Number.isNaN(unitsDate.getTime());
    const investmentDays = validUnitsDate ? Math.max(0, getDaysDifference(unitsDate, asOfDate)) : 0;

    const amount = toFiniteNumber(m?.permanentInvestment?.amount);
    const baseUnits = toFiniteNumber(m?.permanentInvestment?.units);

    const totalUnits = Math.max(0, investmentDays * amount + baseUnits);

    allCurrentUnits += totalUnits;
    people.push({ id, name, units: totalUnits, member: m });
  }

  const ownership = people.map((p) => ({
    id: p.id,
    name: p.name,
    ownership: allCurrentUnits > 0 ? p.units / allCurrentUnits : 0,
  }));

  return { people, ownership, allCurrentUnits };
}

/* ========================================================================== */
/* Read APIs                                                                  */
/* ========================================================================== */

export async function getEarnings(filter = null) {
  if (!filter) return await DB.query(Earnings.find({}));

  const userId = typeof filter === "string" ? filter : filter?.userId;
  if (!userId) return await DB.query(Earnings.find({}));

  const user = await UserServiceManager.getUserById(userId);
  if (!user) return [];

  return await DB.query(Earnings.find({ fullName: user.fullName }));
}

export async function getUnits(filter = null) {
  if (!filter) return await DB.query(Units.find({}));

  const userId = typeof filter === "string" ? filter : filter?.userId;
  if (!userId) return await DB.query(Units.find({}));

  const user = await UserServiceManager.getUserById(userId);
  if (!user) return [];

  return await DB.query(Units.find({ fullName: user.fullName }));
}

/* ========================================================================== */
/* Earnings standings                                                         */
/* ========================================================================== */

export async function generateEarningAccountStandings(earningRecords = []) {
  const records = Array.isArray(earningRecords) ? earningRecords : [];

  const totalsById = {};
  const nameById = {};

  records.forEach((record, idx) => {
    const memberId =
      safeId(record?.member?.id) ||
      safeId(record?.memberId) ||
      safeId(record?._id) ||
      `unknown:${idx}`;

    const memberName =
      safeStr(record?.member?.name) ||
      safeStr(record?.fullName) ||
      safeStr(record?.name) ||
      "Unknown";

    const amount = toFiniteNumber(record?.amount);

    if (!Object.prototype.hasOwnProperty.call(totalsById, memberId)) {
      totalsById[memberId] = 0;
    }
    totalsById[memberId] += amount;

    if (!nameById[memberId]) nameById[memberId] = memberName;
  });

  const memberTotals = Object.keys(totalsById)
    .map((id) => ({ id, name: nameById[id] ?? "Unknown", total: totalsById[id] }))
    .sort((a, b) => {
      if (b.total !== a.total) return b.total - a.total;
      return a.name.localeCompare(b.name);
    });

  const standings = categorizeAmounts(totalsById, ACCOUNT_BALANCE_RANGES);

  return { standings, memberTotals };
}

/* ========================================================================== */
/* Monthly interest accrual                                                   */
/* ========================================================================== */

export async function recordMonthlyAccruedInterest(currentMonthStartDate) {
  if (
    !(currentMonthStartDate instanceof Date) ||
    Number.isNaN(currentMonthStartDate.getTime())
  ) {
    throw new Errors.BadRequestError("Invalid currentMonthStartDate provided.");
  }

  const monthYearKey = `${currentMonthStartDate.getFullYear()}-${String(
    currentMonthStartDate.getMonth() + 1
  ).padStart(2, "0")}`;

  const existingRecord = await DB.query(
    MonthlyInterestRecord.findOne({ monthYear: monthYearKey })
  );
  if (existingRecord) {
    throw new Errors.AppError(
      `Monthly interest record for ${monthYearKey} already exists.`,
      409
    );
  }

  const ongoingLoans = await LoansServiceManager.getLoans({ status: "Ongoing" });

  let principalForCashInterest = 0;

  for (const loan of Array.isArray(ongoingLoans) ? ongoingLoans : []) {
    const usesPointsNow = isLoanCurrentlyUtilizingPoints(loan, currentMonthStartDate);
    if (!usesPointsNow) {
      principalForCashInterest += toFiniteNumber(loan?.principalLeft);
    }
  }

  const totalCashInterestAccrued =
    principalForCashInterest * toFiniteNumber(CONSTANTS?.MONTHLY_LENDING_RATE);

  const newMonthlyRecord = await DB.query(
    MonthlyInterestRecord.create({
      monthYear: monthYearKey,
      totalCashInterestAccrued,
    })
  );

  return newMonthlyRecord;
}

/* ========================================================================== */
/* Annual profit calculation                                                  */
/* ========================================================================== */

/**
 * Get all loans for the specified year and sum interestAmount, then add unitsTrustsInterest.
 */
async function calculateAnnualTotalInterest(year, unitsTrustsInterest) {
  const y = Number(year);
  if (!Number.isInteger(y) || y < 1900) {
    throw new Errors.BadRequestError("Invalid year provided.");
  }

  const start = new Date(Date.UTC(y, 0, 1));
  const endExclusive = new Date(Date.UTC(y + 1, 0, 1));

  const loans = await DB.query(
    Loan.find({ date: { $gte: start, $lt: endExclusive } })
      .select({ interestAmount: 1 })
      .lean()
  );

  const totalInterestFromLoans = (Array.isArray(loans) ? loans : []).reduce(
    (sum, loan) => sum + toFiniteNumber(loan?.interestAmount),
    0
  );

  return totalInterestFromLoans + toFiniteNumber(unitsTrustsInterest);
}

/* ========================================================================== */
/* 1) PREVIEW: only (year, unitsTrustsInterest)                               */
/* ========================================================================== */

/**
 * Preview distribution:
 * - builds units/ownership using your existing pattern
 * - logs each member's name, units, ROI, earnings
 * - logs loan interest vs unit trust interest and the club tax amount
 *
 * Takes ONLY: year, unitsTrustsInterest.
 * Does NOT write to the DB.
 */
export async function previewAnnualProfitDistribution(year, unitsTrustsInterest) {
  // Helper for comma-separated numbers (non-percentage)
  const fmtNumber = (v) => {
    const n = toFiniteNumber(v);
    return n.toLocaleString("en-US", {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    });
  };

  // --- Separate loan interest from units trust interest ---
  const y = Number(year);
  if (!Number.isInteger(y) || y < 1900) {
    throw new Errors.BadRequestError("Invalid year provided.");
  }

  const start = new Date(Date.UTC(y, 0, 1));
  const endExclusive = new Date(Date.UTC(y + 1, 0, 1));

  const loans = await DB.query(
    Loan.find({ date: { $gte: start, $lt: endExclusive } })
      .select({ interestAmount: 1 })
      .lean()
  );

  const loanInterest = (Array.isArray(loans) ? loans : []).reduce(
    (sum, loan) => sum + toFiniteNumber(loan?.interestAmount),
    0
  );
  const unitTrustInterest = toFiniteNumber(unitsTrustsInterest);
  const totalProfit = loanInterest + unitTrustInterest;

  const taxRate = toFiniteNumber(CONSTANTS?.ANNUAL_TAX_RATE);
  const clubTax = roundMoney(totalProfit * taxRate);
  const amountForDistribution = roundMoney(totalProfit - clubTax);

  const allMembers = await UserServiceManager.getUsers();

  // Rebuild "people" and allCurrentUnits like in your snippet
  const { people, allCurrentUnits } = await calculateMemberInvestmentUnits(
    allMembers,
    DateUtil.getToday()
  );

  const now = DateUtil.getToday();
  const startOfYear = new Date(now.getFullYear(), 0, 1);
  let daysSinceStartOfYear = getDaysDifference(startOfYear, now);
  if (daysSinceStartOfYear <= 0) daysSinceStartOfYear = 1; // avoid divide-by-zero

  const currentClubInvestmentAmount = allCurrentUnits / daysSinceStartOfYear;

  console.log("\n" + "#".repeat(100));
  console.log(`ANNUAL PROFIT PREVIEW — YEAR ${year}`);
  console.log("#".repeat(100));
  console.log(`Loan Interest: ${fmtNumber(loanInterest)}`);
  console.log(`Unit Trust Interest: ${fmtNumber(unitTrustInterest)}`);
  console.log(`Total Profit (loan + unit trusts): ${fmtNumber(totalProfit)}`);
  console.log(`Club Tax (kept by club fund): ${fmtNumber(clubTax)}`);
  console.log(`Amount Available for Distribution: ${fmtNumber(amountForDistribution)}`);
  console.log(`Total Units (all members): ${fmtNumber(allCurrentUnits)}`);
  console.log(
    `Approx. Club Investment Amount (per day this year): ${fmtNumber(currentClubInvestmentAmount)}`
  );
  console.log("-".repeat(100));

  for (const p of people) {
    const name = p.name;
    const units = toFiniteNumber(p.units);

    const currentInvestmentAmount = units / daysSinceStartOfYear;
    const ownershipPercentage = allCurrentUnits > 0 ? p.units / allCurrentUnits : 0;
    const earnings = roundMoney(ownershipPercentage * amountForDistribution);

    // ROI similar to your earlier code: earnings * 365 * 100 / units
    const roiUnitsPct =
      units > 0 ? roundTo((earnings * 365 * 100) / units, 2) : null;

    // ROI based on currentInvestmentAmount
    const roiInvestedPct =
      currentInvestmentAmount > 0 ? roundTo((earnings / currentInvestmentAmount) * 100, 2) : null;

    console.log(
      [
        `Member: ${name}`,
        `Units: ${fmtNumber(units)}`,
        `Earnings: ${fmtNumber(earnings)}`,
        `Ownership%: ${roundTo(ownershipPercentage * 100, 4)}`,
        `ROI_units%: ${roiUnitsPct === null ? "N/A" : roiUnitsPct}`,
        `ROI_invested%: ${roiInvestedPct === null ? "N/A" : roiInvestedPct}`,
      ].join(" | ")
    );
  }

  console.log("-".repeat(100));
  console.log(`Club Tax (belongs to club fund): ${fmtNumber(clubTax)}`);
  console.log("#".repeat(100) + "\n");

  return {
    year,
    totalProfit: roundMoney(totalProfit),
    clubTax,
    amountForDistribution,
  };
}


/* ========================================================================== */
/* 2) APPLY: DB writes + emails                                               */
/* ========================================================================== */

/**
 * Apply the annual profit distribution:
 * - membersProfitStatus: array of { memberId?, memberName?, profitStatus: "re-invest" | "withdraw" }
 * - year, unitsTrustsInterest: same as preview
 * - currentUser: { _id, fullName }
 * - reinvestCashLocationId: required if any member is "re-invest"
 */
export async function applyAnnualProfitDistribution(
  membersProfitStatus,
  year,
  unitsTrustsInterest,
  currentUser,
  reinvestCashLocationId = null
) {
  if (!Array.isArray(membersProfitStatus)) {
    throw new Errors.BadRequestError("membersProfitStatus must be an array.");
  }
  if (!currentUser?._id) {
    throw new Errors.BadRequestError("currentUser is required.");
  }

  const totalProfit = await calculateAnnualTotalInterest(year, unitsTrustsInterest);
  const taxRate = toFiniteNumber(CONSTANTS?.ANNUAL_TAX_RATE);
  const clubTax = roundMoney(totalProfit * taxRate);
  const amountForDistribution = roundMoney(totalProfit - clubTax);

  const allMembers = await UserServiceManager.getUsers();

  const memberById = new Map(
    (Array.isArray(allMembers) ? allMembers : []).map((m) => [safeId(m?._id), m])
  );
  const memberByName = new Map(
    (Array.isArray(allMembers) ? allMembers : []).map((m) => [safeStr(m?.fullName), m])
  );

  const { people, ownership } = await calculateMemberInvestmentUnits(
    allMembers,
    DateUtil.getToday()
  );
  const ownershipById = new Map(ownership.map((o) => [o.id, o.ownership]));
  const ownershipByName = new Map(ownership.map((o) => [o.name, o.ownership]));
  const unitsById = new Map(people.map((p) => [p.id, p.units]));
  const unitsByName = new Map(people.map((p) => [p.name, p.units]));

  const needsReinvest = membersProfitStatus.some(
    (s) => s?.profitStatus === "re-invest"
  );
  if (needsReinvest && !reinvestCashLocationId) {
    throw new Errors.BadRequestError(
      "reinvestCashLocationId is required when at least one member is re-investing."
    );
  }

  const summary = {
    totalProfitDistributed: 0,
    membersDistributed: 0,
    reinvestedAmount: 0,
    withdrawnAmount: 0,
    clubTax,
    errors: [],
  };

  for (const s of membersProfitStatus) {
    try {
      const memberId = safeId(s?.memberId);
      const memberName = safeStr(s?.memberName);
      const profitStatus =
        s?.profitStatus === "re-invest" ? "re-invest" : "withdraw";

      const member =
        (memberId && memberById.get(memberId)) ||
        (memberName && memberByName.get(memberName));

      if (!member) {
        summary.errors.push({
          memberId: memberId || null,
          error: "Member not found.",
        });
        continue;
      }

      const id = safeId(member._id);
      const fullName = safeStr(member.fullName, "Unknown");

      const share =
        ownershipById.get(id) ??
        ownershipByName.get(fullName) ??
        0;

      const profitDue = roundMoney(share * amountForDistribution);
      if (profitDue <= 0) continue;

      const memberUnits =
        toFiniteNumber(unitsById.get(id) ?? unitsByName.get(fullName) ?? 0);

      const roiUnitsPct =
        memberUnits > 0 ? roundTo((profitDue * 365 * 100) / memberUnits, 2) : null;

      const destination =
        profitStatus === "re-invest" ? "Re-Invested" : "Withdrawn";

      // Deposit (re-invest)
      if (profitStatus === "re-invest") {
        await DepositServiceManager.createDeposit({
          depositor: { _id: member._id, fullName: member.fullName },
          amount: profitDue,
          type: "Permanent", // adjust if your enum differs
          source: "Profits",
          date: DateUtil.getToday(),
          cashLocation: {
            _id: reinvestCashLocationId,
            name: "Profit Re-Investment",
          },
          recordedBy: {
            _id: currentUser._id,
            fullName: currentUser.fullName,
          },
        });
        summary.reinvestedAmount += profitDue;
      } else {
        summary.withdrawnAmount += profitDue;
      }

      // Earnings record
      await DB.query(
        Earnings.create({
          fullName: member.fullName,
          _id: member._id,
          date: DateUtil.getToday(),
          amount: profitDue,
          destination,
          source: "Profits",
          status: "Sent",
          year,
        })
      );

      // Units record
      await DB.query(
        Units.create({
          fullName: member.fullName,
          year,
          units: memberUnits,
        })
      );

      summary.totalProfitDistributed += profitDue;
      summary.membersDistributed += 1;

      // Email
      if (member.email) {
        await EmailServiceManager.sendEmailWithTemplate({
          sender: "growthspring",
          recipient: member.email,
          subject: "Your Earnings!",
          templateName: "profits-distributed.ejs",
          templateData: {
            user_first_name: member.displayName || member.fullName,
            amount: profitDue,
            year,
            returns: roiUnitsPct === null ? "N/A" : roiUnitsPct,
            destination,
          },
          templatesPath: LOAN_TEMPLATES_PATH,
        });
      }
    } catch (err) {
      summary.errors.push({
        memberId: s?.memberId || null,
        error: err?.message ?? String(err),
      });
    }
  }

  // Club tax into fund transactions
  if (clubTax > 0) {
    await DB.query(
      FundTransactions.create({
        name: "Tax",
        date: DateUtil.getToday(),
        amount: clubTax,
        transaction_type: "Income",
        reason: "Profits",
      })
    );
  }

  return {
    message: "Annual profit distribution applied.",
    summary,
  };
}

/**
 * Backwards-compatible wrapper.
 */
export async function distributeAnnualProfits(
  membersProfitStatus,
  year,
  unitsTrustsInterest,
  currentUser,
  reinvestCashLocationId = null
) {
  return await applyAnnualProfitDistribution(
    membersProfitStatus,
    year,
    unitsTrustsInterest,
    currentUser,
    reinvestCashLocationId
  );
}

export async function getMonthlyLoanInterestReport({
  periodStart,
  periodEnd,
  asOfDate,
  skipLoanIds = [],
  skipStartDateFrom = null,
  skipStartDateTo = null,
  minLoanStartDate = null
}) {
  Validator.required({
    periodStart,
    periodEnd,
    asOfDate
  });

  // ==========================================================================
  // CONFIGURATION / DATES
  // ==========================================================================

  const rate = CONSTANTS.MONTHLY_LENDING_RATE;

  const AS_OF = new Date(asOfDate);

  const startMonth = new Date(periodStart);
  startMonth.setDate(1);
  startMonth.setHours(0, 0, 0, 0);

  const endMonth = new Date(periodEnd);
  endMonth.setDate(1);
  endMonth.setHours(0, 0, 0, 0);

  /*
   * Last fully completed month.
   *
   * Example:
   * If AS_OF = 11 Aug 2026,
   * this becomes 31 Jul 2026.
   *
   * Therefore August 2026 will not be included.
   */
  const lastCompleteMonth = new Date(
    AS_OF.getFullYear(),
    AS_OF.getMonth(),
    0
  );
  lastCompleteMonth.setHours(23, 59, 59, 999);

  /*
   * If requested period goes into the current/incomplete month,
   * restrict the report to the previous completed month.
   */
  const requestedEndMonthStart = new Date(
    endMonth.getFullYear(),
    endMonth.getMonth(),
    1
  );

  const lastCompleteMonthStart = new Date(
    lastCompleteMonth.getFullYear(),
    lastCompleteMonth.getMonth(),
    1
  );

  const effectiveEndMonth =
    requestedEndMonthStart > lastCompleteMonthStart
      ? lastCompleteMonthStart
      : requestedEndMonthStart;

  // Normalize optional date filters
  const MIN_LOAN_START_DATE = minLoanStartDate
    ? new Date(minLoanStartDate)
    : null;

  const SKIP_START_DATE_FROM = skipStartDateFrom
    ? new Date(skipStartDateFrom)
    : null;

  const SKIP_START_DATE_TO = skipStartDateTo
    ? new Date(skipStartDateTo)
    : null;

  // ==========================================================================
  // SKIP LOAN IDs
  // ==========================================================================

  /*
   * Normalize every supplied ID into a trimmed string.
   *
   * This handles:
   * - MongoDB ObjectIds
   * - strings
   * - Mongoose IDs
   */
  const skip = new Set(
    (skipLoanIds || [])
      .filter(id => id !== null && id !== undefined)
      .map(id => String(id).trim())
      .filter(Boolean)
  );

  console.log("\n");
  console.log("================================================================================");
  console.log("MONTHLY LOAN INTEREST REPORT");
  console.log("================================================================================");

  console.log("Report Start:", startMonth.toISOString().split("T")[0]);
  console.log("Requested End:", endMonth.toISOString().split("T")[0]);
  console.log(
    "Effective End:",
    effectiveEndMonth.toISOString().split("T")[0]
  );
  console.log("As Of:", AS_OF.toISOString().split("T")[0]);
  console.log("Interest Rate:", rate);

  console.log("\nSKIP LOAN IDS RECEIVED:");
  console.log(skipLoanIds);

  console.log("\nNORMALIZED SKIP SET:");
  console.log([...skip]);

  console.log("================================================================================\n");

  // ==========================================================================
  // FETCH LOANS
  // ==========================================================================

  const loans = await LoansServiceManager.getLoans({
    type: "Standard"
  });

  console.log("Total Standard loans returned:", loans.length);

  // ==========================================================================
  // REPORT STORAGE
  // ==========================================================================

  const monthlyTotals = new Map();

  /*
   * Useful diagnostics:
   *
   * skippedLoans:
   * IDs that actually matched a loan and were skipped.
   *
   * skippedByMinStartDate:
   * Loans removed because they began before minLoanStartDate.
   *
   * skippedByStartDateRange:
   * Loans removed because their starting date fell inside excluded range.
   *
   * loanContributions:
   * Shows exactly how much each INCLUDED loan contributed to this report.
   */
  const skippedLoans = [];
  const skippedByMinStartDate = [];
  const skippedByStartDateRange = [];
  const loanContributions = [];

  // ==========================================================================
  // PER-LOAN CHART HEADER
  // ==========================================================================

  console.log("\n");
  console.log("====================================================================================================");
  console.log("PER LOAN MONTHLY INTEREST CHART");
  console.log("====================================================================================================");
  console.log(
    "LoanID | LoanDate | Month | Cycle | ChargeDate | Principal | Interest"
  );

  // ==========================================================================
  // PROCESS EACH LOAN
  // ==========================================================================

  for (const loan of loans) {
    /*
     * Try all reasonable ID locations.
     *
     * Normally Mongo/Mongoose will use _id,
     * but this also supports transformed objects using id or loanId.
     */
    const rawLoanId =
      loan?._id ??
      loan?.id ??
      loan?.loanId ??
      null;

    const loanId =
      rawLoanId !== null && rawLoanId !== undefined
        ? String(rawLoanId).trim()
        : "";

    // ------------------------------------------------------------------------
    // INVALID / MISSING ID
    // ------------------------------------------------------------------------

    if (!loanId) {
      console.warn(
        "\nWARNING: Loan found without recognizable ID:",
        {
          _id: loan?._id,
          id: loan?.id,
          loanId: loan?.loanId
        }
      );

      continue;
    }

    // ------------------------------------------------------------------------
    // EXPLICIT LOAN ID SKIPPING
    // ------------------------------------------------------------------------

    const shouldSkipLoan = skip.has(loanId);

    if (shouldSkipLoan) {
      skippedLoans.push(loanId);

      console.log(
        `>>> SKIPPING LOAN BY ID: ${loanId}`
      );

      continue;
    }

    // ------------------------------------------------------------------------
    // LOAN START DATE
    // ------------------------------------------------------------------------

    const loanStart = new Date(loan.date);

    if (Number.isNaN(loanStart.getTime())) {
      console.warn(
        `WARNING: Loan ${loanId} has invalid loan date:`,
        loan.date
      );

      continue;
    }

    // ------------------------------------------------------------------------
    // MINIMUM LOAN START DATE
    // ------------------------------------------------------------------------

    if (
      MIN_LOAN_START_DATE &&
      loanStart < MIN_LOAN_START_DATE
    ) {
      skippedByMinStartDate.push(loanId);

      continue;
    }

    // ------------------------------------------------------------------------
    // SKIP LOANS STARTING INSIDE SPECIFIC DATE RANGE
    // ------------------------------------------------------------------------

    if (
      SKIP_START_DATE_FROM &&
      SKIP_START_DATE_TO &&
      loanStart >= SKIP_START_DATE_FROM &&
      loanStart <= SKIP_START_DATE_TO
    ) {
      skippedByStartDateRange.push(loanId);

      continue;
    }

    // =========================================================================
    // INITIAL LOAN VALUES
    // =========================================================================

    let principal = Number(loan.amount) || 0;
    let interestDue = 0;

    /*
     * Track exactly how much THIS loan contributes
     * to the requested reporting period.
     */
    let loanReportInterest = 0;

    // =========================================================================
    // PAYMENTS
    // =========================================================================

    const payments = (loan.payments || [])
      .map(payment => ({
        amount: Number(payment.amount) || 0,
        date: new Date(payment.date)
      }))
      .filter(payment => {
        return (
          payment.amount > 0 &&
          !Number.isNaN(payment.date.getTime())
        );
      })
      .sort((a, b) => a.date - b.date);

    // =========================================================================
    // LOAN END DATE
    // =========================================================================

    let loanEnd;

    if (
      loan.status === "Ended" &&
      loan.lastPaymentDate
    ) {
      loanEnd = new Date(loan.lastPaymentDate);

      /*
       * Protect against malformed lastPaymentDate.
       */
      if (Number.isNaN(loanEnd.getTime())) {
        loanEnd = AS_OF;
      }
    } else {
      loanEnd = AS_OF;
    }

    // =========================================================================
    // CYCLE INITIALIZATION
    // =========================================================================

    let cycleDate = new Date(loanStart);
    let cycleNumber = 1;
    let paymentIndex = 0;

    // =========================================================================
    // PROCESS 30-DAY CYCLES
    // =========================================================================

    while (cycleDate <= loanEnd) {
      const cycleMonthDate = new Date(
        cycleDate.getFullYear(),
        cycleDate.getMonth(),
        1
      );

      cycleMonthDate.setHours(0, 0, 0, 0);

      /*
       * Once cycles have gone beyond the report's effective end,
       * no further calculations are needed for this report.
       */
      if (cycleMonthDate > effectiveEndMonth) {
        break;
      }

      const monthKey =
        `${cycleDate.getFullYear()}-` +
        `${String(cycleDate.getMonth() + 1).padStart(2, "0")}`;

      // =========================================================================
      // 7-DAY GRACE PERIOD
      // =========================================================================

      const graceEnd = new Date(cycleDate);
      graceEnd.setDate(graceEnd.getDate() + 7);

      /*
       * From cycle 2 onward:
       *
       * Process payments made by the end of the 7-day grace period
       * BEFORE calculating this cycle's interest.
       *
       * Payments first clear unpaid interest,
       * then reduce principal.
       */
      if (cycleNumber !== 1) {
        while (
          paymentIndex < payments.length &&
          payments[paymentIndex].date <= graceEnd
        ) {
          let payment =
            Number(payments[paymentIndex].amount) || 0;

          // --------------------------------------------------------------
          // PAYMENT FIRST CLEARS INTEREST
          // --------------------------------------------------------------

          const interestPaid = Math.min(
            payment,
            interestDue
          );

          interestDue -= interestPaid;
          payment -= interestPaid;

          // --------------------------------------------------------------
          // REMAINDER REDUCES PRINCIPAL
          // --------------------------------------------------------------

          principal = Math.max(
            0,
            principal - payment
          );

          paymentIndex++;
        }
      }

      /*
       * Principal shown in the chart should be the actual principal
       * AFTER qualifying grace-period payments and BEFORE interest
       * is charged.
       */
      const principalAtCharge = principal;

      // =========================================================================
      // 6 MONTHS ON / 6 MONTHS OFF
      // =========================================================================

      /*
       * Cycles:
       *
       *  1 -  6 = interest ON
       *  7 - 12 = interest OFF
       * 13 - 18 = interest ON
       * 19 - 24 = interest OFF
       * ...
       */
      const block = Math.floor(
        (cycleNumber - 1) / 6
      );

      const interestActive =
        block % 2 === 0;

      // =========================================================================
      // INTEREST CHARGE
      // =========================================================================

      let interestCharge = 0;

      if (
        interestActive &&
        principal > 0
      ) {
        interestCharge =
          principal * rate;

        interestDue += interestCharge;
      }

      // =========================================================================
      // PRINT CYCLE
      // =========================================================================

      console.log(
        [
          loanId,
          loanStart.toISOString().split("T")[0],
          monthKey,
          cycleNumber,
          cycleDate.toISOString().split("T")[0],
          principalAtCharge.toFixed(2),
          interestCharge.toFixed(2)
        ].join(" | ")
      );

      // =========================================================================
      // ADD TO REPORT
      // =========================================================================

      if (
        cycleMonthDate >= startMonth &&
        cycleMonthDate <= effectiveEndMonth
      ) {
        loanReportInterest +=
          interestCharge;

        monthlyTotals.set(
          monthKey,
          (monthlyTotals.get(monthKey) || 0) +
            interestCharge
        );
      }

      // =========================================================================
      // NEXT 30-DAY CYCLE
      // =========================================================================

      const nextCycle = new Date(cycleDate);

      nextCycle.setDate(
        nextCycle.getDate() + 30
      );

      // =========================================================================
      // PROCESS PAYMENTS BETWEEN GRACE PERIOD AND NEXT CYCLE
      // =========================================================================

      /*
       * Payments that were not already processed during the grace
       * period are processed here before advancing to the next cycle.
       *
       * Again:
       *   1. clear outstanding interest
       *   2. reduce principal
       */
      while (
        paymentIndex < payments.length &&
        payments[paymentIndex].date < nextCycle
      ) {
        let payment =
          Number(payments[paymentIndex].amount) || 0;

        const interestPaid = Math.min(
          payment,
          interestDue
        );

        interestDue -= interestPaid;
        payment -= interestPaid;

        principal = Math.max(
          0,
          principal - payment
        );

        paymentIndex++;
      }

      // =========================================================================
      // ADVANCE CYCLE
      // =========================================================================

      cycleDate = nextCycle;
      cycleNumber++;
    }

    // =========================================================================
    // SAVE THIS LOAN'S CONTRIBUTION
    // =========================================================================

    loanContributions.push({
      loanId,
      loanStart: loanStart
        .toISOString()
        .split("T")[0],
      contribution: loanReportInterest
    });
  }

  // ==========================================================================
  // MONTHLY TOTALS
  // ==========================================================================

  console.log("\n");
  console.log("====================================================================================================");
  console.log("MONTHLY TOTAL INTEREST");
  console.log("====================================================================================================");
  console.log("Month | Total Interest");

  let finalTotal = 0;

  const sortedMonths =
    Array.from(monthlyTotals.keys()).sort();

  for (const month of sortedMonths) {
    const value =
      monthlyTotals.get(month) || 0;

    finalTotal += value;

    console.log(
      `${month} | ${value.toFixed(2)}`
    );
  }

  // ==========================================================================
  // PER-LOAN CONTRIBUTIONS
  // ==========================================================================

  console.log("\n");
  console.log("====================================================================================================");
  console.log("PER-LOAN CONTRIBUTION TO REPORT PERIOD");
  console.log("====================================================================================================");
  console.log("LoanID | Interest Contribution");

  for (const item of loanContributions) {
    console.log(
      `${item.loanId} | ${item.contribution.toFixed(2)}`
    );
  }

  // ==========================================================================
  // SKIP DIAGNOSTICS
  // ==========================================================================

  console.log("\n");
  console.log("====================================================================================================");
  console.log("SKIP DIAGNOSTICS");
  console.log("====================================================================================================");

  console.log(
    "Requested skip IDs:",
    skip.size
  );

  console.log(
    "Successfully matched and skipped:",
    skippedLoans.length
  );

  console.log(
    "Matched skipped IDs:",
    skippedLoans
  );

  /*
   * Find any IDs supplied by the caller which were NEVER encountered
   * in the loans returned by getLoans().
   */
  const foundLoanIds = new Set(
    loans
      .map(loan =>
        String(
          loan?._id ??
          loan?.id ??
          loan?.loanId ??
          ""
        ).trim()
      )
      .filter(Boolean)
  );

  const skipIdsNotFound =
    [...skip].filter(
      id => !foundLoanIds.has(id)
    );

  console.log(
    "Skip IDs NOT found among returned Standard loans:",
    skipIdsNotFound
  );

  console.log(
    "Skipped because loan began before minLoanStartDate:",
    skippedByMinStartDate.length
  );

  console.log(
    "Skipped because loan began inside skip date range:",
    skippedByStartDateRange.length
  );

  // ==========================================================================
  // FINAL TOTAL
  // ==========================================================================

  console.log("\n");
  console.log("====================================================================================================");
  console.log(
    "FINAL TOTAL:",
    finalTotal.toFixed(2)
  );
  console.log("====================================================================================================");
  console.log("\n");

  // ==========================================================================
  // RETURN
  // ==========================================================================

  return {
    monthlyTotals,
    total: finalTotal,

    /*
     * Diagnostic information.
     * This does not interfere with existing code that only uses
     * .monthlyTotals or .total.
     */
    diagnostics: {
      requestedSkipLoanIds: [...skip],
      skippedLoanIds: skippedLoans,
      skipLoanIdsNotFound: skipIdsNotFound,
      skippedByMinStartDate,
      skippedByStartDateRange,
      loanContributions
    }
  };
}


async function generateStatementPDF(data) {
  const templatePath = MONTHLY_STATEMENT_TEMPLATES_PDF_PATH;

  let browser;

  try {
    // Put your logo somewhere inside your project/service folder.
    // Example:
    // services/assets/logo1.png
    const logoPath = path.join(process.cwd(), "services", "assets", "logo1.png");

    let logoBase64 = "";
    try {
      const logoBuffer = await fs.readFile(logoPath);
      logoBase64 = `data:image/png;base64,${logoBuffer.toString("base64")}`;
    } catch (err) {
      console.warn(`Logo could not be loaded from ${logoPath}:`, err.message);
    }

    const html = await ejs.renderFile(templatePath, {
      ...data,
      logoUrl: logoBase64,
      currentPage: 1,
      totalPages: 1
    });

    browser = await puppeteer.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage"
      ]
    });

    const page = await browser.newPage();

    page.setDefaultNavigationTimeout(60000);
    page.setDefaultTimeout(60000);

    page.on("console", msg => {
      console.log(`[PDF page console:${msg.type()}] ${msg.text()}`);
    });

    page.on("pageerror", err => {
      console.error("[PDF page error]", err.message);
    });

    page.on("requestfailed", request => {
      console.warn(
        `[PDF request failed] ${request.url()} - ${request.failure()?.errorText}`
      );
    });

    await page.setRequestInterception(true);

    page.on("request", request => {
      const url = request.url();
      const resourceType = request.resourceType();

      const isRemote =
        url.startsWith("http://") ||
        url.startsWith("https://");

      // Block remote things that often cause PDF generation to hang.
      // But local/base64 assets will still load.
      const shouldBlockRemoteAsset =
        isRemote &&
        ["font", "stylesheet", "script", "media"].includes(resourceType);

      if (shouldBlockRemoteAsset) {
        return request.abort();
      }

      return request.continue();
    });

    await page.setContent(html, {
      waitUntil: ["domcontentloaded", "load"],
      timeout: 60000
    });

    await page
      .evaluateHandle("document.fonts ? document.fonts.ready : Promise.resolve()")
      .catch(() => null);

    const rawPdf = await page.pdf({
      format: "A4",
      printBackground: true,
      preferCSSPageSize: true,
      margin: {
        top: "20mm",
        bottom: "20mm",
        left: "15mm",
        right: "15mm"
      }
    });

    const pdfBuffer = Buffer.isBuffer(rawPdf)
      ? rawPdf
      : Buffer.from(rawPdf);

    if (!pdfBuffer || pdfBuffer.length === 0) {
      throw new Error("Generated PDF buffer is empty");
    }

    return pdfBuffer;
  } finally {
    if (browser) {
      await browser.close().catch(() => null);
    }
  }
}

/*async function generateStatementPDF(data) {
  const templatePath = MONTHLY_STATEMENT_TEMPLATES_PDF_PATH;

  const html = await ejs.renderFile(templatePath, {
    ...data,
    currentPage: 1,
    totalPages: 1
  });

  const browser = await puppeteer.launch({ 
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();
  await page.setDefaultNavigationTimeout(60000);
  await page.setContent(html, { waitUntil: 'networkidle0' });

  const pdfBuffer = await page.pdf({
    format: 'A4',
    printBackground: true,
    margin: { top: '20mm', bottom: '20mm', left: '15mm', right: '15mm' }
  });

  await browser.close();
  return pdfBuffer;
}*/



export async function getMemberStatementData({
  asOfDate,
  clubMonthlyEarnings = [],
  exemptedUserIds = []
}) {
  Validator.required({ asOfDate });

  const now = new Date(asOfDate);
  if (Number.isNaN(now.getTime())) {
    throw new Error(`Invalid asOfDate provided: ${asOfDate}`);
  }

  const year = now.getFullYear();
  const currentMonthIndex = now.getMonth();
  const asOfDateKey = now.toISOString().split("T")[0];

  console.log("Generating member statement data as of:", asOfDateKey);

  // ==================================================================
  // Global email deduplication across multiple calls to this function
  // ==================================================================
  if (!global.__processedStatementEmails) {
    global.__processedStatementEmails = new Set();
  }

  const processedEmails = global.__processedStatementEmails;

  // ==================================================================
  // Service-level statement output folder
  // ==================================================================
  // Adjust this path if your project has a different service folder convention.
  // The important change is that we no longer write into temp-pdfs.
  const statementsRootPath =
    process.env.STATEMENT_PDF_OUTPUT_DIR ||
    path.join(process.cwd(), "services", "statements", asOfDateKey);

  await fs.mkdir(statementsRootPath, { recursive: true });

  // ==================================================================
  // Helpers
  // ==================================================================
  function toUserId(value) {
    return String(value?._id || value?.id || value || "");
  }

  function getLoanDate(loan) {
    const rawDate = loan.date || loan.createdAt || loan.disbursementDate || loan.loanDate;
    const loanDate = new Date(rawDate);

    if (Number.isNaN(loanDate.getTime())) {
      return null;
    }

    return loanDate;
  }

  function getLoanDurationInMonths(loan) {
    return Number(
      loan.durationInMonths ??
      loan.durationMonths ??
      loan.duration ??
      loan.loanDuration ??
      0
    );
  }

  function getLoanDueDate(loan) {
    const loanDate = getLoanDate(loan);
    const durationInMonths = getLoanDurationInMonths(loan);

    if (!loanDate || !durationInMonths || durationInMonths <= 0) {
      return null;
    }

    const dueDate = new Date(loanDate);
    dueDate.setMonth(dueDate.getMonth() + durationInMonths);

    return dueDate;
  }

  function isLoanOverdue(loan, referenceDate) {
    const dueDate = getLoanDueDate(loan);
    return Boolean(dueDate && referenceDate > dueDate);
  }

  function getLoanPrincipalLeft(loan) {
    return Number(
      loan.principalLeft ??
      loan.balance ??
      loan.outstandingPrincipal ??
      loan.amount ??
      0
    );
  }

  function getLoanAmount(loan) {
    return Number(loan.amount ?? loan.principal ?? loan.principalAmount ?? 0);
  }

  function getInterestDue(loan, member, referenceDate) {
    const interestInfo = LoansServiceManager.calculateCashInterestDueAmount(
      loan,
      referenceDate,
      member.points
    );

    return Number(interestInfo?.totalInterestDue || 0);
  }

  function getSafePdfFileName(member, referenceDate) {
    const safeName = String(member.fullName || "Member")
      .replace(/[^a-zA-Z0-9]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "");

    return `Statement_${safeName}_${referenceDate.toISOString().split("T")[0]}.pdf`;
  }

  // ==================================================================
  // Fetch data
  // ==================================================================
  const [
    allMembers,
    allDepositsRaw,
    allOngoingLoansRaw,
    allLoansRaw
  ] = await Promise.all([
    UserServiceManager.getUsers(),
    UserServiceManager.fetchAllDeposits({}),
    LoansServiceManager.getLoans({ status: "Ongoing" }),
    LoansServiceManager.getLoans({})
  ]);

  const exemptedUserIdSet = new Set(exemptedUserIds.map(String));

  const membersToProcess = (allMembers || []).filter(member => {
    const uid = String(member._id);
    return !exemptedUserIdSet.has(uid);
  });

  // ==================================================================
  // Group deposits by member
  // ==================================================================
  const depositsByUser = {};

  (allDepositsRaw || []).forEach(dep => {
    const uid = toUserId(dep.depositor);
    if (!uid) return;

    if (!depositsByUser[uid]) {
      depositsByUser[uid] = [];
    }

    const depositDate = new Date(dep.date);
    if (Number.isNaN(depositDate.getTime())) return;

    depositsByUser[uid].push({
      date: depositDate,
      amount: Number(dep.amount || 0)
    });
  });

  // ==================================================================
  // Group loans by member
  // ==================================================================
  const ongoingLoansByUser = {};
  const loansByUser = {};

  (allOngoingLoansRaw || []).forEach(loan => {
    const uid = toUserId(loan.borrower);
    if (!uid) return;

    if (!ongoingLoansByUser[uid]) {
      ongoingLoansByUser[uid] = [];
    }

    ongoingLoansByUser[uid].push(loan);
  });

  (allLoansRaw || []).forEach(loan => {
    const uid = toUserId(loan.borrower);
    if (!uid) return;

    if (!loansByUser[uid]) {
      loansByUser[uid] = [];
    }

    loansByUser[uid].push(loan);
  });

  // ==================================================================
  // Monthly units calculation
  // ==================================================================
  function calculateMonthlyUnitsForward(member, memberDeposits, year, referenceDate) {
    const memberCurrentWorth = Number(member.permanentInvestment?.amount || 0);

    const yearDeposits = memberDeposits.filter(d => d.date.getFullYear() === year);
    const totalYearDeposits = yearDeposits.reduce((sum, d) => sum + d.amount, 0);

    let jan1Base = memberCurrentWorth - totalYearDeposits;
    if (jan1Base < 0) {
      jan1Base = 0;
    }

    const sortedDeposits = [...memberDeposits].sort((a, b) => a.date - b.date);

    let joiningMonthIndex = -1;
    let joiningDate = null;

    if (jan1Base === 0 && sortedDeposits.length > 0) {
      const firstDeposit = sortedDeposits[0];

      if (firstDeposit.date.getFullYear() === year) {
        joiningMonthIndex = firstDeposit.date.getMonth();
        joiningDate = firstDeposit.date;
      }
    }

    const monthlyData = [];
    let currentBase = jan1Base;
    let cumulativeUnits = 0;

    for (let monthIndex = 0; monthIndex <= currentMonthIndex; monthIndex++) {
      const monthStart = new Date(year, monthIndex, 1);
      const isCurrentMonth = monthIndex === currentMonthIndex;
      const monthEnd = isCurrentMonth
        ? referenceDate
        : new Date(year, monthIndex + 1, 0);

      const monthKey = `${year}-${String(monthIndex + 1).padStart(2, "0")}`;

      const depositsThisMonth = sortedDeposits.filter(d =>
        d.date >= monthStart && d.date <= monthEnd
      );

      const sumDepositsThisMonth = depositsThisMonth.reduce(
        (sum, d) => sum + d.amount,
        0
      );

      const madeDepositThisMonth = depositsThisMonth.length > 0;

      let baseThisMonth = currentBase;

      if (jan1Base === 0 && monthIndex <= joiningMonthIndex) {
        baseThisMonth = 0;
      }

      const daysInPeriod = getDaysDifference(monthStart, monthEnd);

      let unitsThisMonth = baseThisMonth * daysInPeriod;

      for (const deposit of depositsThisMonth) {
        unitsThisMonth += getDaysDifference(deposit.date, monthEnd) * deposit.amount;
      }

      cumulativeUnits += unitsThisMonth;

      monthlyData.push({
        month: monthKey,
        baseAmount: Number(baseThisMonth.toFixed(2)),
        madeDeposit: madeDepositThisMonth,
        depositAmount: Number(sumDepositsThisMonth.toFixed(2)),
        unitsThisMonth: Number(unitsThisMonth.toFixed(2)),
        cumulativeUnits: Number(cumulativeUnits.toFixed(2))
      });

      currentBase = baseThisMonth + sumDepositsThisMonth;
    }

    return {
      jan1Base: Number(jan1Base.toFixed(2)),
      joiningDate,
      monthlyData
    };
  }

  // ==================================================================
  // Calculate units for non-exempt members only
  // ==================================================================
  const memberUnitsMap = new Map();

  membersToProcess.forEach(member => {
    const uid = String(member._id);
    const memberDeposits = depositsByUser[uid] || [];

    memberUnitsMap.set(
      uid,
      calculateMonthlyUnitsForward(member, memberDeposits, year, now)
    );
  });

  // ==================================================================
  // Earnings by member and month
  // ==================================================================
  const earningsByMemberAndMonth = new Map();

  membersToProcess.forEach(member => {
    const uid = String(member._id);
    const unitsData = memberUnitsMap.get(uid);

    if (!unitsData) {
      throw new Error(`Missing units data for member ${member.fullName || uid}`);
    }

    const { monthlyData } = unitsData;
    const monthlyEarnings = {};

    let previousMemberCumulative = 0;
    let cumulativeClubEarnings = 0;

    for (let i = 0; i < monthlyData.length; i++) {
      const row = monthlyData[i];
      const monthKey = row.month;

      let clubCumulativeUnits = 0;

      membersToProcess.forEach(otherMember => {
        const otherUid = String(otherMember._id);
        const otherMonthlyData = memberUnitsMap.get(otherUid)?.monthlyData || [];

        if (i < otherMonthlyData.length) {
          clubCumulativeUnits += otherMonthlyData[i].cumulativeUnits;
        }
      });

      const ownershipPct =
        clubCumulativeUnits > 0
          ? row.cumulativeUnits / clubCumulativeUnits
          : 0;

      const clubEarningsForMonth = Number(
        clubMonthlyEarnings.find(e => e.month === monthKey)?.amount || 0
      );

      cumulativeClubEarnings += clubEarningsForMonth;

      const memberCumulativeEarnings = cumulativeClubEarnings * ownershipPct;
      const memberEarningsForMonth =
        memberCumulativeEarnings - previousMemberCumulative;

      monthlyEarnings[monthKey] = Number(memberEarningsForMonth.toFixed(2));
      previousMemberCumulative = memberCumulativeEarnings;
    }

    earningsByMemberAndMonth.set(uid, monthlyEarnings);
  });

  // ==================================================================
  // Monthly earnings rankings
  // ==================================================================
  const monthlyRankings = {};

  for (let monthIndex = 0; monthIndex <= currentMonthIndex; monthIndex++) {
    const monthKey = `${year}-${String(monthIndex + 1).padStart(2, "0")}`;

    const monthEntries = membersToProcess.map(member => {
      const uid = String(member._id);
      const earnings = earningsByMemberAndMonth.get(uid)?.[monthKey] || 0;

      return {
        uid,
        fullName: member.fullName,
        earnings
      };
    });

    monthEntries.sort((a, b) => b.earnings - a.earnings);

    monthlyRankings[monthKey] = monthEntries.map((entry, index) => ({
      ...entry,
      rank: index + 1
    }));
  }

  // ==================================================================
  // Worth rankings
  // ==================================================================
  const allWorths = membersToProcess.map(member => ({
    uid: String(member._id),
    worth: Number(member.permanentInvestment?.amount || 0)
  }));

  allWorths.sort((a, b) => b.worth - a.worth);

  const rankByWorthMap = new Map(
    allWorths.map((entry, index) => [entry.uid, index + 1])
  );

  // ==================================================================
  // Phase 1: Build statement data and generate all PDFs first
  // ==================================================================
  console.log("\n" + "=".repeat(140));
  console.log(`GENERATING MEMBER STATEMENT PDFS AS OF ${asOfDateKey}`);
  console.log("=".repeat(140) + "\n");

  const statementRecords = [];
  const pdfGenerationFailures = [];

  for (const member of membersToProcess) {
    const uid = String(member._id);
    const email = member.email;
    const memberName = member.fullName || "Unknown Member";

    console.log(`Generating statement PDF for: ${memberName}`);

    const unitsData = memberUnitsMap.get(uid);

    if (!unitsData) {
      pdfGenerationFailures.push({
        memberId: uid,
        fullName: memberName,
        reason: "Missing units data"
      });
      continue;
    }

    const memberDeposits = depositsByUser[uid] || [];

    const depositsThisMonth = memberDeposits.filter(d =>
      d.date >= new Date(year, currentMonthIndex, 1) && d.date <= now
    );

    const totalDepositsThisMonth = depositsThisMonth.reduce(
      (sum, d) => sum + d.amount,
      0
    );

    const totalDepositsThisYear = memberDeposits
      .filter(d => d.date.getFullYear() === year)
      .reduce((sum, d) => sum + d.amount, 0);

    const totalWorth = Number(member.permanentInvestment?.amount || 0);

    const ongoingLoans = ongoingLoansByUser[uid] || [];
    const memberLoans = loansByUser[uid] || [];

    const { loanMultiplier, loanLimit } =
      await LoansServiceManager.calculateStandardLoanLimit(uid);

    let totalLoansWithUnpaidInterest = 0;
    let totalOverdueLoansWithInterest = 0;

    for (const loan of ongoingLoans) {
      const principalLeft = getLoanPrincipalLeft(loan);
      const interestDue = getInterestDue(loan, member, now);
      const loanTotalWithInterest = principalLeft + interestDue;

      totalLoansWithUnpaidInterest += loanTotalWithInterest;

      if (isLoanOverdue(loan, now)) {
        totalOverdueLoansWithInterest += loanTotalWithInterest;
      }
    }

    const loansTakenThisMonth = memberLoans.filter(loan => {
      const loanDate = getLoanDate(loan);
      if (!loanDate) return false;

      return loanDate >= new Date(year, currentMonthIndex, 1) && loanDate <= now;
    });

    let monthlyLoansTakenWithInterest = 0;

    for (const loan of loansTakenThisMonth) {
      const interestDue = getInterestDue(loan, member, now);
      monthlyLoansTakenWithInterest += getLoanAmount(loan) + interestDue;
    }

    const totalLoansTakenThisYear = memberLoans
      .filter(loan => {
        const loanDate = getLoanDate(loan);
        return loanDate && loanDate.getFullYear() === year;
      })
      .reduce((sum, loan) => sum + getLoanAmount(loan), 0);

    let loanRepaymentStatus = "Excellent";

    if (loanMultiplier) {
      if (loanMultiplier < 1.3) {
        loanRepaymentStatus = "Poor";
      } else if (loanMultiplier < 1.4) {
        loanRepaymentStatus = "Fair";
      } else if (loanMultiplier < 1.5) {
        loanRepaymentStatus = "Good";
      } else if (loanMultiplier < 1.6) {
        loanRepaymentStatus = "Very Good";
      }
    }

    const monthsWithDeposit = new Set(
      memberDeposits
        .filter(d => d.date.getFullYear() === year)
        .map(d => d.date.getMonth())
    ).size;

    const monthlyEarnings = [];

    for (let monthIndex = 0; monthIndex <= currentMonthIndex; monthIndex++) {
      const monthKey = `${year}-${String(monthIndex + 1).padStart(2, "0")}`;
      const earnings = earningsByMemberAndMonth.get(uid)?.[monthKey] || 0;
      const rankEntry = monthlyRankings[monthKey]?.find(r => r.uid === uid);

      monthlyEarnings.push({
        month: new Date(year, monthIndex).toLocaleString("default", {
          month: "long"
        }),
        amount: Number(earnings.toFixed(2)),
        rank: rankEntry ? rankEntry.rank : 0
      });
    }

    const membershipDate = new Date(member.membershipDate);
    const yearsInClub = Number.isNaN(membershipDate.getTime())
      ? 0
      : Math.floor(getDaysDifference(membershipDate, now) / 365.25);

    const totalEarningsThisYear = Object.values(
      earningsByMemberAndMonth.get(uid) || {}
    ).reduce((sum, amount) => sum + Number(amount || 0), 0);

    const pdfData = {
      asOfMonthYear: now.toLocaleString("default", {
        month: "long",
        year: "numeric"
      }),
      memberFullName: memberName,
      yearsInClub,
      totalWorth,
      totalDepositsThisMonth: Number(totalDepositsThisMonth.toFixed(2)),
      totalDepositsThisYear: Number(totalDepositsThisYear.toFixed(2)),
      totalLoansWithUnpaidInterest: Number(totalLoansWithUnpaidInterest.toFixed(2)),
      totalOverdueLoansWithInterest: Number(totalOverdueLoansWithInterest.toFixed(2)),
      monthlyLoansTakenWithInterest: Number(monthlyLoansTakenWithInterest.toFixed(2)),
      totalLoansTakenThisYear: Number(totalLoansTakenThisYear.toFixed(2)),
      rankByWorth: rankByWorthMap.get(uid) || 0,
      monthsWithDeposit,
      loanRepaymentStatus,
      loanLimit,
      totalEarningsThisYear: Number(totalEarningsThisYear.toFixed(2)),
      monthlyEarnings
    };

    const pdfFileName = getSafePdfFileName(member, now);
    const pdfSavePath = path.join(statementsRootPath, pdfFileName);

    try {
      const pdfBuffer = await generateStatementPDF(pdfData);

      if (!pdfBuffer || pdfBuffer.length === 0) {
        throw new Error("Generated PDF buffer is empty");
      }
      
      const normalizedPdfBuffer = Buffer.isBuffer(pdfBuffer)
        ? pdfBuffer
        : Buffer.from(pdfBuffer);

        await fs.writeFile(pdfSavePath, normalizedPdfBuffer);

      console.log(
        `   → PDF generated and saved: ${pdfSavePath} (${(pdfBuffer.length / 1024).toFixed(1)} KB)`
      );

      statementRecords.push({
        memberId: uid,
        fullName: memberName,
        email,
        pdfData,
        normalizedPdfBuffer,
        pdfFileName,
        pdfSavePath,
        monthlyUnits: unitsData.monthlyData
      });
    } catch (err) {
      console.error(`   → PDF generation failed for ${memberName}:`, err.message);

      pdfGenerationFailures.push({
        memberId: uid,
        fullName: memberName,
        reason: err.message
      });
    }

    console.log("─".repeat(140));
  }

  // ==================================================================
  // Verify that all PDFs for non-exempt members were generated
  // ==================================================================
  const expectedPdfCount = membersToProcess.length;
  const generatedPdfCount = statementRecords.length;

  if (generatedPdfCount !== expectedPdfCount || pdfGenerationFailures.length > 0) {
    console.error("PDF generation verification failed.");
    console.error("Expected PDFs:", expectedPdfCount);
    console.error("Generated PDFs:", generatedPdfCount);
    console.error("Failures:", pdfGenerationFailures);

    throw new Error(
      `Statement email batch aborted. Generated ${generatedPdfCount}/${expectedPdfCount} PDFs. No emails were sent.`
    );
  }

  for (const record of statementRecords) {
    try {
      await fs.access(record.pdfSavePath);
    } catch {
      throw new Error(
        `Statement email batch aborted. Missing generated PDF for ${record.fullName}: ${record.pdfSavePath}`
      );
    }
  }

  console.log("\n" + "=".repeat(140));
  console.log(`PDF VERIFICATION PASSED – ${generatedPdfCount}/${expectedPdfCount} PDFs generated`);
  console.log("BEGINNING EMAIL SEND PHASE");
  console.log("=".repeat(140) + "\n");

  // ==================================================================
  // Phase 2: Send emails only after all PDFs have been generated
  // ==================================================================
  const results = [];
  const emailResults = [];

  for (const record of statementRecords) {
    const {
      memberId,
      fullName,
      email,
      pdfData,
      normalizedPdfBuffer,
      pdfFileName,
      pdfSavePath,
      monthlyUnits
    } = record;

    if (!email) {
      console.log(`Skipping email for ${fullName}: no email address`);

      emailResults.push({
        memberId,
        fullName,
        email,
        status: "skipped",
        reason: "No email address"
      });

      results.push({
        memberId,
        fullName,
        email,
        ...pdfData,
        pdfFileName,
        pdfSavePath,
        emailStatus: "skipped",
        emailSkipReason: "No email address",
        monthlyUnits
      });

      continue;
    }

    if (processedEmails.has(email)) {
      console.log(`Skipping email for ${fullName}: already processed in this server session`);

      emailResults.push({
        memberId,
        fullName,
        email,
        status: "skipped",
        reason: "Already processed in this server session"
      });

      results.push({
        memberId,
        fullName,
        email,
        ...pdfData,
        pdfFileName,
        pdfSavePath,
        emailStatus: "skipped",
        emailSkipReason: "Already processed in this server session",
        monthlyUnits
      });

      continue;
    }

    try {
      await EmailServiceManager.sendEmailWithTemplate({
        sender: "growthspring",
        recipient: email,
        subject: `Your GrowthSpring Monthly Statement – ${pdfData.asOfMonthYear}`,
        templateName: "statement-email.ejs",
        templateData: {
          user_first_name: fullName.split(" ")[0] || fullName,
          totalWorth: pdfData.totalWorth,
          totalEarningsThisYear: pdfData.totalEarningsThisYear,
          totalLoansWithUnpaidInterest: pdfData.totalLoansWithUnpaidInterest,
          totalOverdueLoansWithInterest: pdfData.totalOverdueLoansWithInterest,
          asOfDate: now
        },
        templatesPath: LOAN_TEMPLATES_PATH,
        attachments: [
          {
            filename: pdfFileName,
            content: normalizedPdfBuffer,
            contentType: "application/pdf"
          }
        ]
      });

      processedEmails.add(email);

      console.log(`✅ Statement email sent to ${fullName} (${email})`);

      emailResults.push({
        memberId,
        fullName,
        email,
        status: "sent"
      });

      results.push({
        memberId,
        fullName,
        email,
        ...pdfData,
        pdfFileName,
        pdfSavePath,
        emailStatus: "sent",
        monthlyUnits
      });
    } catch (err) {
      console.error(`Email sending failed for ${fullName} (${email}):`, err.message);

      emailResults.push({
        memberId,
        fullName,
        email,
        status: "failed",
        reason: err.message
      });

      results.push({
        memberId,
        fullName,
        email,
        ...pdfData,
        pdfFileName,
        pdfSavePath,
        emailStatus: "failed",
        emailFailureReason: err.message,
        monthlyUnits
      });
    }

    console.log(
      `   Worth: UGX ${pdfData.totalWorth.toLocaleString()} | ` +
      `Earnings YTD: UGX ${pdfData.totalEarningsThisYear.toLocaleString()} | ` +
      `Overdue Loans: UGX ${pdfData.totalOverdueLoansWithInterest.toLocaleString()}`
    );

    console.log("─".repeat(140));
  }

  const sentCount = emailResults.filter(r => r.status === "sent").length;
  const skippedCount = emailResults.filter(r => r.status === "skipped").length;
  const failedCount = emailResults.filter(r => r.status === "failed").length;

  console.log("=".repeat(140));
  console.log(`FINISHED STATEMENT BATCH`);
  console.log(`PDFs generated: ${generatedPdfCount}`);
  console.log(`Emails sent: ${sentCount}`);
  console.log(`Emails skipped: ${skippedCount}`);
  console.log(`Emails failed: ${failedCount}`);
  console.log("=".repeat(140) + "\n");

  return results;
}

export async function getMonthlyLoanInterestPaidReport({
  reportYear = 2026,
  periodStart = null,
  periodEnd = null,
  asOfDate = new Date(),
  skipLoanIds = [],
  skipStartDateFrom = null,
  skipStartDateTo = null,
  minLoanStartDate = null
}) {
  const rate = Number(CONSTANTS.MONTHLY_LENDING_RATE) || 0;

  const AS_OF = new Date(asOfDate);

  const YEAR_START = new Date(reportYear, 0, 1);
  YEAR_START.setHours(0, 0, 0, 0);

  const YEAR_END = new Date(reportYear, 11, 31);
  YEAR_END.setHours(23, 59, 59, 999);

  const REPORT_START = periodStart
    ? new Date(periodStart)
    : new Date(YEAR_START);

  REPORT_START.setHours(0, 0, 0, 0);

  const requestedEnd = periodEnd
    ? new Date(periodEnd)
    : new Date(YEAR_END);

  requestedEnd.setHours(23, 59, 59, 999);

  const REPORT_END =
    requestedEnd > AS_OF
      ? new Date(AS_OF)
      : requestedEnd;

  const MIN_LOAN_START_DATE = minLoanStartDate
    ? new Date(minLoanStartDate)
    : null;

  const SKIP_START_DATE_FROM = skipStartDateFrom
    ? new Date(skipStartDateFrom)
    : null;

  const SKIP_START_DATE_TO = skipStartDateTo
    ? new Date(skipStartDateTo)
    : null;

  const skip = new Set(
    (skipLoanIds || [])
      .filter(id => id !== null && id !== undefined)
      .map(id => String(id).trim())
      .filter(Boolean)
  );

  // ==========================================================================
  // HELPERS
  // ==========================================================================

  function getMonthKey(date) {
    return (
      `${date.getFullYear()}-` +
      `${String(date.getMonth() + 1).padStart(2, "0")}`
    );
  }

  function getOutstandingCashInterest(cashInterestBuckets) {
    return cashInterestBuckets.reduce(
      (total, bucket) =>
        total + Math.max(0, Number(bucket.remaining) || 0),
      0
    );
  }

  function getBorrowerName(loan) {
    return (
      loan?.borrower?.fullName ||
      loan?.borrower?.name ||
      ""
    );
  }

  function getLoanId(loan) {
    const rawLoanId =
      loan?._id ??
      loan?.id ??
      loan?.loanId ??
      null;

    return rawLoanId !== null && rawLoanId !== undefined
      ? String(rawLoanId).trim()
      : "";
  }

  function getLoanEndDate(loan) {
    if (
      loan.status === "Ended" &&
      loan.lastPaymentDate
    ) {
      const end = new Date(loan.lastPaymentDate);

      if (!Number.isNaN(end.getTime())) {
        return end > AS_OF
          ? new Date(AS_OF)
          : end;
      }
    }

    return new Date(AS_OF);
  }

  function isLoanRelevantToReportYear(
    loanStart,
    lastPaymentDate
  ) {
    const startedDuringReportYear =
      loanStart >= YEAR_START &&
      loanStart <= YEAR_END;

    const olderButContinuedIntoReportYear =
      loanStart < YEAR_START &&
      lastPaymentDate &&
      !Number.isNaN(lastPaymentDate.getTime()) &&
      lastPaymentDate > YEAR_START;

    return (
      startedDuringReportYear ||
      olderButContinuedIntoReportYear
    );
  }

  // ==========================================================================
  // REPORT STORAGE
  // ==========================================================================

  const monthlyTotals = new Map();

  const paymentBreakdown = [];
  const loanContributions = [];

  const skippedLoans = [];
  const skippedByMinStartDate = [];
  const skippedByStartDateRange = [];
  const skippedNotRelevantToYear = [];

  // ==========================================================================
  // INITIALIZE MONTHS
  // ==========================================================================

  let monthCursor = new Date(
    REPORT_START.getFullYear(),
    REPORT_START.getMonth(),
    1
  );

  const finalMonth = new Date(
    REPORT_END.getFullYear(),
    REPORT_END.getMonth(),
    1
  );

  while (monthCursor <= finalMonth) {
    const monthKey = getMonthKey(monthCursor);

    monthlyTotals.set(monthKey, {
      currentYear: 0,
      previousYears: 0,
      total: 0,
      byChargeYear: {}
    });

    monthCursor = new Date(
      monthCursor.getFullYear(),
      monthCursor.getMonth() + 1,
      1
    );
  }

  // ==========================================================================
  // FETCH STANDARD LOANS
  // ==========================================================================

  const loans =
    await LoansServiceManager.getLoans({
      type: "Standard"
    });

  console.log("\n");
  console.log(
    "================================================================================================================"
  );
  console.log(
    `MONTHLY LOAN INTEREST PAID REPORT — ${reportYear}`
  );
  console.log(
    "================================================================================================================"
  );
  console.log(
    "Report Period:",
    REPORT_START.toISOString().split("T")[0],
    "to",
    REPORT_END.toISOString().split("T")[0]
  );
  console.log(
    "As Of:",
    AS_OF.toISOString().split("T")[0]
  );
  console.log(
    "Monthly Interest Rate:",
    rate
  );
  console.log(
    "Standard Loans Returned:",
    loans.length
  );
  console.log(
    "================================================================================================================\n"
  );

  // ==========================================================================
  // PROCESS EACH LOAN
  // ==========================================================================

  for (const loan of loans) {
    const loanId = getLoanId(loan);

    if (!loanId) {
      console.warn(
        "Skipping loan with no recognizable ID."
      );

      continue;
    }

    // ------------------------------------------------------------------------
    // EXPLICIT ID SKIP
    // ------------------------------------------------------------------------

    if (skip.has(loanId)) {
      skippedLoans.push(loanId);
      continue;
    }

    // ------------------------------------------------------------------------
    // START DATE
    // ------------------------------------------------------------------------

    const loanStart = new Date(loan.date);

    if (Number.isNaN(loanStart.getTime())) {
      console.warn(
        `Skipping loan ${loanId}: invalid loan date.`
      );

      continue;
    }

    // ------------------------------------------------------------------------
    // MINIMUM LOAN START DATE
    // ------------------------------------------------------------------------

    if (
      MIN_LOAN_START_DATE &&
      loanStart < MIN_LOAN_START_DATE
    ) {
      skippedByMinStartDate.push(loanId);
      continue;
    }

    // ------------------------------------------------------------------------
    // EXCLUDED START-DATE RANGE
    // ------------------------------------------------------------------------

    if (
      SKIP_START_DATE_FROM &&
      SKIP_START_DATE_TO &&
      loanStart >= SKIP_START_DATE_FROM &&
      loanStart <= SKIP_START_DATE_TO
    ) {
      skippedByStartDateRange.push(loanId);
      continue;
    }

    // ------------------------------------------------------------------------
    // RELEVANCE TO REPORT YEAR
    // ------------------------------------------------------------------------

    const lastPaymentDate =
      loan.lastPaymentDate
        ? new Date(loan.lastPaymentDate)
        : null;

    if (
      !isLoanRelevantToReportYear(
        loanStart,
        lastPaymentDate
      )
    ) {
      skippedNotRelevantToYear.push(loanId);
      continue;
    }

    // =========================================================================
    // PREPARE PAYMENTS
    // =========================================================================

    const payments = (loan.payments || [])
      .map((payment, index) => ({
        index,
        amount: Number(payment.amount) || 0,
        date: new Date(payment.date)
      }))
      .filter(payment => {
        return (
          payment.amount > 0 &&
          !Number.isNaN(payment.date.getTime())
        );
      })
      .sort((a, b) => a.date - b.date);

    // =========================================================================
    // LOAN STATE
    // =========================================================================

    let principal =
      Number(loan.amount) || 0;

    /*
     * Every cash-interest charge is stored separately.
     *
     * This is what allows a payment received in 2026
     * to be attributed back to interest charged in 2025.
     */
    const cashInterestBuckets = [];

    let paymentIndex = 0;

    let loanCurrentYearInterestPaid = 0;
    let loanPreviousYearsInterestPaid = 0;
    let loanTotalInterestPaid = 0;

    const loanEnd =
      getLoanEndDate(loan);

    // =========================================================================
    // APPLY PAYMENT
    // =========================================================================

    function applyPayment(payment) {
      let amountRemaining =
        Number(payment.amount) || 0;

      if (amountRemaining <= 0) {
        return;
      }

      const paymentDate =
        payment.date;

      let interestPaidThisPayment = 0;

      let currentYearInterestPaid = 0;
      let previousYearsInterestPaid = 0;

      const paidByChargeYear = {};

      /*
       * Interest is cleared oldest-first.
       *
       * Example:
       *
       * 2025 unpaid interest -> first
       * 2026 unpaid interest -> second
       * principal            -> last
       */
      for (const bucket of cashInterestBuckets) {
        if (amountRemaining <= 0) {
          break;
        }

        if (bucket.remaining <= 0) {
          continue;
        }

        const paidFromBucket =
          Math.min(
            amountRemaining,
            bucket.remaining
          );

        bucket.remaining -=
          paidFromBucket;

        amountRemaining -=
          paidFromBucket;

        interestPaidThisPayment +=
          paidFromBucket;

        paidByChargeYear[bucket.chargeYear] =
          (
            paidByChargeYear[bucket.chargeYear] ||
            0
          ) +
          paidFromBucket;

        if (
          bucket.chargeYear === reportYear
        ) {
          currentYearInterestPaid +=
            paidFromBucket;
        } else if (
          bucket.chargeYear < reportYear
        ) {
          previousYearsInterestPaid +=
            paidFromBucket;
        }
      }

      // ----------------------------------------------------------------------
      // REMAINING PAYMENT REDUCES PRINCIPAL
      // ----------------------------------------------------------------------

      const principalPaid =
        Math.min(
          amountRemaining,
          principal
        );

      principal = Math.max(
        0,
        principal - principalPaid
      );

      // ----------------------------------------------------------------------
      // REPORT ONLY PAYMENTS INSIDE REQUESTED PERIOD
      // ----------------------------------------------------------------------

      if (
        paymentDate < REPORT_START ||
        paymentDate > REPORT_END
      ) {
        return;
      }

      if (interestPaidThisPayment <= 0) {
        return;
      }

      const monthKey =
        getMonthKey(paymentDate);

      if (!monthlyTotals.has(monthKey)) {
        monthlyTotals.set(monthKey, {
          currentYear: 0,
          previousYears: 0,
          total: 0,
          byChargeYear: {}
        });
      }

      const month =
        monthlyTotals.get(monthKey);

      month.currentYear +=
        currentYearInterestPaid;

      month.previousYears +=
        previousYearsInterestPaid;

      month.total +=
        interestPaidThisPayment;

      for (
        const [chargeYear, amount]
        of Object.entries(paidByChargeYear)
      ) {
        month.byChargeYear[chargeYear] =
          (
            month.byChargeYear[chargeYear] ||
            0
          ) +
          amount;
      }

      loanCurrentYearInterestPaid +=
        currentYearInterestPaid;

      loanPreviousYearsInterestPaid +=
        previousYearsInterestPaid;

      loanTotalInterestPaid +=
        interestPaidThisPayment;

      paymentBreakdown.push({
        loanId,

        borrower:
          getBorrowerName(loan),

        paymentDate:
          new Date(paymentDate),

        paymentAmount:
          payment.amount,

        interestPaid:
          interestPaidThisPayment,

        currentYearInterestPaid,

        previousYearsInterestPaid,

        principalPaid,

        paidByChargeYear
      });
    }

    // =========================================================================
    // PROCESS 30-DAY LOAN CYCLES
    // =========================================================================

    let cycleDate =
      new Date(loanStart);

    let cycleNumber = 1;

    while (cycleDate <= loanEnd) {
      // ----------------------------------------------------------------------
      // GRACE PERIOD
      // ----------------------------------------------------------------------

      const graceEnd =
        new Date(cycleDate);

      graceEnd.setDate(
        graceEnd.getDate() +
        CONSTANTS.GRACE_PERIOD_DAYS
      );

      /*
       * From cycle 2 onwards, payments made within
       * the grace period are processed BEFORE
       * calculating this cycle's new interest.
       */
      if (cycleNumber !== 1) {
        while (
          paymentIndex < payments.length &&
          payments[paymentIndex].date <= graceEnd &&
          payments[paymentIndex].date <= loanEnd
        ) {
          applyPayment(
            payments[paymentIndex]
          );

          paymentIndex++;
        }
      }

      // ----------------------------------------------------------------------
      // 6 MONTH CASH-INTEREST / 6 MONTH POINTS SEQUENCE
      // ----------------------------------------------------------------------

      /*
       * Cycle 1  - 6  = cash interest ON
       * Cycle 7  - 12 = cash interest OFF
       * Cycle 13 - 18 = cash interest ON
       * Cycle 19 - 24 = cash interest OFF
       */
      const block =
        Math.floor(
          (cycleNumber - 1) / 6
        );

      const interestActive =
        block % 2 === 0;

      // ----------------------------------------------------------------------
      // COMPOUND CASH INTEREST
      // ----------------------------------------------------------------------

      if (
        interestActive &&
        principal > 0
      ) {
        /*
         * Compound only during cash-interest-active months.
         *
         * Previously unpaid cash interest remains part
         * of the interest-bearing balance.
         */
        const outstandingCashInterest =
          getOutstandingCashInterest(
            cashInterestBuckets
          );

        const interestBearingBalance =
          principal +
          outstandingCashInterest;

        const interestCharge =
          interestBearingBalance *
          rate;

        if (interestCharge > 0) {
          cashInterestBuckets.push({
            cycleNumber,

            chargeDate:
              new Date(cycleDate),

            chargeYear:
              cycleDate.getFullYear(),

            principalAtCharge:
              principal,

            outstandingInterestAtCharge:
              outstandingCashInterest,

            interestBearingBalance,

            originalAmount:
              interestCharge,

            remaining:
              interestCharge
          });
        }
      }

      // ----------------------------------------------------------------------
      // NEXT CYCLE
      // ----------------------------------------------------------------------

      const nextCycle =
        new Date(cycleDate);

      nextCycle.setDate(
        nextCycle.getDate() +
        CONSTANTS.ONE_MONTH_DAYS
      );

      // ----------------------------------------------------------------------
      // PAYMENTS AFTER GRACE PERIOD BUT BEFORE NEXT CYCLE
      // ----------------------------------------------------------------------

      while (
        paymentIndex < payments.length &&
        payments[paymentIndex].date < nextCycle &&
        payments[paymentIndex].date <= loanEnd
      ) {
        applyPayment(
          payments[paymentIndex]
        );

        paymentIndex++;
      }

      cycleDate =
        nextCycle;

      cycleNumber++;
    }

    // =========================================================================
    // FINAL PAYMENTS
    // =========================================================================

    while (
      paymentIndex < payments.length &&
      payments[paymentIndex].date <= loanEnd
    ) {
      applyPayment(
        payments[paymentIndex]
      );

      paymentIndex++;
    }

    // =========================================================================
    // PER-LOAN SUMMARY
    // =========================================================================

    const remainingCashInterest =
      getOutstandingCashInterest(
        cashInterestBuckets
      );

    loanContributions.push({
      loanId,

      borrower:
        getBorrowerName(loan),

      loanStart:
        new Date(loanStart),

      currentYearInterestPaid:
        loanCurrentYearInterestPaid,

      previousYearsInterestPaid:
        loanPreviousYearsInterestPaid,

      totalInterestPaid:
        loanTotalInterestPaid,

      remainingCashInterest,

      remainingPrincipal:
        principal
    });
  }

  // ==========================================================================
  // MONTHLY TOTALS
  // ==========================================================================

  console.log("\n");
  console.log(
    "================================================================================================================"
  );
  console.log(
    "MONTHLY INTEREST ACTUALLY PAID"
  );
  console.log(
    "================================================================================================================"
  );
  console.log(
    `Month | Charged ${reportYear} | Charged Before ${reportYear} | Total Interest Paid`
  );
  console.log(
    "----------------------------------------------------------------------------------------------------------------"
  );

  let currentYearTotal = 0;
  let previousYearsTotal = 0;
  let grandTotal = 0;

  const sortedMonths =
    Array.from(
      monthlyTotals.keys()
    ).sort();

  for (const monthKey of sortedMonths) {
    const row =
      monthlyTotals.get(monthKey);

    currentYearTotal +=
      row.currentYear;

    previousYearsTotal +=
      row.previousYears;

    grandTotal +=
      row.total;

    console.log(
      [
        monthKey,

        row.currentYear.toFixed(2),

        row.previousYears.toFixed(2),

        row.total.toFixed(2)
      ].join(" | ")
    );
  }

  // ==========================================================================
  // BREAKDOWN BY ORIGINAL CHARGE YEAR
  // ==========================================================================

  const totalsByChargeYear = {};

  for (
    const month of
    monthlyTotals.values()
  ) {
    for (
      const [chargeYear, amount]
      of Object.entries(
        month.byChargeYear
      )
    ) {
      totalsByChargeYear[chargeYear] =
        (
          totalsByChargeYear[chargeYear] ||
          0
        ) +
        amount;
    }
  }

  console.log("\n");
  console.log(
    "================================================================================================================"
  );
  console.log(
    "INTEREST PAID BY ORIGINAL CHARGE YEAR"
  );
  console.log(
    "================================================================================================================"
  );
  console.log(
    "Charge Year | Interest Paid During Report Period"
  );
  console.log(
    "----------------------------------------------------------------------------------------------------------------"
  );

  for (
    const chargeYear of
    Object.keys(
      totalsByChargeYear
    ).sort()
  ) {
    console.log(
      `${chargeYear} | ${totalsByChargeYear[chargeYear].toFixed(2)}`
    );
  }

  // ==========================================================================
  // PAYMENT-BY-PAYMENT DETAILS
  // ==========================================================================

  console.log("\n");
  console.log(
    "================================================================================================================"
  );
  console.log(
    "PAYMENT-BY-PAYMENT INTEREST BREAKDOWN"
  );
  console.log(
    "================================================================================================================"
  );
  console.log(
    `LoanID | Borrower | PaymentDate | Payment | Interest Paid | ${reportYear} Interest | Previous-Year Interest | Principal Paid`
  );

  for (
    const row of paymentBreakdown
  ) {
    console.log(
      [
        row.loanId,

        row.borrower,

        row.paymentDate
          .toISOString()
          .split("T")[0],

        row.paymentAmount
          .toFixed(2),

        row.interestPaid
          .toFixed(2),

        row.currentYearInterestPaid
          .toFixed(2),

        row.previousYearsInterestPaid
          .toFixed(2),

        row.principalPaid
          .toFixed(2)
      ].join(" | ")
    );
  }

  // ==========================================================================
  // PER-LOAN CONTRIBUTION
  // ==========================================================================

  console.log("\n");
  console.log(
    "================================================================================================================"
  );
  console.log(
    "PER-LOAN INTEREST PAID"
  );
  console.log(
    "================================================================================================================"
  );
  console.log(
    `LoanID | Borrower | Charged ${reportYear} | Previous Years | Total Interest Paid | Remaining Interest`
  );

  for (
    const row of loanContributions
  ) {
    console.log(
      [
        row.loanId,

        row.borrower,

        row.currentYearInterestPaid
          .toFixed(2),

        row.previousYearsInterestPaid
          .toFixed(2),

        row.totalInterestPaid
          .toFixed(2),

        row.remainingCashInterest
          .toFixed(2)
      ].join(" | ")
    );
  }

  // ==========================================================================
  // FINAL TOTALS
  // ==========================================================================

  console.log("\n");
  console.log(
    "================================================================================================================"
  );
  console.log(
    "FINAL TOTALS"
  );
  console.log(
    "================================================================================================================"
  );

  console.log(
    `Interest paid belonging to ${reportYear}:`,
    currentYearTotal.toFixed(2)
  );

  console.log(
    "Interest paid belonging to previous years:",
    previousYearsTotal.toFixed(2)
  );

  console.log(
    "Total interest actually paid:",
    grandTotal.toFixed(2)
  );

  console.log(
    "================================================================================================================"
  );

  // ==========================================================================
  // SKIP DIAGNOSTICS
  // ==========================================================================

  console.log("\n");
  console.log(
    "SKIP DIAGNOSTICS"
  );
  console.log(
    "----------------"
  );

  console.log(
    "Skipped by explicit ID:",
    skippedLoans
  );

  console.log(
    "Skipped by minimum loan start date:",
    skippedByMinStartDate
  );

  console.log(
    "Skipped by excluded start-date range:",
    skippedByStartDateRange
  );

  console.log(
    `Skipped because loan did not continue into ${reportYear}:`,
    skippedNotRelevantToYear
  );

  // ==========================================================================
  // SERIALIZABLE MONTHLY RETURN
  // ==========================================================================

  const monthly =
    sortedMonths.map(monthKey => {
      const row =
        monthlyTotals.get(monthKey);

      return {
        month:
          monthKey,

        currentYearInterestPaid:
          row.currentYear,

        previousYearsInterestPaid:
          row.previousYears,

        totalInterestPaid:
          row.total,

        byChargeYear:
          row.byChargeYear
      };
    });

  // ==========================================================================
  // RETURN
  // ==========================================================================

  return {
    reportYear,

    periodStart:
      REPORT_START,

    periodEnd:
      REPORT_END,

    monthly,

    totals: {
      currentYearInterestPaid:
        currentYearTotal,

      previousYearsInterestPaid:
        previousYearsTotal,

      totalInterestPaid:
        grandTotal,

      byChargeYear:
        totalsByChargeYear
    },

    paymentBreakdown,

    loanContributions,

    skipped: {
      explicitIds:
        skippedLoans,

      minimumStartDate:
        skippedByMinStartDate,

      excludedStartDateRange:
        skippedByStartDateRange,

      notRelevantToReportYear:
        skippedNotRelevantToYear
    }
  };
}

export async function getMonthlyLoanInterestChargedReport({
  reportYear = 2026,
  periodStart = null,
  periodEnd = null,
  asOfDate = DateUtil.getToday(),
  skipLoanIds = [],
  skipStartDateFrom = null,
  skipStartDateTo = null,
  minLoanStartDate = null,
  activeMembersOnly = true,
  loanType = null,
  statuses = null,
  includeCapitalizedInterest = false
} = {}) {

  const rate = Number(CONSTANTS.MONTHLY_LENDING_RATE);

  const cycleDays = Number(CONSTANTS.ONE_MONTH_DAYS);

  const graceDays = Number(CONSTANTS.GRACE_PERIOD_DAYS);

  const cashMonths = Number(
    CONSTANTS.ONE_YEAR_MONTH_THRESHOLD
  );

  const AS_OF = new Date(asOfDate);

  const REPORT_START = periodStart
    ? new Date(periodStart)
    : new Date(reportYear, 0, 1);

  REPORT_START.setHours(0, 0, 0, 0);

  const requestedEnd = periodEnd
    ? new Date(periodEnd)
    : new Date(reportYear, 11, 31);

  requestedEnd.setHours(23, 59, 59, 999);

  const REPORT_END = new Date(
    Math.min(requestedEnd.getTime(), AS_OF.getTime())
  );

  if (
    [AS_OF, REPORT_START, REPORT_END].some(
      date => Number.isNaN(date.getTime())
    ) ||
    REPORT_START > REPORT_END
  ) {
    throw new Error("Invalid reporting period.");
  }

  if (
    !Number.isFinite(rate) ||
    rate < 0 ||
    !Number.isFinite(cycleDays) ||
    cycleDays <= 0 ||
    !Number.isFinite(graceDays) ||
    graceDays < 0 ||
    !Number.isInteger(cashMonths) ||
    cashMonths < 1 ||
    cashMonths > 12
  ) {
    throw new Error("Invalid loan configuration.");
  }

  const MIN_LOAN_START_DATE = minLoanStartDate
    ? new Date(minLoanStartDate)
    : null;

  const SKIP_START_DATE_FROM = skipStartDateFrom
    ? new Date(skipStartDateFrom)
    : null;

  const SKIP_START_DATE_TO = skipStartDateTo
    ? new Date(skipStartDateTo)
    : null;

  const skip = new Set(
    (skipLoanIds || []).map(id => String(id).trim())
  );

  const allowedStatuses = statuses
    ? new Set(statuses)
    : null;

  // ============================================================
  // HELPERS
  // ============================================================

  const n = value =>
    Number.isFinite(Number(value)) ? Number(value) : 0;

  function getMonthKey(date) {
    return (
      `${date.getFullYear()}-` +
      `${String(date.getMonth() + 1).padStart(2, "0")}`
    );
  }

  function getBorrowerId(loan) {
    return String(
      loan.borrower?._id ??
      loan.borrower?.id ??
      ""
    );
  }

  function createTotals() {
    return {
      previousYear: 0,
      currentYear: 0,
      olderYears: 0,
      total: 0,
      byLoanYear: {}
    };
  }

  function addInterest(row, loanYear, amount) {

    if (loanYear === reportYear) {
      row.currentYear += amount;
    } else if (loanYear === reportYear - 1) {
      row.previousYear += amount;
    } else if (loanYear < reportYear - 1) {
      row.olderYears += amount;
    }

    row.total += amount;

    row.byLoanYear[loanYear] =
      (row.byLoanYear[loanYear] || 0) + amount;
  }

  function fmt(amount) {
    return Number(amount || 0).toLocaleString("en-US", {
      maximumFractionDigits: 0
    });
  }

  // ============================================================
  // REPORT STORAGE
  // ============================================================

  const monthlyTotals = new Map();

  const loanContributions = [];

  const chargeBreakdown = [];

  const skipped = {
    inactiveMembers: [],
    explicitIds: [],
    minimumStartDate: [],
    excludedStartDateRange: [],
    excludedStatuses: [],
    invalidLoans: []
  };

  const productionTotalsByLoanYear = {};

  // ============================================================
  // INITIALIZE REPORT MONTHS
  // ============================================================

  let monthCursor = new Date(
    REPORT_START.getFullYear(),
    REPORT_START.getMonth(),
    1
  );

  const finalMonth = new Date(
    REPORT_END.getFullYear(),
    REPORT_END.getMonth(),
    1
  );

  while (monthCursor <= finalMonth) {

    monthlyTotals.set(
      getMonthKey(monthCursor),
      createTotals()
    );

    monthCursor = new Date(
      monthCursor.getFullYear(),
      monthCursor.getMonth() + 1,
      1
    );
  }

  // ============================================================
  // FETCH MEMBERS
  // ============================================================

  const members = await UserServiceManager.getUsers();

  const memberMap = new Map(
    members.map(member => [
      String(member._id),
      member
    ])
  );

  const activeMemberIds = new Set(
    members
      .filter(member => member.isActive === true)
      .map(member => String(member._id))
  );

  // ============================================================
  // FETCH ALL LOANS
  // ============================================================

  const loans = [];

  let page = 1;
  const perPage = 100;

  while (true) {

    const batch = await LoansServiceManager.getLoans({

      ...(loanType ? { type: loanType } : {}),

      sort: {
        field: "_id",
        order: 1
      },

      pagination: {
        page,
        perPage
      }
    });

    if (!batch || !batch.length) {
      break;
    }

    loans.push(...batch);

    if (batch.length < perPage) {
      break;
    }

    page++;
  }

  // ============================================================
  // PROCESS EACH LOAN
  // ============================================================

  for (const loan of loans) {

    const loanId = String(
      loan._id ?? loan.id ?? loan.loanId ?? ""
    );

    if (!loanId) {
      skipped.invalidLoans.push(loanId);
      continue;
    }

    if (skip.has(loanId)) {
      skipped.explicitIds.push(loanId);
      continue;
    }

    if (
      allowedStatuses &&
      !allowedStatuses.has(loan.status)
    ) {
      skipped.excludedStatuses.push(loanId);
      continue;
    }

    const borrowerId = getBorrowerId(loan);

    if (
      activeMembersOnly &&
      !activeMemberIds.has(borrowerId)
    ) {
      skipped.inactiveMembers.push(loanId);
      continue;
    }

    let member = memberMap.get(borrowerId);

    if (!member && !activeMembersOnly && borrowerId) {

      member = await UserServiceManager.getUserById(
        borrowerId
      );

      memberMap.set(borrowerId, member);
    }

    member = member || loan.borrower || {};

    // ----------------------------------------------------------
    // LOAN START DATE
    // ----------------------------------------------------------

    const issueDate = loan.date || loan.earliestDate;

    const loanStart = new Date(issueDate);

    if (
      !issueDate ||
      Number.isNaN(loanStart.getTime()) ||
      loanStart > AS_OF
    ) {
      skipped.invalidLoans.push(loanId);
      continue;
    }

    if (
      MIN_LOAN_START_DATE &&
      loanStart < MIN_LOAN_START_DATE
    ) {
      skipped.minimumStartDate.push(loanId);
      continue;
    }

    if (
      SKIP_START_DATE_FROM &&
      SKIP_START_DATE_TO &&
      loanStart >= SKIP_START_DATE_FROM &&
      loanStart <= SKIP_START_DATE_TO
    ) {
      skipped.excludedStartDateRange.push(loanId);
      continue;
    }

    const loanYear = loanStart.getFullYear();

    // ----------------------------------------------------------
    // LOAN END DATE
    // ----------------------------------------------------------

    let loanEnd = new Date(AS_OF);

    if (
      loan.status === "Ended" &&
      loan.lastPaymentDate
    ) {

      const end = new Date(loan.lastPaymentDate);

      if (!Number.isNaN(end.getTime())) {

        loanEnd = new Date(
          Math.min(end.getTime(), AS_OF.getTime())
        );
      }
    }

    if (loanEnd < loanStart) {
      skipped.invalidLoans.push(loanId);
      continue;
    }

    // ==========================================================
    // STEP 1: GET ACTUAL PRODUCTION FIGURES
    // ==========================================================

    const points = n(member.points);

    // Exactly the same interest function used by
    // buildMemberLoanRecords()

    const productionResult =
      LoansServiceManager.calculateCashInterestDueAmount(
        loan,
        AS_OF,
        points
      );

    const interestDue = n(
      productionResult?.totalInterestDue
    );

    const paidInterest = Math.round(
      n(loan.interestAmount)
    );

    const expectedInterest = Math.ceil(
      interestDue
    );

    const productionInterest =
      paidInterest + expectedInterest;

    // ----------------------------------------------------------
    // OPTIONAL CAPITALIZED INTEREST
    // ----------------------------------------------------------

    const totalPayments = (loan.payments || [])
      .reduce(
        (sum, payment) =>
          sum + n(payment.amount),
        0
      );

    const capitalizedInterest =
      n(loan.principalLeft) +
      totalPayments -
      n(loan.amount) -
      n(loan.interestAmount);

    const effectiveInterest = Math.round(
      n(loan.principalLeft) +
      interestDue +
      totalPayments -
      n(loan.amount)
    );

    const reconciliationTarget =
      includeCapitalizedInterest
        ? effectiveInterest
        : productionInterest;

    // ----------------------------------------------------------
    // PRODUCTION TOTALS BY LOAN YEAR
    // ----------------------------------------------------------

    if (!productionTotalsByLoanYear[loanYear]) {

      productionTotalsByLoanYear[loanYear] = {
        numberOfLoans: 0,
        paidInterest: 0,
        expectedInterest: 0,
        productionInterest: 0,
        capitalizedInterest: 0,
        effectiveInterest: 0,
        reconciliationTarget: 0,
        allocatedInterest: 0
      };
    }

    const yearTotals =
      productionTotalsByLoanYear[loanYear];

    yearTotals.numberOfLoans++;

    yearTotals.paidInterest += paidInterest;

    yearTotals.expectedInterest += expectedInterest;

    yearTotals.productionInterest += productionInterest;

    yearTotals.capitalizedInterest += capitalizedInterest;

    yearTotals.effectiveInterest += effectiveInterest;

    yearTotals.reconciliationTarget +=
      reconciliationTarget;

    // ==========================================================
    // STEP 2: RECONSTRUCT HISTORICAL INTEREST
    // ==========================================================

    const payments = (loan.payments || [])
      .map(payment => ({
        amount: n(payment.amount),
        date: new Date(payment.date)
      }))
      .filter(payment =>
        payment.amount > 0 &&
        !Number.isNaN(payment.date.getTime()) &&
        payment.date <= loanEnd
      )
      .sort((a, b) => a.date - b.date);

    let principal = n(loan.amount);

    let outstandingInterest = 0;

    let paymentIndex = 0;

    let cycleNumber = 1;

    let cycleDate = new Date(loanStart);

    const reconstructedCharges = [];

    let reconstructedTotal = 0;

    // ----------------------------------------------------------
    // APPLY PAYMENT
    // ----------------------------------------------------------

    function applyPayment(payment) {

      let amountRemaining = payment.amount;

      const interestPaid = Math.min(
        amountRemaining,
        outstandingInterest
      );

      outstandingInterest -= interestPaid;

      amountRemaining -= interestPaid;

      principal = Math.max(
        0,
        principal - amountRemaining
      );
    }

    // ----------------------------------------------------------
    // PROCESS LOAN CYCLES
    // ----------------------------------------------------------

    while (cycleDate <= loanEnd) {

      // First month's interest is compulsory.
      // Later charges become due after the grace period.

      const chargeDate = new Date(cycleDate);

      if (cycleNumber !== 1) {

        chargeDate.setDate(
          chargeDate.getDate() + graceDays + 1
        );

        while (
          paymentIndex < payments.length &&
          payments[paymentIndex].date < chargeDate
        ) {

          applyPayment(payments[paymentIndex]);

          paymentIndex++;
        }
      }

      if (chargeDate > loanEnd) {
        break;
      }

      // Six cash-interest months, followed by
      // six points-interest months.

      const positionInYear =
        (cycleNumber - 1) % 12;

      const interestActive =
        positionInYear < cashMonths;

      if (interestActive && principal > 0) {

        const interestBearingBalance =
          principal + outstandingInterest;

        const interestCharge =
          interestBearingBalance * rate;

        outstandingInterest += interestCharge;

        reconstructedTotal += interestCharge;

        reconstructedCharges.push({
          date: new Date(chargeDate),
          month: getMonthKey(chargeDate),
          cycleNumber,
          principal,
          interestBearingBalance,
          originalInterest: interestCharge
        });
      }

      // --------------------------------------------------------
      // NEXT CYCLE
      // --------------------------------------------------------

      const nextCycle = new Date(cycleDate);

      nextCycle.setDate(
        nextCycle.getDate() + cycleDays
      );

      while (
        paymentIndex < payments.length &&
        payments[paymentIndex].date < nextCycle
      ) {

        applyPayment(payments[paymentIndex]);

        paymentIndex++;
      }

      cycleDate = nextCycle;

      cycleNumber++;
    }

    // ==========================================================
    // STEP 3: RECONCILE WITH PRODUCTION
    // ==========================================================

    const reconciliationDifference =
      reconciliationTarget - reconstructedTotal;

    const adjustmentFactor =
      reconstructedTotal > 0
        ? reconciliationTarget / reconstructedTotal
        : null;

    // Fallback for loans with production interest but
    // no reconstructed interest charges.

    if (
      reconstructedCharges.length === 0 &&
      reconciliationTarget !== 0
    ) {

      reconstructedCharges.push({
        date: new Date(loanStart),
        month: getMonthKey(loanStart),
        cycleNumber: 1,
        principal: n(loan.amount),
        interestBearingBalance: n(loan.amount),
        originalInterest: 0
      });
    }

    let allocatedLifetimeInterest = 0;

    let originalPeriodInterest = 0;

    let adjustedPeriodInterest = 0;

    // ==========================================================
    // STEP 4: DISTRIBUTE DIFFERENCE ACROSS MONTHS
    // ==========================================================

    for (
      let i = 0;
      i < reconstructedCharges.length;
      i++
    ) {

      const charge = reconstructedCharges[i];

      const isLastCharge =
        i === reconstructedCharges.length - 1;

      let adjustedInterest;

      if (isLastCharge) {

        // Assign any rounding remainder to the last
        // interest-charging month.

        adjustedInterest =
          reconciliationTarget -
          allocatedLifetimeInterest;

      } else if (reconstructedTotal > 0) {

        adjustedInterest = Math.round(
          charge.originalInterest *
          adjustmentFactor
        );

        // Avoid rounding beyond the remaining target.

        const remaining =
          reconciliationTarget -
          allocatedLifetimeInterest;

        adjustedInterest =
          reconciliationTarget >= 0
            ? Math.min(adjustedInterest, remaining)
            : Math.max(adjustedInterest, remaining);

      } else {

        adjustedInterest = 0;
      }

      allocatedLifetimeInterest += adjustedInterest;

      // Only include interest inside the requested period.

      if (
        charge.date < REPORT_START ||
        charge.date > REPORT_END
      ) {
        continue;
      }

      originalPeriodInterest +=
        charge.originalInterest;

      adjustedPeriodInterest +=
        adjustedInterest;

      const month =
        monthlyTotals.get(charge.month);

      if (month) {

        addInterest(
          month,
          loanYear,
          adjustedInterest
        );
      }

      chargeBreakdown.push({
        loanId,

        borrower:
          member.fullName ||
          loan.borrower?.name ||
          "",

        loanYear,

        chargeDate: charge.date,

        month: charge.month,

        cycleNumber: charge.cycleNumber,

        originalInterest:
          charge.originalInterest,

        adjustment:
          adjustedInterest -
          charge.originalInterest,

        adjustedInterest
      });
    }

    yearTotals.allocatedInterest +=
      allocatedLifetimeInterest;

    // ==========================================================
    // PER-LOAN CONTRIBUTION
    // ==========================================================

    loanContributions.push({

      loanId,

      borrower:
        member.fullName ||
        loan.borrower?.name ||
        "",

      loanYear,

      loanStart,

      status: loan.status,

      principalBorrowed:
        n(loan.amount),

      principalLeft:
        n(loan.principalLeft),

      paidInterest,

      expectedInterest,

      productionInterest,

      capitalizedInterest,

      effectiveInterest,

      reconciliationTarget,

      reconstructedTotal,

      reconciliationDifference,

      adjustmentFactor,

      allocatedLifetimeInterest,

      originalPeriodInterest,

      adjustedPeriodInterest,

      remainingReconciliationDifference:
        reconciliationTarget -
        allocatedLifetimeInterest
    });
  }

  // ============================================================
  // PREPARE MONTHLY REPORT
  // ============================================================

  const totals = createTotals();

  const monthly = Array.from(monthlyTotals.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, row]) => {

      totals.currentYear += row.currentYear;

      totals.previousYear += row.previousYear;

      totals.olderYears += row.olderYears;

      totals.total += row.total;

      for (
        const [year, amount]
        of Object.entries(row.byLoanYear)
      ) {

        totals.byLoanYear[year] =
          (totals.byLoanYear[year] || 0) +
          amount;
      }

      return {
        month,

        previousYearInterestCharged:
          row.previousYear,

        currentYearInterestCharged:
          row.currentYear,

        olderYearsInterestCharged:
          row.olderYears,

        totalInterestCharged:
          row.total,

        byLoanYear:
          row.byLoanYear
      };
    });

  // ============================================================
  // PRINT MONTHLY REPORT
  // ============================================================

  console.log("\n" + "=".repeat(120));

  console.log(
    `MONTHLY LOAN INTEREST CHARGED — ${reportYear}`
  );

  console.log(
    "Monthly allocation: reconstructed and reconciled estimates"
  );

  console.log("=".repeat(120));

  const monthlyTable = monthly.map(row => ({

    Month: row.month,

    [`${reportYear - 1} Loans`]:
      fmt(row.previousYearInterestCharged),

    [`${reportYear} Loans`]:
      fmt(row.currentYearInterestCharged),

    [`Before ${reportYear - 1}`]:
      fmt(row.olderYearsInterestCharged),

    Total:
      fmt(row.totalInterestCharged)
  }));

  monthlyTable.push({

    Month: "TOTAL",

    [`${reportYear - 1} Loans`]:
      fmt(totals.previousYear),

    [`${reportYear} Loans`]:
      fmt(totals.currentYear),

    [`Before ${reportYear - 1}`]:
      fmt(totals.olderYears),

    Total:
      fmt(totals.total)
  });

  console.table(monthlyTable);

  // ============================================================
  // PRODUCTION RECONCILIATION
  // ============================================================

  console.log("\nPRODUCTION INTEREST RECONCILIATION");

  console.table(

    Object.entries(productionTotalsByLoanYear)
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([year, row]) => ({

        Year: year,

        Loans: row.numberOfLoans,

        "Interest Paid":
          fmt(row.paidInterest),

        "Expected Interest":
          fmt(row.expectedInterest),

        "Production Total":
          fmt(row.productionInterest),

        "Capitalized Interest":
          fmt(row.capitalizedInterest),

        "Target":
          fmt(row.reconciliationTarget),

        "Allocated":
          fmt(row.allocatedInterest),

        "Difference":
          fmt(
            row.reconciliationTarget -
            row.allocatedInterest
          )
      }))
  );

  // ============================================================
  // DIAGNOSTICS
  // ============================================================

  console.log("\nREPORT CONFIGURATION");

  console.log("As Of:", AS_OF);

  console.log("Report Start:", REPORT_START);

  console.log("Report End:", REPORT_END);

  console.log("Loan Type:", loanType || "All");

  console.log("Active Members Only:", activeMembersOnly);

  console.log(
    "Include Capitalized Interest:",
    includeCapitalizedInterest
  );

  console.log("Loans Retrieved:", loans.length);

  console.log("Loans Included:", loanContributions.length);

  console.log("\nSKIP DIAGNOSTICS");

  console.table(
    Object.entries(skipped).map(([reason, ids]) => ({
      Reason: reason,
      Count: ids.length
    }))
  );

  // ============================================================
  // RETURN
  // ============================================================

  return {

    reportYear,

    asOfDate: AS_OF,

    periodStart: REPORT_START,

    periodEnd: REPORT_END,

    monthly,

    totals: {

      previousYearInterestCharged:
        totals.previousYear,

      currentYearInterestCharged:
        totals.currentYear,

      olderYearsInterestCharged:
        totals.olderYears,

      totalInterestCharged:
        totals.total,

      byLoanYear:
        totals.byLoanYear
    },

    productionTotalsByLoanYear,

    loanContributions,

    chargeBreakdown,

    skipped,

    allocationMethod:
      "Proportional reconciliation of historical estimates"
  };
}