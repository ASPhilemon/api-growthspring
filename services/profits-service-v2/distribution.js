import mongoose from "mongoose";
import { Units, Earnings, FundTransactions } from "./models.js";
import * as settings from "./settings.js";
import { getModel, loadPreview, distributions } from "./data.js";
import {
  requireValue,
  calendarDay,
  databaseDay,
  dateText,
  midnight,
} from "./dates.js";

export function validateChoices(report, choices) {
  requireValue(
    Array.isArray(choices) && choices.length === report.members.length,
    "Choose withdraw or re-invest for every member.",
  );
  const destinations = new Map();
  for (const choice of choices) {
    requireValue(
      ["withdraw", "re-invest"].includes(choice?.profitStatus),
      "Invalid profitStatus.",
    );
    requireValue(
      !destinations.has(choice.memberId),
      "Duplicate member choice.",
    );
    destinations.set(choice.memberId, choice.profitStatus);
  }
  for (const member of report.members) {
    requireValue(
      destinations.has(member.memberId),
      "Missing choice for " + member.memberName,
    );
    member.profitStatus = destinations.get(member.memberId);
  }
}

async function resetUnits(member, session) {
  const User = getModel(settings.userModelName);
  const changes = { "permanentInvestment.units": member.nextUnits };
  // Keep the exact stored timestamp for deposits made after the cutoff.
  if (member.unitsDate !== member.nextUnitsDate) {
    changes["permanentInvestment.unitsDate"] = midnight(
      calendarDay(member.nextUnitsDate),
    );
  }
  const result = await User.updateOne(
    { _id: member.memberId },
    { $set: changes },
    { session, runValidators: true },
  );
  requireValue(result.matchedCount === 1, "Member no longer exists.", 409);
}

async function reinvest(member, admin, locationId, date, session) {
  requireValue(
    settings.reinvestmentEnabled,
    "Connect the transactional Deposits Service before reinvesting.",
    503,
  );
  requireValue(
    mongoose.isObjectIdOrHexString(locationId),
    "Provide reinvestCashLocationId.",
  );
  const deposits = await import("../deposit-service/service.js");
  const deposit = {
    depositor: { _id: member.memberId, fullName: member.memberName },
    type: "Permanent",
    source: "Profits",
    date,
    amount: member.earnings,
    cashLocation: { _id: locationId, name: "Profit Re-Investment" },
    recordedBy: { _id: admin._id, fullName: admin.fullName },
  };
  await deposits.createDeposit(deposit, { session });

  const User = getModel(settings.userModelName);
  const user = await User.findById(member.memberId).session(session).lean();
  const savings = user.permanentInvestment;
  const days = databaseDay(date) - calendarDay(member.nextUnitsDate);
  const expectedUnits = member.nextUnits + days * member.amount;
  requireValue(
    savings.amount === member.amount + member.earnings &&
      savings.units === expectedUnits &&
      databaseDay(savings.unitsDate) === databaseDay(date),
    "Reinvestment did not update savings correctly.",
    409,
  );
}

async function saveMember(member, report, admin, locationId, date, session) {
  const record = {
    memberId: member.memberId,
    fullName: member.memberName,
    startDate: report.startDate,
    endDate: report.endDate,
    year: Number(report.endDate.slice(0, 4)),
  };
  await resetUnits(member, session);
  await Units.create([{ ...record, units: member.units }], { session });
  if (member.earnings === 0) return;

  const investing = member.profitStatus === "re-invest";
  if (investing) await reinvest(member, admin, locationId, date, session);
  const earning = {
    ...record,
    date,
    amount: member.earnings,
    source: "Permanent Savings",
    destination: investing ? "Re-Invested" : "Withdrawn",
    status: investing ? "Sent" : "Pending",
  };
  await Earnings.create([earning], { session });
}

export async function applyDistribution(request, submission, admin) {
  requireValue(
    settings.distributionEnabled &&
      Units.schema.path("memberId") &&
      Earnings.schema.path("memberId"),
    "Distribution requires the updated models and indexes. Preview is available.",
    503,
  );
  requireValue(admin?._id, "Authenticated administrator required.", 403);
  return mongoose.connection.transaction(async (session) => {
    // Never trust calculated amounts supplied by the client.
    const report = await loadPreview(request, session);
    requireValue(
      report.previewId === submission.previewId,
      "Figures changed. Preview again.",
      409,
    );
    requireValue(
      report.canApply,
      "Check the period start, completed days and reconciled units.",
      409,
    );
    validateChoices(report, submission.membersProfitStatus);
    const date = new Date();
    const nextStart = dateText(request.stop);
    const runs = distributions();
    await runs.updateOne(
      { _id: "open-period" },
      { $set: { nextStart } },
      { upsert: true, session },
    );

    const summary = {
      withdrawalDue: 0,
      reinvestedAmount: 0,
      clubTax: report.clubTax,
      totalAllocated: report.amountForDistribution,
    };
    for (const member of report.members) {
      await saveMember(
        member,
        report,
        admin,
        submission.reinvestCashLocationId,
        date,
        session,
      );
      if (member.profitStatus === "re-invest")
        summary.reinvestedAmount += member.earnings;
      else summary.withdrawalDue += member.earnings;
    }
    requireValue(
      summary.reinvestedAmount + summary.withdrawalDue ===
        report.amountForDistribution,
      "Unbalanced distribution.",
      409,
    );
    if (report.clubTax > 0) {
      const tax = {
        name: "Tax",
        date,
        amount: report.clubTax,
        transaction_type: "Income",
        reason: "Profits",
        recordedBy: { _id: admin._id, fullName: admin.fullName },
      };
      await FundTransactions.create([tax], { session });
    }
    await runs.insertOne(
      {
        _id: report.startDate,
        ...report,
        canApply: false,
        summary,
        date,
        appliedBy: admin._id,
      },
      { session },
    );
    return summary;
  });
}
