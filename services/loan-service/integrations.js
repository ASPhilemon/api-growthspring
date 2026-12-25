// Only this boundary depends on the surrounding application's financial writers.
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import * as DB from "../../utils/db-util.js";
import { BadRequestError, InternalServerError } from "../../utils/error-util.js";
import * as Users from "../user-service/service.js";
import * as Cash from "../cash-location-service/service.js";
import * as Deposits from "../deposit-service/service.js";
import * as Email from "../email-service/service.js";
import { check, points3 } from "./calculations.js";
import { actor } from "./schemas.js";
import { ZONE } from "./constants.js";

export async function transaction(work) {
  // The host transaction utility does not return its callback value.
  let result;
  await DB.transaction(async () => {
    try {
      result = await work(new Date());
    } catch (error) {
      // The host wraps nested Mongo errors. Preserve transient labels for the driver retry.
      let cause = error;
      while (cause.cause && cause.cause !== cause) cause = cause.cause;
      if (cause.hasErrorLabel?.("TransientTransactionError")) throw cause;
      if (error instanceof RangeError) throw new BadRequestError(error.message);
      throw error;
    }
  });
  return result;
}
export const member = (id) => Users.getUserById(id);
export function account(user) {
  return {
    savings: Math.round(user.permanentInvestment.amount),
    points: points3(user.points),
    paymentBehaviorBonus: user.paymentBehaviorBonus ?? 0,
  };
}
export async function applyBenefits(id, { points = 0, paymentBehaviorBonus = 0 } = {}) {
  // A zero-delta write also serializes concurrent approvals for this borrower.
  if (typeof Users.applyLoanBenefits !== "function")
    throw new InternalServerError("Install user-service.applyLoanBenefits before enabling loan writes");
  return Users.applyLoanBenefits(id, { points: points3(points), paymentBehaviorBonus });
}
export async function updateUnits(user, remaining, date) {
  check(remaining >= 0, "Insufficient temporary units");
  await Users.updateTemporaryInvestment(user._id, {
    deltaUnits: remaining - user.temporaryInvestment.units,
    newUnitsDate: date,
  });
}
export async function disburse(sources) {
  for (const source of sources) await Cash.addToCashLocation(String(source.id), -source.amount);
}
function cashDeltas(before, after) {
  const deltas = new Map();
  function add(p, sign) {
    const id = String(p.location);
    deltas.set(id, (deltas.get(id) ?? 0) + sign * p.amount);
  }
  for (const p of before) add(p, -1);
  for (const p of after) add(p, 1);
  return deltas;
}
const depositActor = (user) => ({ _id: String(actor(user).id), fullName: user.fullName });
function unchanged(a, b) {
  return (
    a &&
    b &&
    a.excessDeposit?.amount === b.excessDeposit?.amount &&
    String(a.location) === String(b.location) &&
    +new Date(a.date) === +new Date(b.date)
  );
}
export async function reconcileCash(before, after, user, administrator) {
  const old = new Map(before.map((p) => [String(p._id), p]));
  const current = new Map(after.map((p) => [String(p._id), p]));
  const removed = before.filter((p) => p.excessDeposit && !unchanged(p, current.get(String(p._id))));
  const created = after.filter((p) => p.excessDeposit && !unchanged(p, old.get(String(p._id))));
  const deltas = cashDeltas(before, after);
  // Deposit service owns its portion of cash. It must handle savings,
  // units, original reward version and yearly totals in the same session.
  if (removed.length || created.length) {
    if (typeof Deposits.replaceLoanExcess !== "function")
      throw new InternalServerError(
        "Install deposit-service.replaceLoanExcess before accepting excess payments",
      );
  }
  for (const [id, amount] of deltas) if (amount > 0) await Cash.addToCashLocation(id, amount);
  const replacements = [];
  for (const p of created) {
    const location = await Cash.getCashLocationById(String(p.location));
    p.excessDeposit.id ??= randomUUID();
    replacements.push({
      _id: p.excessDeposit.id,
      amount: p.excessDeposit.amount,
      date: p.date,
      source: "Excess Loan Payment",
      type: "Permanent",
      depositor: depositActor(user),
      cashLocation: { _id: String(p.location), name: location.name },
      recordedBy: depositActor(administrator),
    });
  }
  if (removed.length || created.length) {
    const previous = removed.map((p) => ({
      ...p.excessDeposit,
      date: p.date,
      cashLocationId: String(p.location),
    }));
    await Deposits.replaceLoanExcess({ userId: String(user._id), previous, replacements });
    check((await member(user._id)).permanentInvestment.amount >= 0, "Correction would overdraw savings");
  }
  for (const [id, amount] of deltas) if (amount < 0) await Cash.addToCashLocation(id, amount);
}
export async function notify({ loan, user, paid, balance }) {
  if (!user.email) return;
  const approval = !paid;
  const templateName = approval
    ? "loan-approved.ejs"
    : balance
      ? "loan-payment-confirmation.ejs"
      : "loan-cleared.ejs";
  const date = new Intl.DateTimeFormat("en-GB", { timeZone: ZONE }).format(paid?.date ?? loan.date);
  try {
    await Email.sendEmailWithTemplate({
      sender: "growthspring",
      recipient: user.email,
      templateName,
      subject: approval ? "Your loan was approved" : "Loan payment received",
      templatesPath: fileURLToPath(new URL("./email-templates/", import.meta.url)),
      templateData: {
        user_first_name: user.displayName || user.fullName,
        amount: loan.amount,
        duration: loan.duration,
        installment: loan.installmentAmount,
        amount_paid: paid?.amount,
        date,
        outstanding_debt: balance,
        excess: paid?.excessDeposit?.amount ?? 0,
        flat: loan.loanSystem === "flat",
        rate: loan.monthlyRate,
      },
    });
  } catch (error) {
    console.error("Loan notice failed after commit", String(loan._id), error.message);
  }
}
