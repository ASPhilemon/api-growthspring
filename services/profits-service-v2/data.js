import mongoose from "mongoose";
import * as settings from "./settings.js";
import { midnight, requireValue } from "./dates.js";
import { buildPreview } from "./preview.js";

export function distributions() {
  return mongoose.connection.collection("profit_distributions");
}

export function getModel(name) {
  if (mongoose.modelNames().includes(name)) return mongoose.model(name);
  const plural = name + "s";
  requireValue(
    mongoose.modelNames().includes(plural),
    "Check the registered model name for " + name + " in settings.js.",
    503,
  );
  return mongoose.model(plural);
}

// Loading records with the same session lets apply see a consistent snapshot.
// Preview can also run on a standalone MongoDB server without transactions.
export async function loadPreview(request, session = null) {
  const User = getModel(settings.userModelName);
  const Deposit = getModel(settings.depositModelName);
  const state = await distributions().findOne(
    { _id: "open-period" },
    { session },
  );
  const openStart = state?.nextStart ?? settings.firstStartDate;

  const members = await User.find({}, "_id fullName permanentInvestment")
    .session(session)
    .lean();
  const fromDate = midnight(request.start);
  const deposits = await Deposit.find(
    { date: { $gte: fromDate } },
    "_id depositor date amount type",
  )
    .session(session)
    .lean();

  const report = buildPreview(request, members, deposits, openStart);
  report.distributionEnabled = settings.distributionEnabled;
  report.reinvestmentEnabled = settings.reinvestmentEnabled;
  report.canApply = report.canApply && settings.distributionEnabled;
  return report;
}
