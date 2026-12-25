// Temporary savings buy money-days. Preserve separate reservation and usage counters.
import CONSTANTS from "../../src/config/constants.js";
import { day } from "./calculations.js";
import { allocatePayment } from "./legacy.js";
const { MONTHLY_LENDING_RATE: DEFAULT_RATE, ONE_MONTH_DAYS: MONTH_DAYS } = CONSTANTS;
const elapsedDays = ({ startDate, endDate }) => day(endDate) - day(startDate);
const getToday = () => new Date();
function moneyDays({ amount, days }) {
  return amount * days;
}

function requiredMoneyDays({ amount, duration }) {
  return moneyDays({ amount, days: duration * MONTH_DAYS });
}

function savingsUnitsAt({ user, date }) {
  const savings = user.temporaryInvestment;
  const days = elapsedDays({ startDate: savings.unitsDate, endDate: date });
  if (days < 0) {
    throw new RangeError("Temporary savings history is required for a backdated unit adjustment.");
  }
  return savings.units + moneyDays({ amount: savings.amount, days });
}

function calculateFreeLoanEligibility({ user, requestedAmount, requestedPeriod, date = getToday() }) {
  const availableUnits = savingsUnitsAt({ user, date });
  const requiredUnits = requiredMoneyDays({ amount: requestedAmount, duration: requestedPeriod });
  if (!(requiredUnits > 0)) {
    throw new RangeError("The reservation must consume positive money-days.");
  }
  return { availableUnits, requiredUnits, eligible: requiredUnits <= availableUnits };
}

function loanUnitsAt({ loan, date }) {
  const days = elapsedDays({ startDate: loan.lastPaymentDate, endDate: date });
  return (loan.units ?? 0) + moneyDays({ amount: loan.principalLeft, days });
}

function interestFromUnits({ units, monthlyRate = DEFAULT_RATE }) {
  return Math.round((units / MONTH_DAYS) * monthlyRate);
}

function calculateFreeLoanOverdueMetrics({ loan, user, paymentDate }) {
  const currentLoanUnits = loanUnitsAt({ loan, date: paymentDate });
  const reserved = loan.reservedUnits ?? requiredMoneyDays(loan);
  const excessUnits = Math.max(0, currentLoanUnits - reserved);
  const currentTempSavingsUnits = savingsUnitsAt({ user, date: paymentDate });
  const unitsSpent = Math.min(excessUnits, Math.max(0, currentTempSavingsUnits));
  const cashUnits = excessUnits - unitsSpent;
  return {
    currentLoanUnits,
    excessUnits,
    currentTempSavingsUnits,
    unitsSpent,
    cashUnits,
    cashInterest: interestFromUnits({ units: cashUnits, monthlyRate: loan.monthlyRate }),
  };
}

function reservationFor({ loan, borrower, date }) {
  const reservation = calculateFreeLoanEligibility({
    user: borrower,
    requestedAmount: loan.amount,
    requestedPeriod: loan.duration,
    date,
  });
  if (!reservation.eligible) {
    throw new RangeError("Insufficient temporary savings units for this loan.");
  }
  return reservation;
}

function freePaymentSplit({ loan, payment, interest = 0, units }) {
  const allocation = allocatePayment({
    paymentAmount: payment.paymentAmount,
    totalInterestDue: interest,
    principalLeft: loan.principalLeft,
  });
  return {
    ...allocation,
    interestAccrued: interest,
    interestPaidByPoints: 0,
    pointsSpent: 0,
    units: units ?? loanUnitsAt({ loan, date: payment.paymentDate }),
  };
}

function calculateFreePayment({ loan, borrowerUser, payment }) {
  if (payment.paymentAmount < loan.principalLeft) {
    return freePaymentSplit({ loan, payment });
  }
  const overdue = calculateFreeLoanOverdueMetrics({
    loan,
    user: borrowerUser,
    paymentDate: payment.paymentDate,
  });
  if (payment.paymentAmount < loan.principalLeft + overdue.cashInterest) {
    throw new RangeError("Settlement requires the principal and all uncovered cash interest.");
  }
  return {
    ...freePaymentSplit({
      loan,
      payment,
      interest: overdue.cashInterest,
      units: overdue.currentLoanUnits,
    }),
    unitsSpent: overdue.unitsSpent,
    remainingSavingsUnits: overdue.currentTempSavingsUnits - overdue.unitsSpent,
  };
}

export {
  calculateFreeLoanEligibility,
  calculateFreeLoanOverdueMetrics,
  calculateFreePayment,
  reservationFor,
  savingsUnitsAt,
  requiredMoneyDays,
};
