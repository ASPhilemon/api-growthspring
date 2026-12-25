import mongoose from "mongoose";
import { createHash } from "node:crypto";
import { NotFoundError } from "../../utils/error-util.js";
import { Loan, LoanActivity } from "./models.js";
import { SYSTEM, CURRENT_VERSION, rules } from "./constants.js";
import * as C from "./calculations.js";
import * as Legacy from "./legacy.js";
import * as Free from "./interest-free.js";
import * as Host from "./integrations.js";
import * as Input from "./schemas.js";

export * from "./reports.js";
const { check, sum, isFlat, day } = C;
const { actor, objectId, validate } = Input;
const { transaction, account, member, applyBenefits } = Host;
const PENDING = "Pending Approval";
const free = (l) => l.type === "Interest-Free";
function assertSystem(l) {
  check(!l.loanSystem || isFlat(l), "Unsupported loan system. Verify this contract before posting.");
  if (isFlat(l))
    check(Number.isInteger(l.rulesVersion) && rules(l.rulesVersion), "Missing contract rules");
}
async function load(id) {
  const loan = await Loan.findById(objectId(id));
  if (!loan) throw new NotFoundError("Loan not found");
  assertSystem(loan);
  return loan;
}
// Populate legacy response fields on a plain copy only.
function present(l) {
  if (!isFlat(l)) return l;
  const interest = C.contractualInterest(l);
  const last = l.payments.at(-1);
  return {
    ...l,
    rate: l.monthlyRate * l.duration,
    rateAfterDiscount: l.monthlyRate * l.duration,
    installmentAmount: Math.round((l.amount + interest) / l.duration),
    interestAmount: sum(l.payments, C.interestPaid),
    lastPaymentDate: last?.date ?? l.date,
    discount: (l.pointsSpent ?? 0) * rules(l.rulesVersion).pointValue,
  };
}
export async function getLoans(options = {}) {
  const { sort = {}, pagination = {}, filter = {}, ...props } = options;
  const result = await Loan.getFilteredLoans({
    ...filter,
    ...props,
    userId: props.userId ?? filter.userId ?? filter["borrower.id"],
    sortBy: sort.field || "date",
    order: sort.order ?? -1,
    page: pagination.page ?? 1,
    perPage: pagination.perPage ?? 2000,
  });
  return result.map(present);
}
export async function getLoanById(id) {
  return present((await load(id?.loanId ?? id)).toObject());
}
export async function getLoanPayments(id) {
  return (await getLoanById(id)).payments;
}
export async function getLoanPayment(id, paymentId) {
  const p = (await getLoanPayments(id)).find(
    (p) => p._id && String(p._id) === String(paymentId ?? id.paymentId),
  );
  if (!p) throw new NotFoundError("Payment not found");
  return p;
}
export function getLoanActivities(id) {
  return LoanActivity.find({ loanId: objectId(id) })
    .sort({ createdAt: 1, _id: 1 })
    .lean();
}
export async function getLoanSummary(id) {
  const loan = await getLoanById(id);
  const { totalInterestDue } = calculateCashInterestDueAmount(loan, new Date(), 0);
  return {
    loan,
    classification: C.calculateLoanStatus(loan, new Date()),
    outstandingInterest: totalInterestDue,
    outstandingPrincipal: loan.principalLeft,
    outstandingDebt: loan.principalLeft + totalInterestDue,
  };
}

async function assess(doc, user, now, post) {
  const l = doc.toObject();
  const result = C.reassess(l, l, account(user), now);
  const added = result.penalties.length - (l.penalties?.length ?? 0);
  if (added > 0) {
    if (post) {
      doc.penalties = result.penalties;
      await applyBenefits(user._id, result.delta);
      await doc.save();
    }
    C.adjust(user, result.delta);
  }
  return added;
}
async function borrowingPosition(user, now, post = false) {
  const loans = await Loan.find({ "borrower.id": user._id, type: "Standard", status: "Ongoing" }).sort({
    date: 1,
    _id: 1,
  });
  let outstandingPrincipal = 0,
    outstandingInterest = 0;
  for (const doc of loans) {
    assertSystem(doc);
    const l = doc.toObject();
    if (isFlat(l)) await assess(doc, user, now, post);
    outstandingPrincipal += l.principalLeft;
    outstandingInterest += isFlat(l)
      ? C.remainingInterest(l)
      : Legacy.calculateCashInterestDueAmount({ loan: l, dueDate: now, availablePoints: 0 }).gross;
  }
  return C.position({
    ...account(user),
    outstandingPrincipal: Math.round(outstandingPrincipal),
    outstandingInterest: Math.round(outstandingInterest),
  });
}
async function borrower(id) {
  const value = await member(objectId(id));
  return { ...(value.toObject?.() ?? value), ...account(value) };
}
export async function getBorrowingPosition(id) {
  return transaction(async (now) => borrowingPosition(await borrower(id), now));
}
export const getBorrowingQuote = ({ borrowerId }) => getBorrowingPosition(borrowerId);
export async function getLoanQuote({ borrowerId, amount, duration }) {
  return C.calculateLoanTerms(
    { amount: Number(amount), duration: Number(duration) },
    await getBorrowingPosition(borrowerId),
  );
}
export async function calculateStandardLoanLimit(userId) {
  const result = await getBorrowingPosition(userId);
  const date = new Date();
  const since = C.plusDays(date, -365);
  const paid = await Loan.aggregate([
    {
      $match: {
        "borrower.id": objectId(userId),
        type: "Standard",
        status: { $in: ["Ended", "Ongoing"] },
      },
    },
    { $unwind: "$payments" },
    { $match: { "payments.date": { $gte: since, $lte: date } } },
    {
      $group: {
        _id: null,
        paid: { $sum: { $ifNull: ["$payments.interestPaid", { $sum: "$payments.interest.amount" }] } },
        missing: {
          $sum: {
            $cond: [
              { $or: [{ $isArray: "$payments.interest" }, { $isNumber: "$payments.interestPaid" }] },
              0,
              1,
            ],
          },
        },
      },
    },
  ]);
  return {
    ...result,
    loanLimit: result.availableLimit,
    loanMultiplier: result.savings ? result.fullLimit / result.savings : null,
    interestPaidInLastYear: paid[0]?.missing ? null : (paid[0]?.paid ?? 0),
    historyComplete: !paid[0]?.missing,
  };
}
export async function assessOverdueLoans() {
  let assessed = 0;
  const errors = [];
  const cursor = Loan.find({
    loanSystem: SYSTEM,
    status: "Ongoing",
    type: "Standard",
    date: { $lte: new Date() },
  })
    .select("_id date duration rulesVersion penalties.date")
    .sort({ date: 1, _id: 1 })
    .lean()
    .cursor();
  for await (const candidate of cursor) {
    const { _id } = candidate;
    try {
      // Skip immature or already assessed loans before opening a transaction.
      const r = rules(candidate.rulesVersion);
      const applied = candidate.penalties?.length ?? 0;
      const due = C.maturityDays(candidate) + (applied ? applied * r.monthDays : r.graceDays);
      if (due >= C.cutoffDays(candidate) || C.elapsed(candidate, new Date()) <= due) continue;
      assessed += await transaction(async (now) => {
        const doc = await load(_id);
        if (doc.status !== "Ongoing") return 0;
        if (C.penaltyPeriods(doc.toObject(), now).length <= (doc.penalties?.length ?? 0)) return 0;
        return assess(doc, await borrower(doc.borrower.id), now, true);
      });
    } catch (e) {
      errors.push({ loanId: String(_id), message: e.message });
    }
  }
  if (errors.length) throw new AggregateError(errors, "Some overdue assessments failed");
  return assessed;
}
export async function initiateLoan(
  amount,
  duration,
  earliestDate,
  borrowerId,
  currentUser,
  loanType,
  comment,
) {
  const req =
    typeof amount === "object"
      ? amount
      : { amount, duration, earliestDate, borrowerId, currentUser, loanType, comment };
  const data = validate(Input.request, {
    amount: req.amount,
    duration: req.duration,
    earliestDate: req.earliestDate ?? req.date,
    latestDate: req.latestDate,
    borrowerId: String(req.borrowerId),
    loanType: req.loanType,
    comment: req.comment,
  });
  return transaction(async (now) => {
    const user = await borrower(data.borrowerId);
    const l = {
      ...data,
      status: PENDING,
      type: data.loanType,
      latestDate: data.latestDate ?? data.earliestDate,
      principalLeft: data.amount,
      borrower: actor(user),
      initiatedBy: actor(req.currentUser),
    };
    if (free(l)) {
      Free.reservationFor({ loan: l, borrower: user, date: now });
      Object.assign(l, {
        rate: 0,
        interestAmount: 0,
        units: 0,
        pointsSpent: 0,
        installmentAmount: Math.round(l.amount / l.duration),
      });
    } else {
      const terms = C.calculateLoanTerms(l, await borrowingPosition(user, now));
      check(terms.eligible, "Insufficient available limit");
      Object.assign(l, {
        loanSystem: SYSTEM,
        rulesVersion: terms.rulesVersion,
        monthlyRate: terms.monthlyRate,
      });
    }
    return present((await Loan.create(l)).toObject());
  });
}
function confirmation(id, t) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        String(id),
        t.rulesVersion,
        t.amount,
        t.duration,
        t.monthlyRate,
        t.totalInterest,
        t.pointsRequired,
      ]),
    )
    .digest("hex");
}
async function approveFlat(doc, user, now, accepted) {
  const pos = await borrowingPosition(user, now, true);
  const terms = C.calculateLoanTerms(doc, pos);
  check(terms.eligible, "Insufficient available limit or points");
  const token = confirmation(doc._id, terms);
  const changed = doc.monthlyRate !== terms.monthlyRate || doc.rulesVersion !== CURRENT_VERSION;
  if ((changed || accepted != null) && accepted !== token) {
    return { requiresConfirmation: true, quote: terms, confirmationToken: token };
  }
  doc.set({
    rulesVersion: CURRENT_VERSION,
    monthlyRate: terms.monthlyRate,
    pointsAtApproval: pos.points,
    bonusAtApproval: pos.paymentBehaviorBonus,
    availableLimitAtApproval: pos.availableLimit,
    pointsSpent: terms.pointsRequired,
  });
  await applyBenefits(user._id, { points: -terms.pointsRequired });
}
export async function approveLoan(loanId, approvedBy, sources, confirmationToken) {
  const req = loanId?.loanId ? loanId : { loanId, approvedBy, sources, confirmationToken };
  check(Array.isArray(req.sources) && req.sources.every((s) => s?.id), "Funding sources are required");
  const funding = validate(
    Input.funding,
    req.sources.map((s) => ({ id: String(s.id), amount: s.amount })),
  );
  const result = await transaction(async (now) => {
    const doc = await load(req.loanId);
    check(doc.status === PENDING, "Only pending loans can be approved");
    check(sum(funding, (s) => s.amount) === doc.amount, "Funding must equal principal");
    const user = await borrower(doc.borrower.id);
    if (isFlat(doc)) {
      const revision = await approveFlat(doc, user, now, req.confirmationToken);
      if (revision) return revision;
    } else {
      doc.lastPaymentDate = now;
      doc.pointsSpent = 0;
      if (free(doc)) {
        const reservation = Free.reservationFor({ loan: doc, borrower: user, date: now });
        await Host.updateUnits(user, reservation.availableUnits - reservation.requiredUnits, now);
        doc.reservedUnits = reservation.requiredUnits;
        doc.units = 0;
      } else {
        const pos = await borrowingPosition(user, now, true);
        check(doc.amount <= pos.availableLimit, "Insufficient available limit");
        await applyBenefits(user._id);
      }
    }
    await Host.disburse(funding);
    doc.set({
      date: now,
      approvedBy: actor(req.approvedBy),
      sources: funding,
      worthAtLoan: user.permanentInvestment.amount,
      status: "Ongoing",
    });
    await doc.save();
    return { loan: present(doc.toObject()), user };
  });
  if (result.requiresConfirmation) return result;
  await Host.notify(result);
  return result.loan;
}
export async function cancelLoanRequest(id) {
  return transaction(async () => {
    const doc = await load(id?.loanId ?? id);
    check(doc.status === PENDING, "Only pending loans can be cancelled");
    doc.status = "Cancelled";
    await doc.save();
    return { msg: "Loan request cancelled successfully." };
  });
}

function auditState(l) {
  return {
    payments: l.payments,
    penalties: l.penalties,
    settlement: l.settlement,
    principalLeft: l.principalLeft,
    status: l.status,
  };
}
function recordedInputs(l) {
  return l.payments.map((p) => ({ ...p, received: C.receipt(p) }));
}
// Approval terms never change. Reverse only the net difference in awards and penalties.
async function rebuild(doc, inputs, user, admin, now, change) {
  const previous = doc.toObject();
  const updated = C.replay(previous, inputs);
  await Host.reconcileCash(previous.payments, updated.payments, user, admin);
  // A reopened loan cannot rely on savings from an excess just reversed.
  const basis =
    updated.status === "Ongoing" && previous.payments.some((p) => p.excessDeposit)
      ? await member(user._id)
      : user;
  const { penalties, delta } = C.reassess(previous, updated, account(basis), now);
  if (delta.points || delta.paymentBehaviorBonus) await applyBenefits(user._id, delta);
  doc.set({
    payments: updated.payments,
    penalties: penalties.length ? penalties : undefined,
    settlement: updated.settlement,
    principalLeft: updated.principalLeft,
    status: updated.status,
  });
  await doc.save();
  if (change) {
    await LoanActivity.create({
      ...change,
      loanId: doc._id,
      performedBy: actor(admin),
      previous: auditState(previous),
      updated: auditState(doc.toObject()),
    });
  }
}
async function postOldPayment(doc, input, user, admin) {
  const loan = doc.toObject();
  check(
    day(input.date) >= day(loan.lastPaymentDate ?? loan.date),
    "Legacy payments require chronological posting",
  );
  const context = {
    loan,
    borrowerUser: user,
    payment: { paymentDate: input.date, paymentAmount: input.received },
  };
  if (free(loan))
    check(
      Number.isFinite(loan.reservedUnits),
      "Verify the original money-day reservation before posting",
    );
  const split = free(loan)
    ? Free.calculateFreePayment(context)
    : Legacy.calculateStandardPayment(context);
  if (split.unitsSpent > 0) await Host.updateUnits(user, split.remainingSavingsUnits, input.date);
  if (split.pointsSpent) await applyBenefits(user._id, { points: -split.pointsSpent });
  const p = {
    ...input,
    amount: input.received - split.excessAmount,
    principalPaid: split.principalPaid,
    interestPaid: split.interestPaid,
    pointsSpent: split.pointsSpent,
    interestPaidByPoints: split.interestPaidByPoints,
    interestAccrued: split.interestAccrued,
    capitalizedInterest: split.capitalizedInterest,
    balanceAfter: split.balanceAfter,
    unitsSpent: split.unitsSpent,
  };
  if (split.excessAmount) p.excessDeposit = { amount: split.excessAmount };
  await Host.reconcileCash([], [p], user, admin);
  doc.payments.push(p);
  doc.set({
    principalLeft: split.balanceAfter,
    interestAmount: (loan.interestAmount ?? 0) + split.interestPaid,
    interestAccrued: (loan.interestAccrued ?? 0) + split.interestAccrued,
    units: split.units,
    pointsSpent: C.points3((loan.pointsSpent ?? 0) + split.pointsSpent),
    lastPaymentDate: p.date,
  });
  if (split.balanceAfter === 0) doc.status = "Ended";
  await doc.save();
}
function validDate(doc, date, now) {
  check(day(date) >= day(doc.date), "Payment predates loan approval");
  check(day(date) <= day(now) && date <= now, "Future payments are not allowed");
}
export async function processLoanPayment(
  loanId,
  paymentAmount,
  cashLocationId,
  currentUser,
  paymentDate,
  reference,
) {
  const req = loanId?.loanId
    ? loanId
    : { loanId, paymentAmount, cashLocationId, currentUser, paymentDate, reference };
  const data = validate(Input.payment, {
    paymentAmount: req.paymentAmount,
    cashLocationId: String(req.cashLocationId),
    paymentDate: req.paymentDate,
    reference: req.reference,
  });
  const result = await transaction(async (now) => {
    const doc = await load(req.loanId);
    const l = doc.toObject();
    if (data.reference) {
      const existing = l.payments.find((p) => p.reference === data.reference);
      if (existing) {
        check(
          C.receipt(existing) === data.paymentAmount &&
            String(existing.location) === data.cashLocationId &&
            +existing.date === +data.paymentDate,
          "Transaction reference already used for a different payment",
        );
        return { duplicate: true, paid: existing };
      }
      check(
        !(await LoanActivity.exists({ loanId: l._id, retiredReference: data.reference })),
        "Transaction reference was reversed",
      );
    }
    check(l.status === "Ongoing", "Only ongoing loans accept payments");
    validDate(l, data.paymentDate, now);
    const user = await borrower(l.borrower.id);
    const input = {
      _id: new mongoose.Types.ObjectId(),
      date: data.paymentDate,
      recordedAt: now,
      location: objectId(data.cashLocationId),
      received: data.paymentAmount,
      reference: data.reference,
      updatedBy: actor(req.currentUser),
    };
    if (isFlat(l)) {
      const inputs = recordedInputs(l);
      const backdated =
        inputs.some((p) => C.paymentOrder(input, p) < 0) ||
        (l.penalties ?? []).some((p) => day(p.recordedAt) >= day(input.date));
      const change = backdated
        ? { action: "Backdated payment", paymentId: input._id, reason: "Reallocation by effective date" }
        : null;
      await rebuild(doc, [...inputs, input], user, req.currentUser, now, change);
    } else await postOldPayment(doc, input, user, req.currentUser);
    const loan = doc.toObject();
    const paid = loan.payments.find((p) => String(p._id) === String(input._id));
    return {
      loan,
      user,
      paid,
      balance: isFlat(loan) ? C.calculateOutstandingDebt(loan) : loan.principalLeft,
    };
  });
  if (!result.duplicate) await Host.notify(result);
  return result.paid;
}
async function correct(loanId, paymentId, patch, admin, remove) {
  return transaction(async (now) => {
    const doc = await load(loanId);
    check(
      isFlat(doc) && ["Ended", "Ongoing"].includes(doc.status),
      "Only new Standard payments have a complete replay history",
    );
    const inputs = recordedInputs(doc.toObject());
    const index = inputs.findIndex((p) => String(p._id) === String(paymentId));
    check(index >= 0, "Unknown payment");
    const p = inputs[index];
    check(typeof patch.reason === "string" && patch.reason.trim(), "Correction reason is required");
    if (remove) inputs.splice(index, 1);
    else {
      const data = validate(Input.correction, patch);
      p.received = data.paymentAmount ?? p.received;
      p.date = data.paymentDate ?? p.date;
      p.location = objectId(data.cashLocationId ?? p.location);
      validDate(doc, p.date, now);
    }
    await rebuild(doc, inputs, await borrower(doc.borrower.id), admin, now, {
      paymentId: p._id,
      action: remove ? "Payment reversed" : "Payment corrected",
      reason: patch.reason.trim(),
      retiredReference: remove ? p.reference : undefined,
    });
    return present(doc.toObject());
  });
}
export const updateLoanPayment = (id, paymentId, patch, admin) =>
  correct(id, paymentId, patch, admin, false);
export const deleteLoanPayment = (id, paymentId, reason, admin) =>
  correct(id, paymentId, { reason }, admin, true);

// Existing service and controller signatures. The multiplier helper is for legacy callers only.
export const getLimitMultiplier = Legacy.getLimitMultiplier;
export const calculatePointsConsumed = Legacy.calculatePointsConsumed;
export const calculateTotalMonthsDue = (startDate, endDate) =>
  Legacy.calculateTotalMonthsDue({ startDate, endDate });
export const calculatePointMonthsAccrued = (loanStartDate, calculationEndDate) =>
  Legacy.calculatePointMonthsAccrued({ loanStartDate, calculationEndDate });
export const calculatePointsMonthsDue = (loanStartDate, lastPaymentDate, currentDueDate) =>
  Legacy.calculatePointsMonthsDue({ loanStartDate, lastPaymentDate, currentDueDate });
export const calculateStandardLoanPrincipalPaid = (paymentAmount, totalInterestDue, principalLeft) =>
  Legacy.allocatePayment({ paymentAmount, totalInterestDue, principalLeft });
export const calculateStandardLoanRequestMetrics = (loanAmount, loanDuration, borrowerPoints) =>
  Legacy.calculateStandardLoanRequestMetrics({ loanAmount, loanDuration, borrowerPoints });
export const calculateLoanPointsNeeded = (loanAmount, loanDuration, borrowerPoints) =>
  Legacy.calculateLoanPointsNeeded({ loanAmount, loanDuration, borrowerPoints });
export function calculateTotalInterestDueAmount(...args) {
  if (args.length === 3)
    return Legacy.calculateTotalInterestDueAmount({
      amount: Number(args[0]),
      loanStartDate: args[1],
      dueDate: args[2],
      payments: 0,
    });
  const [payments, amount, lastPaymentDate, loanStartDate, dueDate] = args;
  return Legacy.calculateTotalInterestDueAmount({
    payments: Array.isArray(payments) ? payments.length : payments,
    amount,
    lastPaymentDate,
    loanStartDate,
    dueDate,
  });
}
export function calculateCashInterestDueAmount(loan, dueDate = new Date(), availablePoints = 0) {
  if (loan?.loan) return calculateCashInterestDueAmount(loan.loan, loan.dueDate, loan.availablePoints);
  assertSystem(loan);
  if (!isFlat(loan) && !free(loan) && loan.status === "Ongoing")
    return Legacy.calculateCashInterestDueAmount({ loan, dueDate, availablePoints });
  const totalInterest = isFlat(loan) ? C.contractualInterest(loan) : (loan.interestAmount ?? 0);
  const totalInterestDue =
    isFlat(loan) &&
    loan.date &&
    ["Ongoing", "Ended"].includes(loan.status) &&
    day(dueDate) >= day(loan.date)
      ? totalInterest -
        sum(
          loan.payments.filter((p) => day(p.date) <= day(dueDate)),
          C.interestPaid,
        )
      : 0;
  return {
    totalInterest,
    totalInterestDue,
    gross: totalInterestDue,
    pointsNeeded: 0,
    pointsSpent: 0,
    pointsInterestDue: 0,
  };
}
export const calculatePointsInterestDueAmount = (loan, points, date) =>
  calculateCashInterestDueAmount(loan, date, points).pointsInterestDue;
export function calculateFreeLoanEligibility(user, requestedAmount, requestedPeriod) {
  const units = Free.savingsUnitsAt({ user, date: new Date() });
  return {
    loanPeriodLimit: requestedAmount > 0 ? Math.round(units / requestedAmount) : 0,
    loanLimit: requestedPeriod > 0 ? Math.round(units / requestedPeriod) : 0,
  };
}
export const calculateFreeLoanOverdueMetrics = (loan, user, paymentDate) =>
  Free.calculateFreeLoanOverdueMetrics({ loan, user, paymentDate });
export const calculateFreeLoanPrincipleLeft = (user, loan, paymentAmount, paymentDate) =>
  Free.calculateFreePayment({ loan, borrowerUser: user, payment: { paymentAmount, paymentDate } })
    .balanceAfter;
export const calculateFreeLoanPrincipalLeft = calculateFreeLoanPrincipleLeft;
export const getLoanEffectiveEndDate = (loan, currentCalculationDate) =>
  loan.status === "Ended"
    ? new Date(Math.min(+new Date(currentCalculationDate), +new Date(loan.lastPaymentDate)))
    : currentCalculationDate;
