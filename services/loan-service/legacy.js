// The untagged Standard portfolio uses the original compound calculation.
import CONSTANTS from "../../src/config/constants.js";
import { day, check } from "./calculations.js";
const {
  MONTHLY_LENDING_RATE: DEFAULT_RATE,
  ONE_MONTH_DAYS: MONTH_DAYS,
  ONE_YEAR_MONTH_THRESHOLD: CASH_MONTHS,
  GRACE_PERIOD_DAYS: GRACE_DAYS,
  POINTS_VALUE_PER_UNIT: POINT_VALUE,
} = CONSTANTS;
const MONTHS_PER_YEAR = 12;
const getToday = () => new Date();
const elapsedDays = ({ startDate, endDate }) => day(endDate) - day(startDate);
function calculateTotalMonthsDue(period) {
  const days = Math.max(0, elapsedDays(period));
  const extraMonth = Number(days % MONTH_DAYS > GRACE_DAYS);
  return Math.floor(days / MONTH_DAYS) + extraMonth;
}

function chargedThrough({ startDate, endDate }) {
  return Math.max(1, calculateTotalMonthsDue({ startDate, endDate }));
}

function interestWindow({ payments, loanStartDate, lastPaymentDate, dueDate }) {
  const startDate = loanStartDate;
  const covered = payments === 0 ? 0 : chargedThrough({ startDate, endDate: lastPaymentDate });
  const through = chargedThrough({ startDate, endDate: dueDate });
  return { covered, months: Math.max(0, through - covered) };
}

function eligibleMonths(months) {
  const years = Math.floor(months / MONTHS_PER_YEAR);
  const remainder = months % MONTHS_PER_YEAR;
  return years * (MONTHS_PER_YEAR - CASH_MONTHS) + Math.max(0, remainder - CASH_MONTHS);
}

function calculatePointMonthsAccrued({ loanStartDate, calculationEndDate }) {
  const months = calculateTotalMonthsDue({ startDate: loanStartDate, endDate: calculationEndDate });
  return eligibleMonths(months);
}

function eligibleInWindow({ covered, months }) {
  return eligibleMonths(covered + months) - eligibleMonths(covered);
}

function calculatePointsMonthsDue({ loanStartDate, lastPaymentDate, currentDueDate, payments = 1 }) {
  const window = interestWindow({ payments, loanStartDate, lastPaymentDate, dueDate: currentDueDate });
  return eligibleInWindow(window);
}

function compoundRate({ months, monthlyRate = DEFAULT_RATE }) {
  return Math.expm1(months * Math.log1p(monthlyRate));
}

function calculateInterestForMonths({ principal, months, monthlyRate }) {
  const interest = principal * compoundRate({ months, monthlyRate });
  return Math.round(interest + Number.EPSILON * interest);
}

function calculateTotalInterestDueAmount(input) {
  const { months } = interestWindow(input);
  return calculateInterestForMonths({
    principal: input.amount,
    monthlyRate: input.monthlyRate,
    months,
  });
}

function calculatePointsConsumed(amount) {
  return amount / POINT_VALUE;
}

function interestBreakdown({ principal, covered, months, monthlyRate, availablePoints }) {
  let gross = 0;
  let eligible = 0;
  for (let index = 1; index <= months; index += 1) {
    const accrued = calculateInterestForMonths({ principal, months: index, monthlyRate });
    if (eligibleInWindow({ covered: covered + index - 1, months: 1 })) {
      eligible += accrued - gross;
    }
    gross = accrued;
  }
  const pointsValue = Math.floor(Math.max(0, availablePoints) * POINT_VALUE + 1e-7);
  const pointsInterestDue = Math.min(eligible, pointsValue);
  return {
    gross,
    pointsNeeded: calculatePointsConsumed(eligible),
    pointsSpent: calculatePointsConsumed(pointsInterestDue),
    pointsInterestDue,
    totalInterestDue: gross - pointsInterestDue,
  };
}

function currentWindow({ loan, dueDate }) {
  return interestWindow({
    payments: loan.payments.length,
    loanStartDate: loan.date,
    lastPaymentDate: loan.lastPaymentDate,
    dueDate,
  });
}

function calculateCashInterestDueAmount({ loan, dueDate = getToday(), availablePoints = 0 }) {
  const interest = interestBreakdown({
    ...currentWindow({ loan, dueDate }),
    principal: loan.principalLeft,
    monthlyRate: loan.monthlyRate,
    availablePoints,
  });
  return { ...interest, totalInterest: interest.totalInterestDue + loan.interestAmount };
}

function calculatePointsInterestDueAmount(input) {
  return calculateCashInterestDueAmount(input).pointsInterestDue;
}

function allocatePayment({ paymentAmount, totalInterestDue, principalLeft }) {
  const interestPaid = Math.min(paymentAmount, totalInterestDue);
  const remainder = paymentAmount - interestPaid;
  const principalPaid = Math.min(remainder, principalLeft);
  const capitalizedInterest = totalInterestDue - interestPaid;
  return {
    interestPaid,
    principalPaid,
    capitalizedInterest,
    excessAmount: remainder - principalPaid,
    balanceAfter: principalLeft - principalPaid + capitalizedInterest,
  };
}

function projectInstallment({ state, covered, installment, monthlyRate }) {
  const interest = interestBreakdown({
    principal: state.balance,
    availablePoints: state.pointsLeft,
    covered,
    months: 1,
    monthlyRate,
  });
  const split = allocatePayment({
    paymentAmount: installment,
    totalInterestDue: interest.totalInterestDue,
    principalLeft: state.balance,
  });
  return {
    balance: split.balanceAfter,
    pointsLeft: state.pointsLeft - interest.pointsSpent,
    pointsNeeded: state.pointsNeeded + interest.pointsNeeded,
    pointsSpent: state.pointsSpent + interest.pointsSpent,
    actualInterest: state.actualInterest + interest.totalInterestDue,
    finalInstallment: installment - split.excessAmount,
  };
}

function projectTerm({ terms, installment }) {
  let state = {
    balance: terms.loanAmount,
    pointsLeft: terms.borrowerPoints ?? 0,
    pointsNeeded: 0,
    pointsSpent: 0,
    actualInterest: 0,
  };
  for (let covered = 0; covered < terms.loanDuration; covered += 1) {
    state = projectInstallment({ state, covered, installment, monthlyRate: terms.monthlyRate });
  }
  return state;
}

function findInstallment(terms) {
  const firstInterest = calculateInterestForMonths({
    principal: terms.loanAmount,
    monthlyRate: terms.monthlyRate,
    months: 1,
  });
  let low = 0;
  let high = terms.loanAmount + firstInterest;
  if (!Number.isSafeInteger(high)) {
    throw new RangeError("The first installment exceeds safe UGX precision.");
  }
  while (low < high) {
    const installment = low + Math.floor((high - low) / 2);
    const { balance } = projectTerm({ terms, installment });
    if (balance > 0) {
      low = installment + 1;
    } else {
      high = installment;
    }
  }
  return low;
}

function calculateStandardLoanRequestMetrics(terms) {
  const values = [terms.loanAmount, terms.loanDuration];
  if (!values.every(Number.isSafeInteger) || Math.min(...values) <= 0) {
    throw new RangeError("Installments require whole positive UGX and months.");
  }
  const installmentAmount = findInstallment(terms);
  const projection = projectTerm({ terms, installment: installmentAmount });
  const totalRate = compoundRate({ months: terms.loanDuration, monthlyRate: terms.monthlyRate });
  return {
    totalRate,
    installmentAmount,
    finalInstallment: projection.finalInstallment,
    actualInterest: projection.actualInterest,
    pointsNeeded: projection.pointsNeeded,
    pointsSpent: projection.pointsSpent,
  };
}

function calculateLoanPointsNeeded(terms) {
  const { pointsNeeded, pointsSpent } = calculateStandardLoanRequestMetrics(terms);
  return { pointsNeeded, pointsSpent };
}

function calculateStandardPayment({ loan, borrowerUser, payment }) {
  const interest = calculateCashInterestDueAmount({
    loan,
    dueDate: payment.paymentDate,
    availablePoints: borrowerUser.points,
  });
  const allocation = allocatePayment({
    principalLeft: loan.principalLeft,
    totalInterestDue: interest.totalInterestDue,
    paymentAmount: payment.paymentAmount,
  });
  return {
    ...allocation,
    interestAccrued: interest.gross,
    interestPaidByPoints: interest.pointsInterestDue,
    pointsSpent: interest.pointsSpent,
    units:
      (loan.units ?? 0) + loan.principalLeft * (day(payment.paymentDate) - day(loan.lastPaymentDate)),
  };
}

export function getLimitMultiplier(interestPaid, currentSavings) {
  if (currentSavings <= 0) return CONSTANTS.INTEREST_MULTIPLIER_RULES.minMultiplier;

  const interestRatio = interestPaid / currentSavings;

  // If borrower paid little interest, they get the max multiplier
  if (interestRatio <= CONSTANTS.INTEREST_MULTIPLIER_RULES.minInterestRatio)
    return CONSTANTS.INTEREST_MULTIPLIER_RULES.maxMultiplier;

  // If borrower paid a lot of interest, they get the min multiplier
  if (interestRatio >= CONSTANTS.INTEREST_MULTIPLIER_RULES.maxInterestRatio)
    return CONSTANTS.INTEREST_MULTIPLIER_RULES.minMultiplier;

  // Linearly interpolate multiplier between max and min
  const ratioRange =
    CONSTANTS.INTEREST_MULTIPLIER_RULES.maxInterestRatio -
    CONSTANTS.INTEREST_MULTIPLIER_RULES.minInterestRatio;
  const multiplierRange =
    CONSTANTS.INTEREST_MULTIPLIER_RULES.maxMultiplier -
    CONSTANTS.INTEREST_MULTIPLIER_RULES.minMultiplier;
  const position = (CONSTANTS.INTEREST_MULTIPLIER_RULES.maxInterestRatio - interestRatio) / ratioRange;

  return (
    Math.round(100 * (CONSTANTS.INTEREST_MULTIPLIER_RULES.minMultiplier + multiplierRange * position)) /
    100
  );
}
export function accrued(loan, asOf) {
  if (day(asOf) < day(loan.date)) return 0;
  const payments = loan.payments.filter((p) => day(p.date) <= day(asOf));
  check(
    payments.every((p) => Number.isFinite(p.interestAccrued) && Number.isFinite(p.balanceAfter)),
    "Legacy interest history lacks verified allocations",
  );
  const last = payments.at(-1);
  return (
    payments.reduce((s, p) => s + p.interestAccrued, 0) +
    calculateCashInterestDueAmount({
      loan: {
        ...loan,
        payments,
        principalLeft: last?.balanceAfter ?? loan.amount,
        lastPaymentDate: last?.date ?? loan.date,
      },
      dueDate: asOf,
    }).gross
  );
}
export {
  calculateTotalMonthsDue,
  calculatePointMonthsAccrued,
  calculatePointsMonthsDue,
  calculateInterestForMonths,
  calculateTotalInterestDueAmount,
  calculatePointsConsumed,
  calculateCashInterestDueAmount,
  calculatePointsInterestDueAmount,
  allocatePayment,
  calculateStandardLoanRequestMetrics,
  calculateLoanPointsNeeded,
  calculateStandardPayment,
};
