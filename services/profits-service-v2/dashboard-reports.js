import CONSTANTS from "../../src/config/constants.js";
import * as UserServiceManager from "../user-service/service.js";
import * as LoansServiceManager from "../loan-service/service.js";
import * as DateUtil from "../../utils/date-util.js";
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