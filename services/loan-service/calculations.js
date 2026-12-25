import { rules, CURRENT_VERSION, DAY, RATE_SCALE, SYSTEM } from "./constants.js";

export const isFlat = (l) => l.type === "Standard" && l.loanSystem === SYSTEM;
export const sum = (items, fn) => items.reduce((total, item) => total + fn(item), 0);
export const points3 = (value) => Math.round(value * 1000) / 1000;
export function check(valid, message) {
  if (!valid) throw new RangeError(message);
}
export function money(value, name = "amount") {
  check(Number.isSafeInteger(value) && value >= 0, "Invalid whole UGX " + name);
  return value;
}
// EAT has no daylight saving time. Use civil dates for charges and grace.
export function day(value) {
  check(value != null && value !== "", "Date is required");
  const time = new Date(value).getTime();
  check(Number.isFinite(time), "Invalid date");
  return Math.floor((time + 10800000) / DAY);
}
export const atDay = (index) => new Date(index * DAY - 10800000);
export const plusDays = (date, days) => atDay(day(date) + days);
export const elapsed = (loan, date) => day(date) - day(loan.date);
export const rateUnits = (rate) => Math.round(rate * RATE_SCALE);

// Keep integer financial products exact even when amount × rate exceeds 2^53.
export function ratio(value, factor, divisor) {
  const n = BigInt(value) * BigInt(factor),
    d = BigInt(divisor);
  check(n >= 0n && d > 0n, "Invalid financial ratio");
  return money(Number((n + d / 2n) / d));
}
const scale = (value, multiplier) => ratio(value, rateUnits(multiplier), RATE_SCALE);
export const calculateBaseline = (savings, r = rules()) =>
  scale(money(savings, "savings"), r.baselineMultiplier);
export function calculateLoanLimit(
  { savings, paymentBehaviorBonus = 0, outstandingPrincipal = 0, outstandingInterest = 0 },
  r = rules(),
) {
  check(Number.isSafeInteger(paymentBehaviorBonus), "Invalid performance bonus");
  const baseline = calculateBaseline(savings, r);
  const fullLimit = money(baseline + Math.max(0, paymentBehaviorBonus));
  return {
    baseline,
    fullLimit,
    availableLimit: Math.max(0, fullLimit - money(outstandingPrincipal) - money(outstandingInterest)),
  };
}
export function calculateLoanRate({ fullLimit, points }, r = rules()) {
  if (!fullLimit) return null;
  const exposure = BigInt(money(fullLimit)) * BigInt(r.referenceMonths);
  const backing = BigInt(Math.max(0, Math.round(points * 1000))) * BigInt(r.pointValue);
  const reduction = (backing * BigInt(RATE_SCALE)) / (exposure * 1000n);
  return Math.max(rateUnits(r.lowerRate), rateUnits(r.upperRate) - Number(reduction)) / RATE_SCALE;
}
export function position(account, r = rules()) {
  const limits = calculateLoanLimit(account, r);
  const monthlyRate = calculateLoanRate({ ...limits, points: account.points }, r);
  return { ...account, ...limits, monthlyRate, minimumRate: r.lowerRate, maximumRate: r.upperRate };
}
export function contractualInterest({ amount, duration, monthlyRate }) {
  return ratio(amount, rateUnits(monthlyRate) * duration, RATE_SCALE);
}
export function calculateLoanTerms({ amount, duration }, member, version = CURRENT_VERSION) {
  const r = rules(version);
  check(
    money(amount) > 0 && Number.isInteger(duration) && duration >= 1 && duration <= r.referenceMonths,
    "Invalid amount or duration",
  );
  const monthlyRate = member.monthlyRate;
  check(
    monthlyRate != null && monthlyRate >= r.lowerRate && monthlyRate <= r.upperRate,
    "No borrowing capacity",
  );
  const totalInterest = contractualInterest({ amount, duration, monthlyRate });
  const grossInterest = contractualInterest({ amount, duration, monthlyRate: r.upperRate });
  const discount = grossInterest - totalInterest;
  const pointsRequired = points3(discount / r.pointValue);
  check(
    Math.round(pointsRequired * r.pointValue) === discount,
    "Discount cannot be represented in points",
  );
  const totalRepayment = money(amount + totalInterest);
  return {
    amount,
    duration,
    rulesVersion: version,
    monthlyRate,
    monthlyInterest: totalInterest / duration,
    grossInterest,
    discount,
    pointsRequired,
    totalInterest,
    totalRepayment,
    suggestedInstallment: ratio(totalRepayment, 1, duration),
    availableLimit: member.availableLimit,
    eligible: amount <= member.availableLimit && pointsRequired <= Math.max(0, member.points),
  };
}

export const maturityDays = (l) => l.duration * rules(l.rulesVersion).monthDays;
export function cutoffDays(l) {
  const r = rules(l.rulesVersion);
  return Math.max(r.minimumClassificationMonth, l.duration + r.extraMonths) * r.monthDays;
}
export function calculateLoanStatus(l, date) {
  if (l.status !== "Ongoing" || !isFlat(l)) return l.status;
  if (elapsed(l, date) >= cutoffDays(l)) return "Bad";
  return elapsed(l, date) > maturityDays(l) + rules(l.rulesVersion).graceDays ? "Overdue" : "Ongoing";
}
export function calculateLoanDuration(l, date) {
  const days = elapsed(l, date);
  if (days < 0) return 0;
  return Math.min(l.duration, Math.max(1, Math.ceil(days / rules(l.rulesVersion).monthDays)));
}
export const cumulativeInterest = (l, month) => ratio(contractualInterest(l), month, l.duration);
export const monthInterest = (l, m) => cumulativeInterest(l, m) - cumulativeInterest(l, m - 1);
export const calculateInterestCharged = (l, date) =>
  cumulativeInterest(l, calculateLoanDuration(l, date));
export const interestPaid = (p) => sum(p.interest ?? [], (a) => a.amount);
export const remainingInterest = (l) => contractualInterest(l) - sum(l.payments, interestPaid);
export const calculateOutstandingDebt = (l) => l.principalLeft + remainingInterest(l);
export const receipt = (p) => p.amount + (p.excessDeposit?.amount ?? 0);
export const paymentOrder = (a, b) =>
  day(a.date) - day(b.date) ||
  new Date(a.recordedAt) - new Date(b.recordedAt) ||
  String(a._id).localeCompare(String(b._id));

// Allocate the oldest outstanding loan months first. A zero principal alone never closes a loan.
export function allocatePayment(l, amount, date, paidByMonth) {
  if (!paidByMonth) {
    paidByMonth = [];
    for (const p of l.payments ?? [])
      for (const a of p.interest) paidByMonth[a.month] = (paidByMonth[a.month] ?? 0) + a.amount;
  }
  check(money(amount) > 0 && elapsed(l, date) >= 0, "Payment must be positive and on or after approval");
  const through = calculateLoanDuration(l, date);
  const interest = [];
  let left = amount;
  function payMonths(first, last) {
    for (let month = first; month <= last && left; month++) {
      const due = monthInterest(l, month) - (paidByMonth[month] ?? 0);
      const paid = Math.min(left, money(due));
      if (paid) interest.push({ month, amount: paid });
      left -= paid;
    }
  }
  payMonths(1, through);
  const principalPaid = Math.min(left, l.principalLeft);
  left -= principalPaid;
  payMonths(through + 1, l.duration);
  check(amount === left + principalPaid + sum(interest, (a) => a.amount), "Unbalanced payment");
  return { amount: amount - left, principalPaid, interest, excessAmount: left };
}
export function replay(l, inputs) {
  const payments = [],
    paid = [];
  let principalLeft = l.amount;
  for (const input of [...inputs].sort(paymentOrder)) {
    const { amount, principalPaid, interest, excessAmount } = allocatePayment(
      { ...l, principalLeft },
      input.received,
      input.date,
      paid,
    );
    const { _id, date, recordedAt, location, updatedBy, reference } = input;
    const p = { _id, date, recordedAt, location, updatedBy, reference, amount, principalPaid, interest };
    if (excessAmount) p.excessDeposit = { id: input.excessDeposit?.id, amount: excessAmount };
    payments.push(p);
    for (const a of interest) paid[a.month] = (paid[a.month] ?? 0) + a.amount;
    principalLeft -= principalPaid;
  }
  const loan = { ...l, payments, principalLeft };
  const balance = calculateOutstandingDebt(loan);
  check(
    balance === l.amount + contractualInterest(l) - sum(payments, (p) => p.amount),
    "Ledger mismatch",
  );
  loan.status = balance === 0 ? "Ended" : "Ongoing";
  loan.settlement = balance === 0 ? calculateSettlementBonus(loan) : undefined;
  return loan;
}
export function settlementPayment(l) {
  return l.payments.findLast((p) => p.amount > 0);
}
export function calculateMoneyDays(l) {
  return money(
    sum(l.payments, (p) => p.principalPaid * elapsed(l, p.date)),
    "principal-days",
  );
}
export function calculateSettlementBonus(l) {
  check(calculateOutstandingDebt(l) === 0, "Outstanding debt remains");
  const r = rules(l.rulesVersion),
    interest = contractualInterest(l);
  const onTime = elapsed(l, settlementPayment(l).date) <= maturityDays(l) + r.graceDays;
  const onTimeBonus = onTime ? scale(interest, r.onTimeBonusMultiplier) : 0;
  const agreed = money(l.amount * maturityDays(l));
  const saved = Math.max(0, agreed - calculateMoneyDays(l));
  const earlyPaymentBonus = ratio(
    interest,
    BigInt(saved) * BigInt(rateUnits(r.earlyPaymentBonusMultiplier)),
    BigInt(agreed) * BigInt(RATE_SCALE),
  );
  const pointsRestored = points3(
    ((onTimeBonus + earlyPaymentBonus) * r.bonusPointsRestorationRate) / r.pointValue,
  );
  return { onTimeBonus, earlyPaymentBonus, pointsRestored };
}

// Grace applies once. The first entry is dated at maturity, after grace expires.
// Later entries use the balance at the end of each following 30-day boundary.
export function penaltyPeriods(l, asOf) {
  const r = rules(l.rulesVersion),
    periods = [];
  const days = elapsed(l, asOf);
  let debt = l.amount + contractualInterest(l),
    i = 0;
  for (let due = maturityDays(l); due < cutoffDays(l); due += r.monthDays) {
    const through = due + (due === maturityDays(l) ? r.graceDays : 0);
    if (days <= through) break;
    while (i < l.payments.length && elapsed(l, l.payments[i].date) <= through)
      debt -= l.payments[i++].amount;
    if (debt <= 0) break;
    periods.push({ date: plusDays(l.date, due), debt });
  }
  return periods;
}
export function calculatePenalty(debt, account, r = rules()) {
  const bonusDeducted = scale(debt, r.lateReduction);
  const { fullLimit } = calculateLoanLimit(account, r);
  const drop = Math.min(bonusDeducted, Math.max(0, account.paymentBehaviorBonus));
  const floorBacking = (fullLimit * r.referenceMonths * (r.upperRate - r.lowerRate)) / r.pointValue;
  const backing = Math.min(floorBacking, Math.max(0, account.points));
  const pointsDeducted = drop ? points3((backing * drop) / fullLimit) : 0;
  return { bonusDeducted, pointsDeducted };
}
export function benefits(l) {
  const s = l.settlement,
    penalties = l.penalties ?? [];
  return {
    paymentBehaviorBonus:
      (s?.onTimeBonus ?? 0) + (s?.earlyPaymentBonus ?? 0) - sum(penalties, (p) => p.bonusDeducted),
    points: points3((s?.pointsRestored ?? 0) - sum(penalties, (p) => p.pointsDeducted)),
  };
}
export function adjust(account, delta) {
  account.points = points3(account.points + delta.points);
  account.paymentBehaviorBonus += delta.paymentBehaviorBonus;
}
export function difference(a, b) {
  return {
    points: points3(a.points - b.points),
    paymentBehaviorBonus: a.paymentBehaviorBonus - b.paymentBehaviorBonus,
  };
}
// Retain the original assessment basis for corrections after later deposits.
// A catch-up with no earlier assessment uses the member's posting-time position.
export function reassess(previous, next, account, now) {
  const old = previous.penalties ?? [],
    byDate = new Map(old.map((p) => [day(p.date), p]));
  const penalties = [],
    running = { ...account };
  const undone = { points: 0, paymentBehaviorBonus: 0 };
  const prior = benefits(previous);
  adjust(running, difference({ points: 0, paymentBehaviorBonus: 0 }, prior));
  for (const period of penaltyPeriods(next, now)) {
    const original = byDate.get(day(period.date));
    const basis = { ...(original?.basis ?? running) };
    if (original) adjust(basis, undone);
    const debit = calculatePenalty(period.debt, basis, rules(next.rulesVersion));
    const unchanged =
      original &&
      original.bonusDeducted === debit.bonusDeducted &&
      original.pointsDeducted === debit.pointsDeducted;
    penalties.push(unchanged ? original : { date: period.date, recordedAt: now, basis, ...debit });
    adjust(running, { points: -debit.pointsDeducted, paymentBehaviorBonus: -debit.bonusDeducted });
    adjust(undone, {
      points: (original?.pointsDeducted ?? 0) - debit.pointsDeducted,
      paymentBehaviorBonus: (original?.bonusDeducted ?? 0) - debit.bonusDeducted,
    });
  }
  const delta = difference(benefits({ ...next, penalties }), prior);
  return { penalties, delta };
}
