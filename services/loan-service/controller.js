import * as Loans from "./service.js";
import * as Response from "../../utils/http-response-util.js";
import * as Users from "../user-service/service.js";
import { objectId } from "./schemas.js";
const number = (x) => (x === undefined ? undefined : Number(x));
export async function getLoans(req, res) {
  const { borrowerId, status, type, year, month, sortBy, sortOrder, page, perPage } = req.query;
  const loans = await Loans.getLoans({
    userId: borrowerId,
    status,
    type,
    year: number(year),
    month: number(month),
    sort: { field: sortBy, order: number(sortOrder) },
    pagination: { page: number(page), perPage: number(perPage) },
  });
  return Response.sendSuccess(loans, { req, res });
}
export async function approveLoan(req, res) {
  const { sources, confirmationToken } = req.body;
  const result = await Loans.approveLoan(req.params.id, req.user, sources, confirmationToken);
  if (result.requiresConfirmation)
    return res
      .status(409)
      .json({ error: "Terms changed. Confirm the revised quotation.", data: result });
  return Response.sendSuccess(result, { req, res });
}
export async function processLoanPayment(req, res) {
  const { paymentAmount, cashLocationId, paymentDate, reference } = req.body;
  const result = await Loans.processLoanPayment(
    req.params.id,
    paymentAmount,
    cashLocationId,
    req.user,
    paymentDate,
    reference ?? req.get("Idempotency-Key"),
  );
  return Response.sendSuccess(result, { req, res });
}
export const quote = async (req, res) =>
  Response.sendSuccess(
    req.query.amount == null && req.query.duration == null
      ? await Loans.getBorrowingPosition(req.params.borrowerId)
      : await Loans.getLoanQuote({ ...req.query, borrowerId: req.params.borrowerId }),
    { req, res },
  );
export const position = async (req, res) =>
  Response.sendSuccess(await Loans.getBorrowingPosition(req.params.borrowerId), { req, res });
export const summary = async (req, res) =>
  Response.sendSuccess(await Loans.getLoanSummary(req.params.id), { req, res });
export const statement = async (req, res) =>
  Response.sendSuccess(await Loans.getLoanStatement(req.params.id, req.query.asOf), { req, res });
export const activities = async (req, res) =>
  Response.sendSuccess(await Loans.getLoanActivities(req.params.id), { req, res });
export const breakdown = async (req, res) =>
  Response.sendSuccess(await Loans.getLoanInterestBreakdown(req.params.id, req.query.asOf), {
    req,
    res,
  });
export const updatePayment = async (req, res) =>
  Response.sendSuccess(
    await Loans.updateLoanPayment(req.params.id, req.params.paymentId, req.body, req.user),
    { req, res },
  );
export const deletePayment = async (req, res) =>
  Response.sendSuccess(
    await Loans.deleteLoanPayment(req.params.id, req.params.paymentId, req.body?.reason, req.user),
    { req, res },
  );
export function report(name) {
  return async (req, res) => Response.sendSuccess(await Loans[name](req.query), { req, res });
}
export async function getLoanById(req, res) {
  const { id: loanId } = req.params;
  const loan = await Loans.getLoanById(loanId);
  Response.sendSuccess(loan, { req, res });
}

export async function getLoanPayments(req, res) {
  const { id: loanId } = req.params;
  const payments = await Loans.getLoanPayments(loanId);
  Response.sendSuccess(payments, { req, res });
}

export async function getLoanPayment(req, res) {
  const { id: loanId, paymentId } = req.params;
  const payment = await Loans.getLoanPayment(loanId, paymentId);
  Response.sendSuccess(payment, { req, res });
}

export async function initiateLoan(req, res) {
  const { amount, duration, earliestDate, latestDate, date, borrowerId, loanType, comment } = req.body;
  const createdLoan = await Loans.initiateLoan({
    amount,
    duration,
    earliestDate: earliestDate ?? date,
    latestDate,
    borrowerId,
    loanType,
    comment,
    currentUser: req.user,
  });
  Response.sendSuccess(createdLoan, { req, res });
}

export async function cancelLoanRequest(req, res) {
  const { id: loanId } = req.params;
  const result = await Loans.cancelLoanRequest(loanId);
  Response.sendSuccess(result, { req, res });
}

export async function calculateTotalMonthsDue(req, res) {
  const { startDate, endDate } = req.body;
  const result = Loans.calculateTotalMonthsDue(new Date(startDate), new Date(endDate));
  Response.sendSuccess(result, { req, res });
}

export async function calculatePointMonthsAccrued(req, res) {
  const { loanStartDate, calculationEndDate } = req.body;
  const result = Loans.calculatePointMonthsAccrued(
    new Date(loanStartDate),
    new Date(calculationEndDate),
  );
  Response.sendSuccess(result, { req, res });
}

export async function calculateStandardLoanLimit(req, res) {
  const { borrowerId } = req.params;
  const limit = await Loans.calculateStandardLoanLimit(borrowerId);
  Response.sendSuccess(limit, { req, res });
}

export async function getAggregatedLoanInterestByPeriod(req, res) {
  const { memberIds, periodStart, periodEnd } = req.body;
  const interest = await Loans.getAggregatedLoanInterestByPeriod({
    memberIds,
    userId: req.body.userId,
    periodStart: new Date(periodStart),
    periodEnd: new Date(periodEnd),
  });
  Response.sendSuccess(interest, { req, res });
}

export async function getLoanEffectiveEndDate(req, res) {
  const { loanId, currentCalculationDate } = req.body;
  const loan = await Loans.getLoanById(loanId);
  const result = Loans.getLoanEffectiveEndDate(loan, new Date(currentCalculationDate));
  Response.sendSuccess(result, { req, res });
}

export async function getLimitMultiplier(req, res) {
  const { interestPaid, currentSavings } = req.body;
  const multiplier = Loans.getLimitMultiplier(interestPaid, currentSavings);
  Response.sendSuccess(multiplier, { req, res });
}

export async function calculateStandardLoanPrincipalPaid(req, res) {
  const { paymentAmount, totalInterestDue, principalLeft } = req.body;
  const distribution = Loans.calculateStandardLoanPrincipalPaid(
    paymentAmount,
    totalInterestDue,
    principalLeft,
  );
  Response.sendSuccess(distribution, { req, res });
}

export async function calculateTotalInterestDueAmount(req, res) {
  const { amount, startDate, dueDate } = req.body;
  const interest = Loans.calculateTotalInterestDueAmount(amount, new Date(startDate), new Date(dueDate));
  Response.sendSuccess(interest, { req, res });
}

export async function calculateCashInterestDueAmount(req, res) {
  const { loanId, dueDate, availablePoints } = req.body;
  const loan = await Loans.getLoanById(loanId);
  const result = Loans.calculateCashInterestDueAmount(loan, new Date(dueDate), availablePoints);
  Response.sendSuccess(result, { req, res });
}

export async function calculatePointsConsumed(req, res) {
  const { pointsInterestDueAmount } = req.body;
  const points = Loans.calculatePointsConsumed(pointsInterestDueAmount);
  Response.sendSuccess(points, { req, res });
}

export async function calculatePointsInterestDueAmount(req, res) {
  const { loanId, availablePoints, dueDate } = req.body;
  const loan = await Loans.getLoanById(loanId);
  const interest = Loans.calculatePointsInterestDueAmount(loan, availablePoints, new Date(dueDate));
  Response.sendSuccess(interest, { req, res });
}

export async function calculatePointsMonthsDue(req, res) {
  const { loanStartDate, lastPaymentDate, currentDueDate } = req.body;
  const months = Loans.calculatePointsMonthsDue(
    new Date(loanStartDate),
    new Date(lastPaymentDate),
    new Date(currentDueDate),
  );
  Response.sendSuccess(months, { req, res });
}

export async function calculateFreeLoanEligibility(req, res) {
  const { userId, requestedAmount, requestedPeriod } = req.body;
  const user = await Users.getUserById(objectId(userId));
  const eligibility = Loans.calculateFreeLoanEligibility(user, requestedAmount, requestedPeriod);
  Response.sendSuccess(eligibility, { req, res });
}

export async function calculateFreeLoanPrincipleLeft(req, res) {
  const { userId, loanId, paymentAmount, paymentDate } = req.body;
  const user = await Users.getUserById(objectId(userId));
  const loan = await Loans.getLoanById(loanId);
  const result = await Loans.calculateFreeLoanPrincipleLeft(
    user,
    loan,
    paymentAmount,
    new Date(paymentDate),
  );
  Response.sendSuccess(result, { req, res });
}

export async function calculateFreeLoanOverdueMetrics(req, res) {
  const { loanId, userId, paymentDate } = req.body;
  const loan = await Loans.getLoanById(loanId);
  const user = await Users.getUserById(objectId(userId));
  const metrics = await Loans.calculateFreeLoanOverdueMetrics(loan, user, new Date(paymentDate));
  Response.sendSuccess(metrics, { req, res });
}
