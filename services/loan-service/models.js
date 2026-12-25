import mongoose from "mongoose";
import { ZONE, SYSTEM, RULES } from "./constants.js";
import { atDay, day, check } from "./calculations.js";
const { Schema } = mongoose;
const { ObjectId, Mixed } = Schema.Types;
const required = (type) => ({ type, required: true });
const actor = new Schema({ id: required(ObjectId), name: required(String) }, { _id: false });
const allocation = new Schema({ month: required(Number), amount: required(Number) }, { _id: false });
const payment = new Schema(
  {
    // Explicit IDs for new payments only. Reading old payments must not invent IDs.
    _id: ObjectId,
    date: required(Date),
    recordedAt: Date,
    reference: String,
    amount: required(Number),
    location: required(ObjectId),
    updatedBy: required(actor),
    principalPaid: Number,
    interest: { type: [allocation], default: undefined },
    excessDeposit: {
      type: new Schema({ id: required(String), amount: required(Number) }, { _id: false }),
    },
    // Legacy and interest-free breakdowns, absent on new Standard loans.
    interestPaid: Number,
    interestPaidByPoints: Number,
    interestAccrued: Number,
    capitalizedInterest: Number,
    balanceAfter: Number,
    pointsSpent: Number,
    unitsSpent: Number,
  },
  { _id: false },
);
const penalty = new Schema(
  {
    date: required(Date),
    recordedAt: required(Date),
    bonusDeducted: required(Number),
    pointsDeducted: required(Number),
    basis: { points: Number, paymentBehaviorBonus: Number, savings: Number },
  },
  { _id: false },
);
const settlement = new Schema(
  {
    onTimeBonus: required(Number),
    earlyPaymentBonus: required(Number),
    pointsRestored: required(Number),
  },
  { _id: false },
);
const loanSchema = new Schema(
  {
    loanSystem: String,
    rulesVersion: Number,
    monthlyRate: Number,
    duration: required(Number),
    amount: required(Number),
    type: required(String),
    status: {
      type: String,
      required: true,
      enum: ["Pending Approval", "Ongoing", "Ended", "Cancelled"],
    },
    date: Date,
    earliestDate: required(Date),
    latestDate: required(Date),
    borrower: required(actor),
    initiatedBy: required(actor),
    approvedBy: actor,
    comment: String,
    worthAtLoan: Number,
    bonusAtApproval: Number,
    pointsAtApproval: Number,
    availableLimitAtApproval: Number,
    pointsSpent: Number,
    principalLeft: required(Number),
    sources: [{ id: required(ObjectId), amount: required(Number) }],
    payments: [payment],
    penalties: { type: [penalty], default: undefined },
    settlement,
    rate: Number,
    lastPaymentDate: Date,
    units: Number,
    reservedUnits: Number,
    rateAfterDiscount: Number,
    discount: Number,
    pointsWorthBought: Number,
    pointsAccrued: Number,
    interestAccrued: Number,
    interestAmount: Number,
    installmentAmount: Number,
    actualDuration: Number,
    pointsRequired: Number,
  },
  { timestamps: true, optimisticConcurrency: true },
);
loanSchema.index({ "borrower.id": 1, status: 1, type: 1 });
loanSchema.index({ loanSystem: 1, status: 1, date: 1 });
const activitySchema = new Schema(
  {
    loanId: required(ObjectId),
    paymentId: required(ObjectId),
    action: required(String),
    performedBy: required(actor),
    reason: required(String),
    previous: required(Mixed),
    updated: Mixed,
    retiredReference: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
activitySchema.index({ loanId: 1, createdAt: 1 });
activitySchema.index({ loanId: 1, retiredReference: 1 });

// Filter classifications before pagination. Missing tags belong to legacy loans.
function delinquency(status) {
  const today = atDay(day(new Date())).getTime();
  return {
    $or: Object.entries(RULES).map(([version, r]) => {
      const age = {
        $floor: {
          $divide: [
            {
              $subtract: [
                today,
                { $toLong: { $dateTrunc: { date: "$date", unit: "day", timezone: ZONE } } },
              ],
            },
            86400000,
          ],
        },
      };
      const term = { $multiply: ["$duration", r.monthDays] };
      const bad = {
        $multiply: [
          { $max: [r.minimumClassificationMonth, { $add: ["$duration", r.extraMonths] }] },
          r.monthDays,
        ],
      };
      return {
        rulesVersion: Number(version),
        loanSystem: SYSTEM,
        status: "Ongoing",
        $expr:
          status === "Bad"
            ? { $gte: [age, bad] }
            : { $and: [{ $gt: [age, { $add: [term, r.graceDays] }] }, { $lt: [age, bad] }] },
      };
    }),
  };
}
loanSchema.statics.getFilteredLoans = async function ({
  userId,
  year,
  month,
  type,
  status,
  order = -1,
  sortBy = "date",
  page = 1,
  perPage = 2000,
} = {}) {
  const match = {};
  if (userId) {
    check(typeof userId === "string" || userId instanceof mongoose.Types.ObjectId, "Invalid member");
    if (mongoose.isObjectIdOrHexString(userId))
      match["borrower.id"] = new mongoose.Types.ObjectId(userId);
    else match["borrower.name"] = userId;
  }
  if (type) {
    check(typeof type === "string", "Invalid type");
    match.type = type;
  }
  if (status === "Overdue" || status === "Bad") Object.assign(match, delinquency(status));
  else {
    check(!status || typeof status === "string", "Invalid status");
    match.status = status || { $in: ["Pending Approval", "Ongoing", "Ended"] };
  }
  const pipeline = [
    { $match: match },
    { $set: { _effectiveDate: { $ifNull: ["$date", "$earliestDate"] } } },
  ];
  const dt = { date: "$_effectiveDate", timezone: ZONE };
  if (year) pipeline.push({ $match: { $expr: { $eq: [{ $year: dt }, Number(year)] } } });
  if (month) pipeline.push({ $match: { $expr: { $eq: [{ $month: dt }, Number(month)] } } });
  check(
    [1, -1].includes(order) &&
      Number.isSafeInteger(page) &&
      page > 0 &&
      Number.isSafeInteger(perPage) &&
      perPage > 0 &&
      perPage <= 100000,
    "Invalid pagination",
  );
  const field = sortBy === "date" ? "_effectiveDate" : sortBy;
  check(
    [
      "_effectiveDate",
      "_id",
      "amount",
      "duration",
      "principalLeft",
      "status",
      "createdAt",
      "updatedAt",
      "borrower.name",
      "type",
      "earliestDate",
    ].includes(field),
    "Unsupported sort",
  );
  pipeline.push(
    { $sort: { [field]: order, _id: order } },
    { $skip: (page - 1) * perPage },
    { $limit: perPage },
    {
      $lookup: {
        from: "users",
        localField: "borrower.id",
        foreignField: "_id",
        pipeline: [{ $project: { fullName: 1, points: 1 } }],
        as: "member",
      },
    },
    {
      $set: {
        borrower: {
          $ifNull: [{ $first: "$member" }, { _id: "$borrower.id", fullName: "$borrower.name" }],
        },
      },
    },
    { $unset: "member" },
  );
  return this.aggregate(pipeline);
};
export const Loan = mongoose.models.Loan ?? mongoose.model("Loan", loanSchema);
export const LoanActivity =
  mongoose.models.LoanActivity ?? mongoose.model("LoanActivity", activitySchema);
