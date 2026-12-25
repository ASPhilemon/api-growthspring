import { User } from "./models.js"
import { getUserById } from "./service.js"
import { Deposit } from "../deposit-service/models.js"
import { Earnings } from "../profits-service-v2/models.js"
import { Loan } from "../loan-service/models.js"
import * as LoansServiceManager from "../loan-service/service.js"
import * as CashLocationServiceManager from "../cash-location-service/service.js"
import * as AdminServiceManager from "../admin-service/service.js"
import * as DateUtil from "../../utils/date-util.js"
import { BadRequestError, NotAllowedError } from "../../utils/error-util.js"
import CONSTANTS from "../../src/config/constants.js"

const POINTS_PER_10000 = 5
const zone = "Africa/Nairobi"
const transactionDate = { date: "$date", timezone: zone }
const flatPricing = typeof LoansServiceManager.getBorrowingPosition === "function"

async function activeMember(userId) {
  const member = await getUserById(userId)
  if (member.isActive === false) throw new NotAllowedError()
  return member
}

// Aggregate in MongoDB. No individual club transactions leave the database.
function clubSummary(name) {
  return User.aggregate([
    { $group: {
      _id: null,
      pool: { $sum: "$permanentInvestment.amount" },
      matchingNames: { $sum: { $cond: [{ $eq: ["$fullName", { $literal: name }] }, 1, 0] } }
    } }
  ])
}

function monthlyDeposits(memberId) {
  return Deposit.aggregate([
    { $match: { type: "Permanent", date: { $type: "date" } } },
    { $group: {
      _id: { year: { $year: transactionDate }, month: { $month: transactionDate } },
      club: { $sum: "$amount" },
      member: { $sum: { $cond: [{ $eq: ["$depositor._id", memberId] }, "$amount", 0] } },
      savers: { $addToSet: "$depositor._id" }
    } },
    { $project: { _id: 0, year: "$_id.year", month: "$_id.month",
      club: 1, member: 1, savers: { $size: "$savers" } } },
    { $sort: { year: -1, month: -1 } }
  ])
}

async function annualEarnings(member, uniqueName) {
  // Prefer explicit IDs, then the original user-as-_id or unique fullName records.
  const id = { $ifNull: ["$memberId", "$beneficiary._id"] }
  const legacyMatch = { $or: [
    { $eq: ["$_id", member._id] },
    { $and: [uniqueName, { $eq: ["$fullName", { $literal: member.fullName }] }] }
  ] }
  const mine = { $cond: [
    { $eq: [{ $ifNull: [id, null] }, null] }, legacyMatch,
    { $eq: [{ $toString: id }, String(member._id)] }
  ] }
  const rows = await Earnings.aggregate([
    { $match: { source: "Permanent Savings", status: { $ne: "Failed" } } },
    { $group: {
      _id: { $toInt: { $ifNull: ["$year", { $year: transactionDate }] } },
      club: { $sum: "$amount" },
      member: { $sum: { $cond: [mine, "$amount", 0] } }
    } },
    { $sort: { _id: -1 } }
  ])
  return rows.map(row => ({ year: row._id, club: row.club, member: row.member, source: "Permanent Savings" }))
}

const loanFields = "date earliestDate type status loanSystem rulesVersion duration monthlyRate rate amount principalLeft interestAmount lastPaymentDate payments comment"

function monthlyRate(loan) {
  if (loan.type === "Interest-Free") return 0
  return loan.monthlyRate ?? CONSTANTS.MONTHLY_LENDING_RATE
}

// One working balance per borrower. Never write a point deduction during a dashboard read.
function loanAccount(member) {
  return {
    name: member.fullName,
    points: Math.max(0, member.points ?? 0),
    temporaryInvestment: member.temporaryInvestment
  }
}

function standardFigures(loan, account, now) {
  const ongoing = loan.status === "Ongoing"
  const flat = loan.loanSystem === "flat"
  if (loan.loanSystem && (!flat || !flatPricing)) {
    throw new Error("Install the matching loan service before displaying these contracts")
  }

  loan.date ??= loan.earliestDate
  loan.payments ??= []
  loan.interestAmount ??= 0
  loan.lastPaymentDate ??= loan.payments.at(-1)?.date ?? loan.date
  // Flat contracts already include the discount applied at approval.
  const legacy = ongoing && !flat
  const interest = ongoing || flat
    ? LoansServiceManager.calculateCashInterestDueAmount(loan, now, legacy ? account.points : 0)
    : null
  const covered = legacy ? interest.pointsInterestDue : 0
  if (covered > 0) {
    account.points = Math.max(0, account.points - covered / CONSTANTS.POINTS_VALUE_PER_UNIT)
  }

  // totalInterestDue is already net of points. GitHub rounds legacy cash due up per loan.
  const pendingInterest = ongoing ? Math.ceil(interest.totalInterestDue) : 0
  const principalLeft = ongoing ? Math.round(loan.principalLeft) : 0
  const paidInterest = flat ? interest.totalInterest - pendingInterest : Math.round(loan.interestAmount)
  if (![principalLeft, pendingInterest, paidInterest].every(Number.isSafeInteger) ||
      pendingInterest < 0 || !Number.isFinite(covered) || covered < 0) {
    throw new Error("Invalid loan balances")
  }
  return { principalLeft, pendingInterest, totalInterest: paidInterest + pendingInterest,
    interestCoveredByPoints: Math.round(covered) }
}

async function memberLoans(member, now) {
  const loans = await Loan.find({
    "borrower.id": member._id, type: "Standard", status: { $in: ["Ongoing", "Ended"] }
  }).select(loanFields).sort({ date: 1, _id: 1 }).lean()

  const account = loanAccount(member)
  const rows = loans.map(loan => {
    const figures = standardFigures(loan, account, now)
    return {
      date: loan.date, status: loan.status, amount: loan.amount, duration: loan.duration,
      monthlyRate: monthlyRate(loan),
      ...figures, comment: loan.comment ?? ""
    }
  }).reverse()

  return {
    pendingPayments: rows.reduce((sum, row) => sum + row.principalLeft + row.pendingInterest, 0),
    paidPrincipal: rows.reduce((sum, row) => sum + (row.status === "Ended" ? row.amount : 0), 0),
    rows
  }
}

// These two modules exist only with the 2027 loan service.
async function pricing(member) {
  if (!flatPricing) {
    const { loanLimit, loanMultiplier } = await LoansServiceManager.calculateStandardLoanLimit(String(member._id))
    return {
      fullLimit: Math.max(0, Math.round(member.permanentInvestment.amount * loanMultiplier)),
      availableLimit: Math.max(0, Math.floor(loanLimit)),
      monthlyRate: CONSTANTS.MONTHLY_LENDING_RATE
    }
  }
  const [position, math, policy] = await Promise.all([
    LoansServiceManager.getBorrowingPosition(member._id),
    import("../loan-service/calculations.js"),
    import("../loan-service/constants.js")
  ])
  return { ...position, math, rules: policy.rules() }
}

function projectedRate(position, deposit) {
  if (!position.math || !deposit) return position.monthlyRate
  // A plan is a preview only. Keep the member's actual point balance as the starting value.
  const reward = position.math.points3(deposit * POINTS_PER_10000 / 10000)
  return position.math.position({
    savings: position.savings + deposit,
    paymentBehaviorBonus: position.paymentBehaviorBonus,
    points: position.math.points3(position.points + reward)
  }, position.rules).monthlyRate
}

// Find a sufficient deposit in UGX 10,000 steps without assuming a linear rate.
function recoveryTarget(position) {
  if (!position.math) return null
  if (position.monthlyRate === position.minimumRate) return 0
  let low = 0, high = 1
  const reachesFloor = units => projectedRate(position, units * 10000) === position.minimumRate
  while (!reachesFloor(high)) {
    if (high >= 2 ** 30) return null
    high *= 2
  }
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    if (reachesFloor(mid)) high = mid
    else low = mid
  }
  return high * 10000
}

export async function getUserDashboard(userId) {
  const member = await activeMember(userId)
  const now = DateUtil.getToday()
  const [[club], deposits, loans, position] = await Promise.all([
    clubSummary(member.fullName), monthlyDeposits(member._id),
    memberLoans(member, now), pricing(member)
  ])
  const earnings = await annualEarnings(member, club.matchingNames === 1)
  return {
    user: { isAdmin: member.isAdmin === true },
    asOf: now,
    home: {
      worth: member.permanentInvestment.amount,
      pool: Math.round(club.pool),
      fullLimit: position.fullLimit,
      available: position.availableLimit,
      monthlyRate: position.monthlyRate,
      minimumRate: position.minimumRate ?? null,
      maxMonths: position.rules?.referenceMonths ?? 24,
      depositNeeded: recoveryTarget(position)
    },
    deposits, earnings, loans
  }
}

function integer(value, min, max) {
  const n = Number(value)
  if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new BadRequestError("Invalid planner value")
  }
  return n
}

// The planner only reads the authenticated member's current position.
export async function getDashboardPlan(userId, query) {
  const member = await activeMember(userId)
  if (query.deposit !== undefined) {
    const deposit = integer(query.deposit, 0, 2 ** 30 * 10000)
    return { projectedRate: projectedRate(await pricing(member), deposit) }
  }
  const amount = integer(query.amount, 1, Math.floor(Number.MAX_SAFE_INTEGER / 2))
  const duration = integer(query.duration, 1, 24)
  if (flatPricing) {
    const quote = await LoansServiceManager.getLoanQuote({ borrowerId: member._id, amount, duration })
    if (!quote.eligible) throw new BadRequestError("Refresh your available borrowing limit.")
    return { monthlyRate: quote.monthlyRate, totalInterest: quote.totalInterest, total: quote.totalRepayment }
  }
  if (amount > (await pricing(member)).availableLimit) throw new BadRequestError("Refresh your available borrowing limit.")
  const { actualInterest } = LoansServiceManager.calculateStandardLoanRequestMetrics(
    amount, duration, Math.max(0, member.points)
  )
  const totalInterest = Math.round(actualInterest)
  return { monthlyRate: CONSTANTS.MONTHLY_LENDING_RATE, totalInterest, total: amount + totalInterest }
}

// The admin dashboard filters the complete ledger locally. Use one cursor so
// deposits with the same date cannot move between separate page requests.
async function adminDeposits() {
  const items = await Deposit.find({})
    .select("_id date amount type source depositor cashLocation recordedBy")
    .sort({ date: -1, _id: -1 })
    .lean()

  const ids = new Set()
  let total = 0
  for (const deposit of items) {
    // The browser and the deposit update route both use string IDs.
    const id = String(deposit._id ?? "")
    if (!id.trim() || id === "[object Object]") {
      throw new BadRequestError("A deposit has no usable database ID. Check its _id before editing.")
    }
    if (ids.has(id)) {
      throw new BadRequestError("Two deposit IDs have the same text value. Check for mixed ID types in the deposits collection.")
    }
    ids.add(id)
    deposit._id = id
    if (!Number.isFinite(deposit.amount)) throw new BadRequestError("Invalid deposit amount for " + id)
    total += deposit.amount
  }
  return { items, total }
}

async function adminLoans(loans, members, now) {
  const accounts = new Map(members.map(m => [String(m._id), loanAccount(m)]))
  const rows = []
  // Allocate any eligible points oldest first, just as on the member dashboard.
  for (const loan of loans) {
    const borrowerId = loan.borrower?.id ?? loan.borrower?._id
    const account = accounts.get(String(borrowerId))
    const issueDate = loan.date ?? loan.earliestDate
    const payments = loan.payments ?? []
    let principal = loan.status === "Ended" ? 0 : loan.amount
    let paid = 0
    let due = 0
    let interestCoveredByPoints = 0

    if (loan.status !== "Pending Approval") {
      if (loan.type === "Interest-Free") {
        paid = Math.round(loan.interestAmount ?? 0)
        if (loan.status === "Ongoing") {
          principal = Math.round(loan.principalLeft)
          if (!account?.temporaryInvestment) {
            throw new BadRequestError("Check temporary savings for the borrower on loan " + loan._id)
          }
          loan.lastPaymentDate ??= payments.at(-1)?.date ?? issueDate
          const metrics = await LoansServiceManager.calculateFreeLoanOverdueMetrics(loan, account, now)
          due = Math.round(metrics.cashInterest)
        }
      } else {
        const figures = standardFigures(loan, account ?? { points: 0 }, now)
        principal = figures.principalLeft
        due = figures.pendingInterest
        paid = figures.totalInterest - due
        interestCoveredByPoints = figures.interestCoveredByPoints
      }
    }

    rows.push({
      loanId: loan._id, borrowerId, borrower: account?.name ?? loan.borrower?.name ?? loan.borrower?.fullName,
      loan_status: loan.status, type: loan.type, loanSystem: loan.loanSystem, issueDate, loanAmount: loan.amount,
      agreedLoanDuration: loan.duration + " months", monthlyRate: monthlyRate(loan), comment: loan.comment ?? "",
      principalLeft: principal, unclearedInterest: due, interestCoveredByPoints,
      paid_interest: paid, amountLeft: principal + due,
      paymentHistory: payments.map(p => [p.date, p.amount])
    })
  }
  return rows.reverse()
}

export async function getAdminDashboard(userId) {
  const admin = await activeMember(userId)
  if (admin.isAdmin !== true || admin.isActive !== true) throw new NotAllowedError()

  const now = DateUtil.getToday()
  const [allDeposits, members, loans, locations, clubFundAnnualSummaries] = await Promise.all([
    adminDeposits(),
    User.find({}).select("_id fullName points temporaryInvestment").lean(),
    Loan.find({ status: { $in: ["Pending Approval", "Ongoing", "Ended"] } })
      .select(loanFields + " borrower units reservedUnits")
      .sort({ date: 1, _id: 1 }).lean(),
    CashLocationServiceManager.getCashLocations(),
    AdminServiceManager.toAnnualSummariesForFrontend()
  ])

  // Home totals and date filters are calculated by admin.js from these records.
  return {
    allDeposits,
    allUsers: members.map(m => ({ id: m._id, name: m.fullName })),
    allLoans: await adminLoans(loans, members, now),
    cashLocations: locations.map(c => ({ _id: c._id, name: c.name })),
    clubFundAnnualSummaries
  }
}
