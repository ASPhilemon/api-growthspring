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

  Validator.required({ periodStart, periodEnd, asOfDate });

  const rate = CONSTANTS.MONTHLY_LENDING_RATE;

  const startMonth = new Date(periodStart);
  startMonth.setDate(1);

  const endMonth = new Date(periodEnd);
  endMonth.setDate(1);

  const AS_OF = new Date(asOfDate);

  // if current month → stop at previous month
  const lastCompleteMonth = new Date(AS_OF.getFullYear(), AS_OF.getMonth(), 0);

  const effectiveEndMonth =
    endMonth >= lastCompleteMonth ? lastCompleteMonth : endMonth;

  const skip = new Set(skipLoanIds.map(String));

  const loans = await LoansServiceManager.getLoans({
    type: "Standard"
  });

  const monthlyTotals = new Map();

  console.log("\n====================================================================================================");
  console.log("PER LOAN MONTHLY INTEREST CHART");
  console.log("====================================================================================================");
  console.log("LoanID | LoanDate | Month | Cycle | ChargeDate | Principal | Interest");

  for (const loan of loans) {

    const loanId = String(loan._id || loan.id);

    if (skip.has(loanId)) continue;

    const loanStart = new Date(loan.date);

    if (
      minLoanStartDate &&
      loanStart < minLoanStartDate
    ) {
      continue;
    }

    if (
      skipStartDateFrom &&
      skipStartDateTo &&
      loanStart >= skipStartDateFrom &&
      loanStart <= skipStartDateTo
    ) {
      continue;
    }

    let principal = Number(loan.amount) || 0;
    let interestDue = 0;

    const payments = (loan.payments || [])
      .map(p => ({
        amount: Number(p.amount),
        date: new Date(p.date)
      }))
      .sort((a,b)=>a.date-b.date);

    const loanEnd =
      loan.status === "Ended" && loan.lastPaymentDate
        ? new Date(loan.lastPaymentDate)
        : AS_OF;

    let cycleDate = new Date(loanStart);
    let cycleNumber = 1;
    let paymentIndex = 0;

    while (cycleDate <= loanEnd) {

      const monthKey = `${cycleDate.getFullYear()}-${String(cycleDate.getMonth()+1).padStart(2,'0')}`;

      // stop if beyond reporting window
      const cycleMonthDate = new Date(cycleDate.getFullYear(), cycleDate.getMonth(), 1);
      if (cycleMonthDate > effectiveEndMonth) break;

      const principalAtStart = principal;

      const graceEnd = new Date(cycleDate);
      graceEnd.setDate(graceEnd.getDate() + 7);

      if (cycleNumber !== 1) {
        while (
          paymentIndex < payments.length &&
          payments[paymentIndex].date <= graceEnd
        ) {

          let payment = payments[paymentIndex].amount;

          const interestPaid = Math.min(payment, interestDue);
          interestDue -= interestPaid;
          payment -= interestPaid;

          principal = Math.max(0, principal - payment);

          paymentIndex++;
        }
      }

      // 6 ON / 6 OFF rule
      const block = Math.floor((cycleNumber - 1) / 6);
      const interestActive = block % 2 === 0;

      let interestCharge = 0;

      if (interestActive) {
        interestCharge = principal * rate;
        interestDue += interestCharge;
      }

      console.log([
        loanId,
        loanStart.toISOString().split("T")[0],
        monthKey,
        cycleNumber,
        cycleDate.toISOString().split("T")[0],
        principalAtStart.toFixed(2),
        interestCharge.toFixed(2)
      ].join(" | "));

      // aggregate monthly totals ONLY within requested period
      if (cycleMonthDate >= startMonth && cycleMonthDate <= effectiveEndMonth) {
        monthlyTotals.set(
          monthKey,
          (monthlyTotals.get(monthKey) || 0) + interestCharge
        );
      }

      const nextCycle = new Date(cycleDate);
      nextCycle.setDate(nextCycle.getDate() + 30);

      while (
        paymentIndex < payments.length &&
        payments[paymentIndex].date < nextCycle
      ) {

        let payment = payments[paymentIndex].amount;

        const interestPaid = Math.min(payment, interestDue);
        interestDue -= interestPaid;
        payment -= interestPaid;

        principal = Math.max(0, principal - payment);

        paymentIndex++;
      }

      cycleDate = nextCycle;
      cycleNumber++;
    }
  }

  console.log("\n====================================================================================================");
  console.log("MONTHLY TOTAL INTEREST");
  console.log("====================================================================================================");
  console.log("Month | Total Interest");

  let finalTotal = 0;

  const sortedMonths = Array.from(monthlyTotals.keys()).sort();

  for (const m of sortedMonths) {
    const val = monthlyTotals.get(m);
    finalTotal += val;

    console.log(`${m} | ${val.toFixed(2)}`);
  }

  console.log("\n====================================================================================================");
  console.log("FINAL TOTAL:", finalTotal.toFixed(2));
  console.log("====================================================================================================\n");

  return {
    monthlyTotals,
    total: finalTotal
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
