import path from "path"
import { Appearance, User } from "./models.js"
import fs from "fs"
import mongoose from "mongoose"
import { fileURLToPath } from "url"

const fileURL = import.meta.url
const filePath = fileURLToPath(fileURL)
const moduleDirectory = path.dirname(filePath)
const publicDirectory = path.join(moduleDirectory, "..", "..", "public")

//utils
import * as DB from "../../utils/db-util.js"
import * as Errors from "../../utils/error-util.js"
import * as DateUtil from "../../utils/date-util.js"
import * as Validator from "../../utils/validator-util.js"
import { getDaysDifference } from "../../utils/date-util.js";
import { ACCOUNT_BALANCE_RANGES, categorizeAmounts, getTotalSumsAndSort } from "../../utils/financial-analytics-util.js";

import CONSTANTS from '../../src/config/constants.js'; 

//collaborator services
import * as AuthServiceManager from "../auth-service/service.js"
import * as DepositServiceManager from "../deposit-service/service.js"
import * as PointServiceManager from "../point-service/service.js"
import * as EmailServiceManager from "../email-service/service.js"
import * as CashLocationServiceManager from '../cash-location-service/service.js';
import * as LoansServiceManager from '../loan-service/service.js';
import * as EarningsServiceManager from '../profits-service/service.js';
import * as AdminServiceManager from "../admin-service/service.js";

import * as Schemas from "./schemas.js"

export async function getUsers(){
  return await DB.query(
    User.find({ isActive: true })
  )
}

export async function getUserById(userId){
  Validator.schema(Schemas.getUserById, userId)
  const user = await DB.query(User.findById(userId))
  if (!user) throw new Errors.NotFoundError("Failed to find user")
  return user
}

export async function getUserByEmail(email){
  Validator.schema(Schemas.getUserByEmail, email)
  const user = await DB.query(User.findOne({email}))
  if (!user) throw new Errors.NotFoundError("Failed to find user")
  return user
}

export async function getUserDashboardAppearance(userId){
  const dashboards = await Appearance.find({});
  if (!dashboards) throw new Errors.NotFoundError("Failed to find user")
  return dashboards.find(d => d.userId == userId)  
}

export async function changeUserDashboardAppearance(userId, layOut, color) {
  const appearance = await getUserDashboardAppearance(userId);
  appearance.layout = layOut;
  appearance.color = color;
  await appearance.save();
}

export async function fetchAllDeposits(filter = {}, sort = { field: "date", order: -1 }) {
  let page = 1;
  const all = [];
  const MAX_PER_PAGE = 100;

  while (true) {
    const chunk = await DepositServiceManager.getDeposits(filter, sort, { page, perPage: MAX_PER_PAGE });
    if (!chunk || chunk.length === 0) break;

    all.push(...chunk);

    // last page when we got fewer than the cap
    if (chunk.length < MAX_PER_PAGE) break;

    page += 1;
  }

  return all;
}

export async function getUserDashboard(userId){
  const currentYear = DateUtil.getToday().getFullYear();
  const year = currentYear;
  const status = "Ongoing"
  const pagination = { page: 1, perPage: 100000 }; 
  const sort = { field: "date", order: -1 };

  const filter1 = {userId};
  const filter2 = {}//All records for all members

  const [
    member,
    dashboardAppearance,
    allMembers,
    memberDeposits,
    allDeposits,
    pointsTransactions,
    memberEarnings,
    allEarnings,
    memberLoans,
    ongoingMemberLoans,
    thisYearMemberLoans,
    allLoans,
    allThisYearLoans,
    allUnits,
    clubDeposits,
  ] = await Promise.all([
    getUserById(userId),
    getUserDashboardAppearance(userId),
    getUsers(),
    fetchAllDeposits({ userId } , sort, pagination ),
    fetchAllDeposits({}, sort, pagination),
    PointServiceManager.getTransactions(filter1),
    EarningsServiceManager.getEarnings(userId),
    EarningsServiceManager.getEarnings(),
    LoansServiceManager.getLoans({ userId, sort, pagination }),
    LoansServiceManager.getLoans({ userId, status: "Ongoing", sort, pagination }),
    LoansServiceManager.getLoans({ userId, year, sort, pagination }),
    LoansServiceManager.getLoans({ sort, pagination }),
    LoansServiceManager.getLoans({ year, sort, pagination }),
    EarningsServiceManager.getUnits(),
    DepositServiceManager.getYearlyDeposits()
  ])
 
  // ---- helpers ----
  function processArray(array, transformFn, noDataValue = 'No Data Available') {
    if (!Array.isArray(array) || array.length === 0) return noDataValue;
    return transformFn(array);
  }

  function formatDate(dateInput) {
    if (!dateInput) return '';
    const d = new Date(dateInput);
    return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
  }

  const monthsPassedThisYear = (DateUtil.getToday().getMonth() + 1); // 1..12
  const monthsForSaving = member.membershipDate < new Date(DateUtil.getToday().getFullYear(), 0, 1) ? monthsPassedThisYear : getDaysDifference(member.membershipDate, DateUtil.getToday()) / 30;
  const formatCurrency = (amount) => {
    const safe = Number(amount || 0);
    return 'UGX ' + Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(safe);
  };
  const safeNumber = v => Number(v || 0);

  // Format deposit & earnings for the member
  const depositsProcessed = processArray(memberDeposits.filter(t => t.type === "Permanent"), arr => getTotalSumsAndSort(arr, 'date', 'amount'));
  const temporarySavingsProcessed = processArray(memberDeposits.filter(t => t.type === "Temporary"), arr => getTotalSumsAndSort(arr, 'date', 'amount'));
  const thisYearTemporaryDepositsSum = (temporarySavingsProcessed?.yearsSums?.[currentYear]?.amount) || 0;
  const thisYearDepositsSum = (depositsProcessed?.yearsSums?.[currentYear]?.amount) || 0;
  const totalTemporarySavingsEver = memberDeposits.filter(t => t.type === "Temporary").reduce((t, l) => t + (l.amount || 0), 0);
  
  const earningsProcessed = processArray(memberEarnings.filter(t => t.source === "Permanent Savings"), arr => getTotalSumsAndSort(arr, 'date', 'amount'));
  const totalEarnings = memberEarnings.filter(t => t.source === "Permanent Savings").reduce((t, l) => t + (l.amount || 0), 0);
  const thisYearEarningsSum = (earningsProcessed?.yearsSums?.[currentYear]?.amount) || 0;

  const savingsEarningsProcessed = processArray(memberEarnings.filter(t => t.source === "Temporary Savings"), arr => getTotalSumsAndSort(arr, 'date', 'amount'));
  const totalSavingsEarnings = memberEarnings.filter(t => t.source === "Temporary Savings").reduce((t, l) => t + (l.amount || 0), 0);
  const thisYearSavingsEarningsSum = (savingsEarningsProcessed?.yearsSums?.[currentYear]?.amount) || 0;

  //units and returns
  const memberUnits = allUnits.filter(t => t.fullName === member.fullName);
  let yearlyRates = [];

  // Calculate Member Ownership
  let allCurrentUnits = 0;
  let people = [];
  let memberNames = [];

  for (const member of allMembers) {
      memberNames.push(member.fullName);
      const investmentDays = getDaysDifference(member.permanentInvestment.unitsDate, DateUtil.getToday());
      let totalUnits = investmentDays * member.permanentInvestment.amount + member.permanentInvestment.units;
      
      allCurrentUnits += totalUnits;
      people.push({name: member.fullName, units: totalUnits});
  }

  const currentMemberInfo = people.find(item => item.name === member.fullName);
  const now = DateUtil.getToday();
  const startOfYear = new Date(now.getFullYear(), 0, 1);
  const currentInvestmentAmount = currentMemberInfo.units / (getDaysDifference(startOfYear, DateUtil.getToday()));
  const currentClubInvestmentAmount = allCurrentUnits / (getDaysDifference(startOfYear, DateUtil.getToday()));
  const ownershipPercentage = currentMemberInfo.units/allCurrentUnits;

  // points & credits
  const pointsRecordsProcessed = processArray(pointsTransactions, arr => getTotalSumsAndSort(arr, 'date', 'amount'));
  const pointsSpentTransactions = pointsTransactions.filter(t => t.type === "redeem");
  const totalPointsRedeemed = Math.round(pointsSpentTransactions.reduce((t, l) => t + (l.points || 0), 0));
  const pointsEarnedTransactions = pointsTransactions.filter(t => t.type !== "redeem");
  const totalPointsEarned = pointsEarnedTransactions.reduce((t, l) => t + (l.points || 0), 0);

  // points this year (safe)
  const pointsThisYearEarned = pointsEarnedTransactions.filter(p => new Date(p.date).getFullYear() === currentYear)
      .reduce((t, p) => t + (p.points || 0), 0);
  const pointsThisYearRedeemed = pointsSpentTransactions.filter(p => new Date(p.date).getFullYear() === currentYear)
      .reduce((t, p) => t + (p.points || 0), 0);

  const pointUnitValue = (typeof CONSTANTS !== 'undefined' && CONSTANTS?.POINTS_VALUE_PER_UNIT) ? CONSTANTS.POINTS_VALUE_PER_UNIT : 1000;
  const pointsWorth = Math.round(pointUnitValue * (member.points || 0));
  
  // member debt totals & loans
  const totalStandardLoanDebt = ongoingMemberLoans.filter(t => t.type === "Standard").reduce((t, l) => {
    const interestDue = LoansServiceManager.calculateCashInterestDueAmount(l, DateUtil.getToday(), member.points)?.totalInterestDue || 0;
    return t + (Number(l.principalLeft || 0) + Number(interestDue));
  }, 0);
  const totalFreeLoanDebt = ongoingMemberLoans.filter(t => t.type === "Permanent").reduce((t, l) => {
    const interestDue = LoansServiceManager.calculateCashInterestDueAmount(l, DateUtil.getToday(), member.points)?.totalInterestDue || 0;
    return t + (Number(l.principalLeft || 0) + Number(interestDue));
  }, 0);
  const thisYearMemberStandardLoansSum = thisYearMemberLoans.filter(t => t.type === "Standard").reduce((t, l) => t + (l.amount || 0), 0);
  const thisYearMemberFreeLoansSum = thisYearMemberLoans.filter(t => t.type === "Interest-Free").reduce((t, l) => t + (l.amount || 0), 0);
  const totalStandardLoansInterestDue = ongoingMemberLoans.filter(t => t.type === "Standard").reduce((t, l) => t + (LoansServiceManager.calculateCashInterestDueAmount(l, DateUtil.getToday(), member.points).totalInterestDue || 0), 0);
  const totalFreeLoansInterestDue = 0; //ongoingMemberLoans.filter(t => t.type === "Interest-Free").reduce((t, l) => t + (LoansServiceManager.calculateCashInterestDueAmount(l, DateUtil.getToday(), member.points)?.totalInterestDue || 0), 0);
  const totalStandardLoansEver = memberLoans.filter(t => t.type === "Standard").reduce((t, l) => t + (l.amount || 0), 0);
  const totalFreeLoansEver = memberLoans.filter(t => t.type === "Interest-Free").reduce((t, l) => t + (l.amount || 0), 0);

  // club totals
  const clubWorth = allMembers.reduce((s, m) => s + (m.permanentInvestment?.amount || 0), 0);
  const clubTemporarySavingsWorth = allMembers.reduce((s, m) => s + (m.temporaryInvestment?.amount || 0), 0);
  const clubDepositsArray = processArray(allDeposits.filter(t => t.type === "Permanent"), arr => getTotalSumsAndSort(arr, 'date', 'amount'));
  const thisYearClubDeposits = (clubDepositsArray?.yearsSums?.[currentYear]?.amount) || 0;
  const totalClubTemporarySavingsEver = allDeposits.filter(t => t.type === "Temporary").reduce((t, l) => t + (l.amount || 0), 0);
  const clubTemporaryDepositsArray = processArray(allDeposits.filter(t => t.type === "Temporary"), arr => getTotalSumsAndSort(arr, 'date', 'amount'));
  const thisYearTemporaryClubDeposits = (clubTemporaryDepositsArray?.yearsSums?.[currentYear]?.amount) || 0;
  const currentParticipants = allMembers.filter(m => m.temporaryInvestment?.amount !== 0);
  
  const clubEarningsArray = processArray(allEarnings.filter(t => t.source === "Permanent Savings"), arr => getTotalSumsAndSort(arr, 'date', 'amount'));
  const clubUnits = processArray(allUnits, arr => getTotalSumsAndSort(arr, 'year', 'units'));
  const thisYearClubEarnings = (clubEarningsArray?.yearsSums?.[currentYear]?.amount) || 0;
  const clubEarnings = formatClubEarnings(clubEarningsArray, clubUnits);

  const clubLoansArray = processArray(allLoans, arr => getTotalSumsAndSort(arr, 'date', 'amount'));
  
  const thisYearClubLoans = allThisYearLoans.filter(t => t.type === "Standard").reduce((t, l) => t + (l.amount || 0), 0);
  const totalFreeClubLoans = allLoans.filter(t => t.type === "Interest-Free").reduce((t, l) => t + (l.amount || 0), 0);

  //Limits and other figures
  const {loanMultiplier, loanLimit, interestPaidInLastYear} = await LoansServiceManager.calculateStandardLoanLimit(userId);

  const temporaryDeposits = memberDeposits.filter(t => t.type === "Temporary");

  const largestContribution = temporaryDeposits != [] ? temporaryDeposits.reduce(
    (max, current) => (current.amount > max.amount ? current : max), 
    0 // Safe initial value
  ) : 0;

  const requestedAmount = 0.4 * largestContribution;
  const temporaryLoanLimit = await LoansServiceManager.calculateFreeLoanEligibility(member, requestedAmount, 365);//Default is one year
  const savingsDays = Math.round(member.temporaryInvestment.units / member.temporaryInvestment.amount);
  
  
  // ---- savings categorization (map members -> totals, categorize, find user's category/rank) ----
  const memberTotalsMap = {};
  (allMembers || []).forEach(m => {
    // use permanentInvestment.amount as the member's savings/holding
    const id = (m._id || m.id || '').toString();
    memberTotalsMap[id] = (memberTotalsMap[id] || 0) + (m.permanentInvestment?.amount || 0);
  });

  // standings by range
  const standings = categorizeAmounts(memberTotalsMap, ACCOUNT_BALANCE_RANGES);
  // determine current member's category label
  const findCategoryLabel = (value) => {
    for (const r of ACCOUNT_BALANCE_RANGES) {
      if (value >= r.min && value <= r.max) return r.label;
    }
    return ACCOUNT_BALANCE_RANGES[ACCOUNT_BALANCE_RANGES.length - 1].label;
  };
  const memberAmount = member.permanentInvestment?.amount || 0;
  const memberCategoryLabel = findCategoryLabel(memberAmount);
  const categoryMembershipCount = (standings.find(s => s.range === memberCategoryLabel)?.count) || 0;

  // compute user's rank among members by amount (1 = highest)
  const sortedMembersByAmount = (allMembers || []).slice().sort((a,b) => (b.permanentInvestment?.amount || 0) - (a.permanentInvestment?.amount || 0));
  const userRank = sortedMembersByAmount.findIndex(m => (m._id || m.id || '').toString() === (member._id || member.id || '').toString());
  const userRankDisplay = userRank === -1 ? 'N/A' : (userRank + 1);

  

function formatRecordsForYears(processedObj, dateFormatter) {
  if (!processedObj || processedObj === 'No Data Available') return [];
  const entries = Object.entries(processedObj.yearsSums || {});
  // sort descending by year
  entries.sort((a, b) => b[0] - a[0]);
  return entries.map(([year, sum]) => {
    const records = processedObj.recordsByYear?.[year] || [];
    const values = records.map(r => [dateFormatter(r.date), Math.round(r.amount || r.points || 0), r.source || r.reason || '']);
    const avg = year != DateUtil.getToday().getFullYear() ? Math.round(sum.amount / 12) : Math.round(sum.amount / (DateUtil.getToday().getMonth() + 1));
    return { year, total: Math.round(sum.amount || sum.points || 0), avgMonthyDeposit: avg, values };
  });
}

function formatClubDeposits(clubDepositsArray) {
  if (!clubDepositsArray || clubDepositsArray === 'No Data Available') return [];

  return Object.entries(clubDepositsArray.yearsSums)
    .sort((a, b) => b[0] - a[0])
    .map(([year, sum]) => {
      const monthly = Object.entries(clubDepositsArray.monthlySums?.[year] || {}).map(([month, mRec]) => {
        const amount = Math.round(mRec.amount);

        // Robust retrieval of unique depositor count (savers). Try common keys, default 0.
        const saversRaw = mRec.depositors ?? mRec.savers ?? mRec.depositorCount ?? mRec.depositor_count ?? 0;
        const savers = Math.max(0, Math.round(Number(saversRaw || 0)));

        return [month, amount, savers];
      });

      const avg = year != DateUtil.getToday().getFullYear()
        ? Math.round((sum.amount ?? sum.deposit_amount ?? 0) / 12)
        : Math.round((sum.amount ?? sum.deposit_amount ?? 0) / (DateUtil.getToday().getMonth() + 1));

      return { year, total: Math.round(sum.amount ?? sum.deposit_amount ?? 0), avgMonthyDeposit: avg, values: monthly };
    });
}


function formatClubEarnings(clubEarningsArray, clubUnits) {
  if (!clubEarningsArray || clubEarningsArray === 'No Data Available') return [];
  if (!clubUnits || clubUnits === 'No Data Available') return [];

  return Object.entries(clubEarningsArray.yearsSums)
    .sort((a, b) => Number(b[0]) - Number(a[0])) // sort by year desc
    .map(([year, sum]) => {
      // totals
      const totalEarn = Math.round(sum.amount ?? sum.earnings_amount ?? 0);

      // annualized ROI (%): (earnings / units) * 365 * 100
      const unitsForYear = Number(clubUnits.yearsSums?.[year]?.units || 0);
      const roiAnnualPct = unitsForYear > 0 ? Math.round((totalEarn * 36500) / unitsForYear) : 0;
      yearlyRates.push({year, roiAnnualPct});

      // monthly values: [month, amount]
      const monthly = Object.entries(clubEarningsArray.monthlySums?.[year] || {}).map(
        ([month, mRec]) => [month, Math.round(mRec.amount ?? 0), "Savings"]
      );

      // optional: average monthly earnings (handles partial current year like deposits)
      const monthsSoFar = (Number(year) !== DateUtil.getToday().getFullYear())
        ? 12
        : (DateUtil.getToday().getMonth() + 1);
      const avgMonthlyEarnings = monthsSoFar > 0 ? Math.round(totalEarn / monthsSoFar) : 0;

      return {
        year,
        total: totalEarn,
        avgMonthlyEarnings,
        roiAnnualPct,        // annualized % for the year
        values: monthly      
      };
    });
}


function meanRoiForMemberYears(yearRates, memberUnits) {
  const yearsSet = new Set(
    (memberUnits || [])
      .map(u => Number(u?.year))
      .filter(y => Number.isFinite(y))
  );

  const vals = (yearRates || [])
    .filter(r => yearsSet.has(Number(r?.year)))
    .map(r => Number(r?.roiAnnualPct))
    .filter(v => Number.isFinite(v));

  if (vals.length === 0) return 0;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

  // ---- build response with real values (no dummy strings) ----
  const user = member; // keep property name consistent in response

  const response = {
    user,
    dashboardAppearance: dashboardAppearance,
    home: {
      memberStats : [
        { title: "Your Worth", value: formatCurrency(member.permanentInvestment?.amount || 0) },
        { title: "Your Earnings", value: formatCurrency(totalEarnings) },
        { title: "Your Current Loans", value: formatCurrency(totalStandardLoanDebt) },
        { title: "Club Worth", value: formatCurrency(clubWorth) },
        { title: "Club Earnings (Total)", value: formatCurrency((allEarnings || []).reduce((s,e) => s + (e.amount || 0), 0)) },
        { title: "Your Points", value: `${Math.round(member.points || 0)} pts` },
      ],
      memberOverviewGroups : [
        {
          title: "Savings",
          rows: [
            ["Savings this year", formatCurrency(thisYearDepositsSum)],
            ["Avg. monthly savings", formatCurrency(Math.round(thisYearDepositsSum / Math.max(1, monthsForSaving)))],
            ["Category", memberCategoryLabel],
            ["Your Category Membership", String(categoryMembershipCount)],
          ],
        },
        {
          title: "Earnings",
          rows: [
            ["Projected Earnings", formatCurrency(Math.round(0.15 * currentInvestmentAmount))],//replace later with more accurate calculations
            ["Your Percentage", `${(ownershipPercentage * 100).toFixed(2)}` + "%"],
            ["Avg. monthly earnings", formatCurrency(Math.round(0.15 * currentInvestmentAmount / Math.max(1, monthsForSaving)))],
            ["Avg. annual earnings rate",  meanRoiForMemberYears(yearlyRates, memberUnits) + "%"],
          ],
        },
        {
          title: "Loans",
          rows: [
            ["Loans this year", formatCurrency(thisYearMemberStandardLoansSum)],
            ["Current interest due", formatCurrency(totalStandardLoansInterestDue)],
            ["Loan limit", formatCurrency(loanLimit)],
            ["Loan Multiplier, (rate)", `${loanMultiplier}, (${((interestPaidInLastYear / member.permanentInvestment.amount) * 100).toFixed(2)}%)`
            ]],
        },
        {
          title: "Points",
          rows: [
            ["Total Points", String(Math.round(member.points || 0))],
            ["Points gained this year", String(pointsThisYearEarned)],
            ["Redeemed", String(totalPointsRedeemed)],
            ["Cash Equivalent", formatCurrency(pointsWorth)],
          ],
        },
        {
          title: "Club Figures",
          rows: [
            ["Savings this year", formatCurrency(thisYearClubDeposits)],
            ["Projected Earnings", formatCurrency(0.16 * currentClubInvestmentAmount)],//update with accurate calculations
            ["Loans this year", formatCurrency(thisYearClubLoans)],
            ["Members", String((allMembers || []).length - 2)],
          ],
        },
      ],
    },
    temporary: {
      memberStats : [
        { title: "Current Worth", value: formatCurrency(member.temporaryInvestment?.amount || 0) },
        { title: "Your Earnings", value: formatCurrency(totalSavingsEarnings || 0)},
        { title: "Your Current Loans", value: formatCurrency(totalFreeLoanDebt || 0) },
        { title: "Total Contributions", value: formatCurrency(clubTemporarySavingsWorth || 0) },
        { title: "Club Earnings (Total)", value: formatCurrency(([]).reduce((s,e) => s + (e.amount || 0), 0)) },  //allTemporarySavingsEarnings ||       
        { title: "Total Withdrawals", value: formatCurrency(([]).reduce((s,e) => s + (e.amount || 0), 0)) },
      ],
      memberOverviewGroups : [
        {
          title: "Savings",
          rows: [
            ["Total Contributions Ever", formatCurrency(totalTemporarySavingsEver)],
            ["Savings this year", formatCurrency(thisYearTemporaryDepositsSum)],
            ["Largest Contribution", formatCurrency(largestContribution)],
            ["Current Savings Period", `${(savingsDays || 0)} Days`],
          ],
        },
        {
          title: "Loans",
          rows: [
            ["Loans this year", formatCurrency(thisYearMemberFreeLoansSum)],
            ["Loan limit Amount", formatCurrency(temporaryLoanLimit.loanLimit)],
            ["Loan limit Period", `${(temporaryLoanLimit.loanPeriodLimit)} Days`],
            ["Total Loans Ever", formatCurrency(totalFreeLoansEver)],
          ],
        },
        {
          title: "Club Figures",
          rows: [
            ["Total Contributions", formatCurrency(totalClubTemporarySavingsEver)],
            ["Total Loans issued", formatCurrency(totalFreeClubLoans)],
            ["Savings this year", formatCurrency(thisYearTemporaryClubDeposits)],
            ["Current Participants", String((currentParticipants || []).length)],
          ],
        },
      ],
    },

    // list views / year grouped records (reuse your formatters)
    memberDeposits: formatRecordsForYears(depositsProcessed, formatDate),
    memberTemporaryDeposits: formatRecordsForYears(temporarySavingsProcessed, formatDate),//combine with withdrawals and extra table column for transaction type
    memberEarnings: formatRecordsForYears(earningsProcessed, formatDate),
    memberSavingsEarnings: formatRecordsForYears(savingsEarningsProcessed, formatDate),
    clubDeposits: formatClubDeposits(clubDepositsArray),
    clubTemporaryFigures: formatClubDeposits(clubTemporaryDepositsArray),//combine with withdrawals, loans and extra table column for transaction type
    clubEarnings: clubEarnings,
    memberLoans: await buildMemberLoanRecords(memberLoans.filter(t => t.type === "Standard"), user, formatDate),
    memberFreeLoans: await buildMemberLoanRecords(memberLoans.filter(t => t.type === "Interest-Free"), user, formatDate),
    memberTemporarySavingsWithdrawals: [],

    // points: produce structured year-grouped lists from transactions
    pointsRecords:formatRecordsForYears(processArray(pointsTransactions, arr => getTotalSumsAndSort(arr, 'date', 'points')), formatDate),
    pointsSpent: formatRecordsForYears(processArray(pointsTransactions.filter(t => t.type === 'redeem'), arr => getTotalSumsAndSort(arr, 'date', 'points')), formatDate),
    pointsEarned: formatRecordsForYears(processArray(pointsTransactions.filter(t => t.type !== 'redeem'), arr => getTotalSumsAndSort(arr, 'date', 'points')), formatDate),

    // discounts not fetched above -> return empty array for now
    discounts: []
  };
//console.log(response);
  return response;
}

async function buildMemberLoanRecords(memberLoans, ctx, dateFormatter) {
  const isSingleUser = ctx && !ctx.usersById && ctx._id; // looks like a user doc
  const usersById = ctx && ctx.usersById ? ctx.usersById : null;

  const getBorrowerId = (b) => b?._id || b?.id || null;
  const getBorrowerDoc = (b) => {
    if (isSingleUser) return ctx; // single user passed in
    const id = getBorrowerId(b);
    return usersById && id ? (usersById[String(id)] || b || {}) : (b || {});
  };
  const getBorrowerName = (b) => b?.fullName || b?.name || "";

  return (memberLoans || []).map((record) => {
    const borrowerDoc = getBorrowerDoc(record.borrower);

    // prefer `date`, fallback to `earliestDate`
    const issue = record.date || record.earliestDate || null;
    const issueDateStr = issue ? dateFormatter(issue) : "";

    const paymentHistory = Array.isArray(record.payments)
      ? record.payments.map((p) => [
          p?.date ? dateFormatter(p.date) : "",
          Math.round(Number(p?.amount || 0)),
        ])
      : [];

    // Use borrower points if available (0 otherwise)
    const points = Number(borrowerDoc?.points || 0);
    const interestDue =
      LoansServiceManager.calculateCashInterestDueAmount(
        record,
        DateUtil.getToday(),
        points
      )?.totalInterestDue ?? 0;

    const principalLeft = Number(record.principalLeft || 0);
    const amountLeft = principalLeft + Number(interestDue || 0);

    return {
      loanId: record._id,
      borrower: getBorrowerName(borrowerDoc),
      borrowerId: record.borrower._id,
      issueDate: issueDateStr,
      loanAmount: Math.ceil(Number(record.amount || 0)),
      amountLeft: Math.ceil(amountLeft),
      unclearedInterest: Math.ceil(Number(interestDue || 0)),
      paid_interest: Math.round(Number(record.interestAmount || 0)),
      agreedLoanDuration: `${Math.round(Number(record.duration || 0))} months`,
      pointsSpent: Math.round(Number(record.pointsSpent || record.pointSpent || 0)),
      loan_status: record.status,
      comment: record.comment ? record.comment : "",
      paymentHistory,
    };
  });
}


export async function createUser(user){
  Validator.schema(Schemas.createUser, user)
  user = _buildUser(user)
  const appearance = {
    userId: user._id,
    layout: "Layout 1",
    color: "gold"
  }
  await User.create(user)
  await Appearance.create(appearance)

  sendUserCreatedEmail(user, password)
}

export async function updateUser(userId, update){
  Validator.schema(Schemas.updateUser, {userId, update})
  await DB.transaction(async()=>{
    const user = await getUserById(userId)
    user.set(update)
    await user.save()
  })
}

export async function updateUserRestricted(userId, update){
  Validator.schema(Schemas.updateUserRestricted, {userId, update})
  await updateUser(userId, update)
}

export async function updateUserPhoto(userId, tempPhotoPath){
  Validator.schema(Schemas.updateUserPhoto, {userId, tempPhotoPath})
  let user
  try{
    user = await getUserById(userId)
  }
  catch(err){
    //remove uploaded photo if user was not found
    if (err instanceof Errors.NotFoundError){
      fs.unlink(tempPhotoPath, (err)=>{
        if(err) throw new Errors.InternalServerError("An error occured deleting uploaded photo", err);
      })
    }

    throw err
  }

  const currentTime = DateUtil.getToday().getTime()
  const fileName = `img/profile-photos/${user.fullName}-${currentTime}.jpg`;
  const permPhotoPath = path.join(publicDirectory, fileName);

  //move photo to the public directory
  try{
    fs.mkdirSync(path.dirname(permPhotoPath), { recursive: true });
    fs.renameSync(tempPhotoPath, permPhotoPath)
  }
  catch(err){
    throw new Errors.InternalServerError("An error occured saving photo",  err)
  }

  //save photo reference to database
  user.photoURL = fileName
  await user.save()
}

export async function deleteUserPhoto(userId){
  Validator.schema(Schemas.deleteUserPhoto, userId)
  const user = await getUserById(userId)
  if (!user.photoURL){
    throw new Errors.BadRequestError("Failed to delete photo, photo not found")
  }
  const fileName = user.photoURL
  const filePath = path.join(publicDirectory, fileName);
  try{
    fs.unlinkSync(filePath)
  }
  catch(err){
    throw new Errors.InternalServerError("An error occured deleting photo", err)
  }

  //update user
  user.photoURL = ""
  await user.save()
}

export async function addPoints(userId, points){
  Validator.schema(Schemas.addPoints, {userId, points})
  await DB.transaction(async()=>{
    const user = await getUserById(userId)
    if (user.points + points < 0) {
      throw new Errors.BadRequestError("Insufficient points balance")
    }

    await User.updateOne({_id: userId}, {$inc: {points}})
    })
}

export async function transferPoints(senderId, recipientId, points, reason){
  Validator.schema(Schemas.transferPoints, {senderId, recipientId, points, reason})
  await PointServiceManager.transferPoints(senderId, recipientId, points, reason)
}

export async function updatePermanentInvestment(userId, {deltaAmount, deltaUnits, newUnitsDate}){
  Validator.schema(Schemas.updatePermanentInvestment, {userId, update: {
    deltaAmount,
    deltaUnits,
    newUnitsDate,
  }})

  let update = {$set: {}, $inc: {}}
  if (newUnitsDate) update.$set["permanentInvestment.unitsDate"] = newUnitsDate
  if (deltaAmount) update.$inc["permanentInvestment.amount"] = deltaAmount
  if (deltaUnits) update.$inc["permanentInvestment.units"] = deltaUnits
  await DB.query(User.updateOne({_id: userId}, update))
}

export async function updateTemporaryInvestment(userId, {deltaAmount, deltaUnits, newUnitsDate}){
  Validator.schema(Schemas.updateTemporaryInvestment, {userId, update: {
    deltaAmount,
    deltaUnits,
    newUnitsDate
  }})

  let update = {$set: {}, $inc: {}}
  if (newUnitsDate) update.$set["temporaryInvestment.unitsDate"] = newUnitsDate
  if (deltaAmount) update.$inc["temporaryInvestment.amount"] = deltaAmount
  if (deltaUnits) update.$inc["temporaryInvestment.units"] = deltaUnits

  await DB.query(User.updateOne({_id: userId}, update))
}

export async function deleteUser(userId){
  Validator.schema(Schemas.deleteUser, userId)
  await DB.query(User.updateOne({_id: userId}, {
    $set: {
      isActive: false
    }
  }))
}

export async function sendUserCreatedEmail(user, password){
  EmailServiceManager.sendEmail({
    sender: "accounts",
    recipient: user.email,
    subject: "Account Created",
    message: `Dear ${user.fullName}, your growthspring account has been created successfuly. Your default login password is: ${password}`
  })
}

//helpers
function _buildUser(user){
  user = {
    ...user,
    _id: new mongoose.Types.ObjectId().toHexString(),
    membershipDate: DateUtil.getToday(),
    permanentInvestment: {
      amount: 0,
      units: 0,
      unitsDate: DateUtil.getToday()
    },
    temporaryInvestment: {
      amount: 0,
      units: 0,
      unitsDate: DateUtil.getToday()
    },
    points: 500,
    isActive: true,
  }

  return user
}

export async function getAdminDashboard(userId) {
  const filterAll = {};
  const pagination = { page: 1, perPage: 100000 }; 
  const sort = { field: "date", order: -1 };
  /*const data = await EarningsServiceManager.getMemberStatementData({
    asOfDate: "2026-11-30",
    clubMonthlyEarnings: [ { month: "2026-01", amount: 916077 }, { month: "2026-02", amount: 1035470 }, { month: "2026-03", amount: 1329927 }, { month: "2026-04", amount: 1412061 }, { month: "2026-05", amount: 1514225.58 }, { month: "2026-06", amount: 1373032.66 }, { month: "2026-07", amount: 1416906 }, { month: "2026-08", amount: 1214391 }, { month: "2026-09", amount: 1368195 }, { month: "2026-10", amount: 1415380 }, { month: "2026-11", amount: 1493776 } ]   // provided by caller
  });*/
  
  const [
    allDeposits,
    allLoans,
    allMembers,
    cashLocations,
  ] = await Promise.all([
    fetchAllDeposits({}, sort, pagination),
    LoansServiceManager.getLoans({ sort, pagination }),
    getUsers(),
    CashLocationServiceManager.getCashLocations()
  ]);

  // ---------- Helpers ----------
  function safeNumber(v) {
    if (v === undefined || v === null) return 0;
    if (typeof v === "number" && !isNaN(v)) return v;
    const digits = String(v).replace(/[^\d.-]/g, "");
    const n = Number(digits);
    return isNaN(n) ? 0 : n;
  }

  function formatCurrency(amount) {
    const safe = Number(amount || 0);
    return "UGX " + Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(safe);
  }

  // Accept dd/mm/yyyy or ISO or Date; return ISO string for internal use or null
  function toISODate(value) {
    if (!value) return null;
    if (value instanceof Date && !isNaN(value)) return value.toISOString();
    if (typeof value === "string") {
      const parts = value.split("/");
      if (parts.length === 3) {
        const [dRaw, mRaw, yRaw] = parts.map((p) => p.trim());
        const d = dRaw.padStart(2, "0");
        const m = mRaw.padStart(2, "0");
        const y = yRaw.length === 2 ? "20" + yRaw : yRaw;
        const isoCandidate = new Date(`${y}-${m}-${d}`); // yyyy-mm-dd
        if (!isNaN(isoCandidate)) return isoCandidate.toISOString();
      }
      const parsed = new Date(value); // try ISO
      if (!isNaN(parsed)) return parsed.toISOString();
    }
    return null;
  }

  // Format ISO string back to dd/mm/yyyy for display
  function displayDateFromISO(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
  }

  // processArray returns array (not string)
  function processArray(array, transformFn) {
    if (!Array.isArray(array) || array.length === 0) return [];
    return transformFn(array);
  }

  // Return totals + sorted items
  function getTotalSumsAndSort(arr = [], dateKey = "date", amountKey = "amount") {
    const items = (arr || []).map((it) => {
      const amountNum = safeNumber(it[amountKey]);
      const dateISO = toISODate(it[dateKey]) || null;
      return {
        ...it,
        [amountKey]: amountNum, // ensure numeric for totals
        dateISO,
      };
    });

    items.sort((a, b) => {
      const da = a.dateISO ? new Date(a.dateISO).getTime() : 0;
      const db = b.dateISO ? new Date(b.dateISO).getTime() : 0;
      return db - da;
    });

    const total = items.reduce((s, it) => s + safeNumber(it[amountKey]), 0);

    return {
      total,
      items,
    };
  }

  // ---------- Resolve location IDs to names (batch) ----------
  let locations = cashLocations || [];

  function resolveLocationName(value) {
    if (!value) return null;
    // If value is an object with _id or id, try to match
    if (typeof value === "object") {
      const vid = String(value._id ?? value.id ?? "");
      const found = locations.find((l) => String(l._id) === vid || String(l.id) === vid);
      if (found) return found.name ?? found.locationName ?? found.displayName ?? vid;
      // fallback to known fields
      return value.name || value.location || vid || null;
    }
    // value is a string - try to find by id or by name
    const str = String(value);
    const foundById = locations.find((l) => String(l._id) === str || String(l.id) === str);
    if (foundById) return foundById.name ?? foundById.locationName ?? foundById.displayName ?? str;
    const foundByName = locations.find((l) => (l.name && String(l.name) === str) || (l.locationName && String(l.locationName) === str));
    if (foundByName) return foundByName.name ?? foundByName.locationName ?? foundByName.displayName ?? str;
    // fallback to returning the string itself
    return str;
  }

  // ---------- Build normalized records ----------

  const allRecords = [];

  // deposits
  for (const deposit of (allDeposits || [])) {
    const dateISO = toISODate(deposit.date);
    const amountNum = safeNumber(deposit.amount);
    allRecords.push({
      __amountNum: amountNum,
      __dateISO: dateISO,
      type: "Deposit",
      // returned/display fields
      amount: formatCurrency(amountNum),
      date: displayDateFromISO(dateISO) || (deposit.date || ""),
      name: deposit.depositor?.fullName || deposit.depositorName || "Unknown",
      destination: resolveLocationName(deposit.cashLocation) || "Not Available",
      notes: `${deposit.type || ""}${deposit.source ? ", " + deposit.source : ""}` || "None",
      isInflow: true,
      isOutflow: false,
    });
  }

  // loans and payments
  for (const loan of (allLoans || [])) {
    if (loan.status != "Pending Approval" ){ 
    const loanDateISO = toISODate(loan.date);
    const loanAmountNum = safeNumber(loan.amount);

    // resolve sources -> string (do not await here; resolution done via locations array)
    let sourceStr = "Not Available";
    if (Array.isArray(loan.sources) && loan.sources.length) {
      sourceStr = loan.sources
        .filter((s) => safeNumber(s.amount) > 0)
        .map((s) => {
          const locVal = s.id;
          return resolveLocationName(locVal);
        })
        .filter(Boolean)
        .join(", ");
    } else {
      sourceStr = resolveLocationName(loan.source) || "Not Available";
    }

    allRecords.push({
      __amountNum: loanAmountNum,
      __dateISO: loanDateISO,
      type: "Loan Issued",
      amount: formatCurrency(loanAmountNum),
      date: displayDateFromISO(loanDateISO) || (loan.date || ""),
      name: loan.borrower?.fullName || "Unknown",
      source: sourceStr,
      isInflow: false,
      isOutflow: true,
    });

    for (const payment of (loan.payments || [])) {
      const payISO = toISODate(payment.date);
      const payAmountNum = safeNumber(payment.amount);
      allRecords.push({
        __amountNum: payAmountNum,
        __dateISO: payISO,
        type: "Loan Payment",
        amount: formatCurrency(payAmountNum),
        date: displayDateFromISO(payISO) || (payment.date || ""),
        name: loan.borrower?.fullName || payment.name || "Unknown",
        destination: resolveLocationName(payment.location) || "Not Available",
        isInflow: true,
        isOutflow: false,
      });
    }
   }
  }

  // ---------- Sort using internal ISO date (descending) ----------
  allRecords.sort((a, b) => {
    const da = a.__dateISO ? new Date(a.__dateISO).getTime() : 0;
    const db = b.__dateISO ? new Date(b.__dateISO).getTime() : 0;
    return db - da;
  });

  // ---------- Group into months and compute numeric totals ----------
  const monthlyRecordsInternal = allRecords.reduce((acc, rec) => {
    const monthKey = rec.__dateISO
      ? new Date(rec.__dateISO).toLocaleString("default", { month: "long", year: "numeric" })
      : (rec.date || "Unknown");

    if (!acc[monthKey]) {
      acc[monthKey] = {
        records: [],
        totalInflow: 0,
        totalOutflow: 0,
        totalDeposits: 0,
        totalLoans: 0,
        totalLoanPayments: 0,
      };
    }

    // keep internal numbers in monthly structure, but put client-facing object in records array
    const clientRecord = {
      type: rec.type,
      amount: rec.amount,
      date: rec.date,
      name: rec.name,
      destination: rec.destination,
      source: rec.source,
      notes: rec.notes,
      isInflow: rec.isInflow,
      isOutflow: rec.isOutflow,
    };

    acc[monthKey].records.push({
      __amountNum: rec.__amountNum || 0,
      __dateISO: rec.__dateISO || null,
      returned: clientRecord,
      type: rec.type,
    });

    if (rec.isOutflow) acc[monthKey].totalOutflow += Number(rec.__amountNum || 0);
    else acc[monthKey].totalInflow += Number(rec.__amountNum || 0);

    if (rec.type === "Deposit") acc[monthKey].totalDeposits += Number(rec.__amountNum || 0);
    else if (rec.type === "Loan Issued") acc[monthKey].totalLoans += Number(rec.__amountNum || 0);
    else if (rec.type === "Loan Payment") acc[monthKey].totalLoanPayments += Number(rec.__amountNum || 0);

    return acc;
  }, {});

  // ---------- Format monthly records for response ----------
  const formattedMonthlyRecords = {};
  for (const [month, data] of Object.entries(monthlyRecordsInternal)) {
    formattedMonthlyRecords[month] = {
      totalInflow: formatCurrency(data.totalInflow),
      totalOutflow: formatCurrency(data.totalOutflow),
      totalDeposits: formatCurrency(data.totalDeposits),
      totalLoans: formatCurrency(data.totalLoans),
      totalLoanPayments: formatCurrency(data.totalLoanPayments),
      records: (data.records || []).map((r) => r.returned),
    };
  }

  function formatDate(dateInput) {
    if (!dateInput) return '';
    const d = new Date(dateInput);
    return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
  }

  // overall totals
  const totalInflow = Object.values(monthlyRecordsInternal).reduce((s, m) => s + (m.totalInflow || 0), 0);
  const totalOutflow = Object.values(monthlyRecordsInternal).reduce((s, m) => s + (m.totalOutflow || 0), 0);
  const netFlow = totalInflow - totalOutflow;

  // Collect unique borrower ids from loans
const borrowerIds = Array.from(
  new Set(
    (allLoans || [])
      .map(l => l?.borrower?._id || l?.borrower?.id)
      .filter(Boolean)
      .map(String)
  )
);

// Parallel fetch & build a map
const borrowers = await Promise.all(
  borrowerIds.map(id =>
    getUserById(id).catch(() => null) 
  )
);

const usersById = Object.fromEntries(
  borrowers.filter(Boolean).map(u => [String(u._id), u])
);

// Now pass the map into the builder (see updated builder below)
const adminLoans = await buildMemberLoanRecords(allLoans, { usersById }, formatDate);
const range = makeInclusiveUtcRange(2026, 0, 1, 2026, 10, 30);

function makeInclusiveUtcRange(y1, m1, d1, y2, m2, d2) {
  const start = new Date(Date.UTC(y1, m1, d1));
  const endExclusive = new Date(Date.UTC(y2, m2, d2 + 1)); // next day at 00:00Z
  return { start, endExclusive };
}
  // Build response
  const response = {
    adminOverview: {
      monthlySummaries: formattedMonthlyRecords,
      totals: {
        totalInflow: formatCurrency(totalInflow),
        totalOutflow: formatCurrency(totalOutflow),
        netFlow: formatCurrency(netFlow),
      },
    },
    allDeposits: processArray(allDeposits, (arr) => getTotalSumsAndSort(arr, "date", "amount")),
    allUsers: allMembers.map(m => ({name: m.fullName, id: m._id })),
    allLoans: adminLoans,
    cashLocations: cashLocations,
    clubFundAnnualSummaries: await AdminServiceManager.toAnnualSummariesForFrontend()
  };
  //const profits = await EarningsServiceManager.previewAnnualProfitDistribution(2025, 2542275);
  //const depositrecords = await AdminServiceManager.demoDepositAnalyticsLogging(range);
  //const loanrecords = await AdminServiceManager.demoLoanAnalyticsLogging();
  /*const total = await EarningsServiceManager.getMonthlyLoanInterestReport({
    periodStart: new Date(2026,0,1),
    periodEnd: new Date(2026,10,30),
    asOfDate: new Date(),
    minLoanStartDate: new Date(2024,0,1),
    skipLoanIds: ["66ac982756dc35be043f9f4d", "66ac98b356dc35be043f9ff5", "66ac985256dc35be043f9fa1", "66ac97f156dc35be043f9ef9", "66ac9b1d56dc35be043fa08e"],
  });
  /*const utilizationRecords =
  await AdminServiceManager.demoSavingsLoanUtilizationLogging({
    asOfDate: new Date(),
    debugSavingsWalkback: true,
  });*/

  /*const report =
  await EarningsServiceManager.getMonthlyLoanInterestPaidReport({
    reportYear: 2026,

    periodStart:
      new Date(2026, 0, 1),

    periodEnd:
      new Date(2026, 11, 30),

    asOfDate:
      new Date(),

    minLoanStartDate:
      new Date(2024, 0, 1),

    skipLoanIds: [
      "66ac982756dc35be043f9f4d",
      "66ac98b356dc35be043f9ff5"
    ],

    skipStartDateFrom:
      null,

    skipStartDateTo:
      null
  });*/

const report =
  await EarningsServiceManager.getMonthlyLoanInterestChargedReport({

    reportYear: 2026,

    periodStart: new Date(2026, 0, 1),

    periodEnd: new Date(2026, 11, 31),

    minLoanStartDate: new Date(2025, 0, 1),

    skipLoanIds: [],

    activeMembersOnly: true,

    includeCapitalizedInterest: false
  });

const loanPaymentsReport = await getOngoingLoansPrincipalReport(); 
//console.log(loanPaymentsReport); 
/*console.log("HR REPORT: Starting...");

const hrReport = await getHRMemberFollowUpReport();

console.log("HR REPORT: Completed", {
  generatedAt: hrReport.generatedAt,
  membersNotSaving: hrReport.membersNotSaving.length,
  membersNotPayingLoans: hrReport.membersNotPayingLoans.length,
  warnings: hrReport.warnings.length,
});

console.log("\nMEMBERS NOT SAVING");

console.table(
  hrReport.membersNotSaving.map(
    ([memberName, lastSavingDate, monthsWithoutSaving]) => ({
      memberName,
      lastSavingDate: lastSavingDate || "Never saved",
      monthsWithoutSaving,
    })
  )
);

console.log("\nMEMBERS NOT PAYING LOANS");

console.table(
  hrReport.membersNotPayingLoans.map(
    ([
      memberName,
      totalOutstandingDebt,
      lastPaymentDate,
      monthsWithoutAnyPayment,
    ]) => ({
      memberName,
      totalOutstandingDebt,
      lastPaymentDate: lastPaymentDate || "Never paid",
      monthsWithoutAnyPayment,
    })
  )
);

if (hrReport.warnings.length > 0) {
  console.warn("\nHR REPORT WARNINGS");
  console.table(hrReport.warnings);
}*/
  //console.log(total);
  return response;
}

export async function getOngoingLoansPrincipalReport() {
  const members = new Map();
  const perPage = 100;
  let page = 1;

  while (true) {
    const batch = await LoansServiceManager.getLoans({
      status: "Ongoing",
      sort: {
        field: "_id",
        order: 1,
      },
      pagination: {
        page,
        perPage,
      },
    });

    for (const loan of batch) {
      const memberId = String(loan.borrower._id || loan.borrower.id);
      const memberName = loan.borrower.fullName || loan.borrower.name;

      if (!members.has(memberId)) {
        members.set(memberId, {
          memberId,
          memberName,
          numberOfLoans: 0,
          totalPrincipal: 0,
          paidPrincipal: 0,
          outstandingPrincipal: 0,
        });
      }

      const member = members.get(memberId);

      member.numberOfLoans++;
      member.totalPrincipal += loan.amount;
      member.outstandingPrincipal += loan.principalLeft;
      member.paidPrincipal += loan.amount - loan.principalLeft;
    }

    if (batch.length < perPage) break;
    page++;
  }

  return [...members.values()].sort(
    (a, b) => b.outstandingPrincipal - a.outstandingPrincipal
  );
}

/**
 * Returns the values required by the two HR follow-up tables.
 *
 * membersNotSaving:
 * [Member Name, Last Saving Date, Months Without Saving]
 *
 * membersNotPayingLoans:
 * [Member Name, Total Outstanding Debt, Last Payment Date,
 *  Months Without Any Payment]
 *
 * Defaults:
 * - At least 3 completed months of inactivity.
 * - Permanent and Temporary deposits count as saving.
 * - Deposits whose source is "Profits" do not count as saving activity.
 * - Loan inactivity considers actual positive payments across all loans.
 * - Outstanding debt includes Ongoing and Bad Loan balances.
 *
 * Dates: YYYY-MM-DD, Africa/Kampala.
 * Blank last dates mean no actual saving/payment exists.
 *
 * Uses current balances and points; historical reporting is not supported.
 * Does not modify database records or write to Google Sheets.
 */
export async function getHRMemberFollowUpReport({
  minimumMonths = 3,
  savingTypes = ["Permanent", "Temporary"],
  excludedSavingSources = ["Profits"],
} = {}) {
  // =========================================================
  // VALIDATION AND HELPERS
  // =========================================================

  if (!Number.isInteger(minimumMonths) || minimumMonths < 1) {
    throw new Error("minimumMonths must be a positive integer.");
  }

  if (
    !Array.isArray(savingTypes) ||
    !Array.isArray(excludedSavingSources)
  ) {
    throw new Error(
      "savingTypes and excludedSavingSources must be arrays."
    );
  }

  const now = new Date();

  const dateFormatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Kampala",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  function idOf(value) {
    if (value == null) return "";

    if (typeof value.toHexString === "function") {
      return value.toHexString();
    }

    return String(value._id ?? value.id ?? value);
  }

  function money(value, label) {
    if (
      value == null ||
      value === "" ||
      !Number.isFinite(Number(value)) ||
      Number(value) < 0
    ) {
      throw new Error(`Missing or invalid ${label}.`);
    }

    return Number(value);
  }

  function dateOf(value, label) {
    const date =
      value == null || value === ""
        ? null
        : new Date(value);

    if (!date || Number.isNaN(date.getTime())) {
      throw new Error(`Missing or invalid ${label}.`);
    }

    return date;
  }

  function dateKey(date) {
    const parts = Object.fromEntries(
      dateFormatter
        .formatToParts(date)
        .map(part => [part.type, part.value])
    );

    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  const today = dateKey(now);

  function monthsSince(date) {
    const [startYear, startMonth, startDay] = dateKey(date)
      .split("-")
      .map(Number);

    const [currentYear, currentMonth, currentDay] = today
      .split("-")
      .map(Number);

    return Math.max(
      0,
      (currentYear - startYear) * 12 +
        currentMonth -
        startMonth -
        (currentDay < startDay ? 1 : 0)
    );
  }

  function rememberLatest(map, memberId, date) {
    if (!map.has(memberId) || date > map.get(memberId)) {
      map.set(memberId, date);
    }
  }

  // =========================================================
  // FETCH ALL LOANS, INCLUDING ALL PAGINATED RESULTS
  // =========================================================

  async function fetchLoans() {
    const loans = [];
    const seen = new Set();

    for (let page = 1; ; page++) {
      const batch = await LoansServiceManager.getLoans({
        sort: {
          field: "_id",
          order: 1,
        },
        pagination: {
          page,
          perPage: 100,
        },
      });

      if (!Array.isArray(batch)) {
        throw new Error("getLoans() did not return an array.");
      }

      if (batch.length === 0) {
        return loans;
      }

      for (const loan of batch) {
        const loanId = idOf(loan._id);

        if (!loanId || seen.has(loanId)) {
          throw new Error(
            "Missing/duplicate loan ID while paging loans. Retry the report."
          );
        }

        seen.add(loanId);
        loans.push(loan);
      }
    }
  }

  const [members, deposits, loans] = await Promise.all([
    getUsers(),
    fetchAllDeposits({}),
    fetchLoans(),
  ]);

  if (!Array.isArray(members) || !Array.isArray(deposits)) {
    throw new Error(
      "Member/deposit services did not return arrays."
    );
  }

  const membersById = new Map(
    members.map(member => [idOf(member._id), member])
  );

  /**
   * Your services use both:
   * { id, name }
   * { _id, fullName }
   *
   * Resolve these references against actual member IDs.
   */
  function memberIdOf(reference) {
    const matches = new Set(
      [
        reference?._id,
        reference?.id,
        reference,
      ]
        .filter(value => value != null)
        .map(idOf)
        .filter(memberId => membersById.has(memberId))
    );

    if (matches.size > 1) {
      throw new Error(
        "Ambiguous member reference in financial records."
      );
    }

    return matches.values().next().value;
  }

  // =========================================================
  // GROUP SAVING AND LOAN ACTIVITY BY MEMBER
  // =========================================================

  const lastSavings = new Map();
  const lastPayments = new Map();
  const openLoans = new Map();

  const savingTypeSet = new Set(savingTypes);
  const excludedSourceSet = new Set(excludedSavingSources);

  for (const deposit of deposits) {
    if (
      !savingTypeSet.has(deposit.type) ||
      excludedSourceSet.has(deposit.source)
    ) {
      continue;
    }

    if (money(deposit.amount, "deposit amount") === 0) {
      continue;
    }

    const memberId = memberIdOf(deposit.depositor);

    if (!membersById.has(memberId)) {
      continue;
    }

    const savingDate = dateOf(
      deposit.date,
      `saving date for member ${memberId}`
    );

    if (savingDate <= now) {
      rememberLatest(lastSavings, memberId, savingDate);
    }
  }

  for (const record of loans) {
    if (
      !["Ongoing", "Bad Loan", "Ended"].includes(record.status)
    ) {
      continue;
    }

    const memberId = memberIdOf(record.borrower);

    /*if (!membersById.has(memberId)) {
      throw new Error(
        `Borrower not found for loan ${record._id}.`
      );
    }*/

    // Work on a copy, leaving the original loan unchanged.
    const loan =
      typeof record.toObject === "function"
        ? record.toObject()
        : { ...record };

    loan.date = dateOf(
      record.date,
      `start date for loan ${record._id}`
    );

    if (loan.date > now) {
      throw new Error(
        `Loan ${record._id} has a future start date.`
      );
    }

    if (
      record.payments != null &&
      !Array.isArray(record.payments)
    ) {
      throw new Error(
        `Invalid payments array for loan ${record._id}.`
      );
    }

    loan.payments = [];

    let lastPayment = null;

    for (const payment of record.payments ?? []) {
      const paymentAmount = money(
        payment.amount,
        `payment amount for loan ${record._id}`
      );

      if (paymentAmount === 0) {
        continue;
      }

      const paymentDate = dateOf(
        payment.date,
        `payment date for loan ${record._id}`
      );

// Compare calendar dates in Africa/Kampala.
// Different times on the same day should not fail validation.
const paymentDay = dateKey(paymentDate);
const loanStartDay = dateKey(loan.date);
const reportDay = dateKey(now);

if (
  paymentDay < loanStartDay ||
  paymentDay > reportDay
) {
  const details = {
    loanId: String(record._id),
    member: membersById.get(memberId)?.fullName,
    paymentAmount,
    loanStartDay,
    paymentDay,
    reportDay,

    // Include timestamps to help identify backdated records
    // or timezone differences.
    loanStartTimestamp: loan.date.toISOString(),
    paymentTimestamp: paymentDate.toISOString(),
    reportTimestamp: now.toISOString(),
  };

  console.error("HR REPORT: Payment date requires review", details);

  throw new Error(
    `Loan ${record._id}: payment dated ${paymentDay} ` +
    `is outside ${loanStartDay} to ${reportDay}. ` +
    `See the logged payment details.`
  );
}

      loan.payments.push({
        amount: paymentAmount,
        date: paymentDate,
      });

      if (!lastPayment || paymentDate > lastPayment) {
        lastPayment = paymentDate;
      }

      // Includes payments on loans that have since been cleared.
      rememberLatest(
        lastPayments,
        memberId,
        paymentDate
      );
    }

    /*
     * Your approval function initializes lastPaymentDate.
     * Therefore, use actual payment records to determine whether
     * a payment occurred. Fall back to the loan's approval date.
     */
    loan.lastPaymentDate = lastPayment ?? loan.date;

    if (record.status === "Ended") {
      continue;
    }

    loan.principalLeft = money(
      record.principalLeft,
      `principalLeft for loan ${record._id}`
    );

    if (loan.principalLeft === 0) {
      continue;
    }

    if (!openLoans.has(memberId)) {
      openLoans.set(memberId, []);
    }

    openLoans.get(memberId).push(loan);
  }

  // =========================================================
  // BUILD THE TWO REPORT TABLES
  // =========================================================

  const membersNotSaving = [];
  const membersNotPayingLoans = [];
  const warnings = [];

  for (const member of members) {
    const memberId = idOf(member._id);
    const memberName = member.fullName;

    if (!memberName) {
      throw new Error(
        `Missing fullName for member ${memberId}.`
      );
    }

    // -------------------------------------------------------
    // MEMBERS NOT SAVING
    // -------------------------------------------------------

    const lastSaving = lastSavings.get(memberId);

    let savingStart = lastSaving;

    // For members who have never saved, count from joining.
    if (!savingStart) {
      try {
        savingStart = dateOf(
          member.membershipDate,
          `membershipDate for ${memberName}`
        );
      } catch (error) {
        warnings.push(
          `${error.message} Cannot determine saving inactivity.`
        );
      }
    }

    if (
      savingStart &&
      monthsSince(savingStart) >= minimumMonths
    ) {
      membersNotSaving.push([
        memberName,
        lastSaving ? dateKey(lastSaving) : "",
        monthsSince(savingStart),
      ]);
    }

    // -------------------------------------------------------
    // MEMBERS NOT PAYING LOANS
    // -------------------------------------------------------

    const memberLoans = openLoans.get(memberId) ?? [];

    if (memberLoans.length === 0) {
      continue;
    }

    // Stable oldest-loan-first ordering.
    memberLoans.sort(
      (a, b) =>
        a.date - b.date ||
        idOf(a._id).localeCompare(idOf(b._id))
    );

    const lastPayment = lastPayments.get(memberId);

    /*
     * If the last payment was on an old, settled loan before
     * the current outstanding loans began, start the inactivity
     * period from the earliest current loan's approval date.
     */
    const inactivityStart =
      lastPayment && lastPayment > memberLoans[0].date
        ? lastPayment
        : memberLoans[0].date;

    const monthsWithoutPayment = monthsSince(
      inactivityStart
    );

    if (monthsWithoutPayment < minimumMonths) {
      continue;
    }

    let totalDebt = 0;

    let availablePoints = money(
      member.points ?? 0,
      `points for ${memberName}`
    );

    let reservedTempUnits = 0;

    for (const loan of memberLoans) {
      let interest;

      if (loan.type === "Standard") {
        const metrics =
          LoansServiceManager.calculateCashInterestDueAmount(
            loan,
            now,
            availablePoints
          );

        interest = money(
          metrics.totalInterestDue,
          `interest for loan ${loan._id}`
        );

        const coveredByPoints = money(
          metrics.pointsInterestDue,
          `points interest for loan ${loan._id}`
        );

        /*
         * Reserve points in memory so the same member's points
         * are not counted repeatedly across multiple loans.
         */
        if (coveredByPoints > 0) {
          const pointValue = money(
            CONSTANTS.POINTS_VALUE_PER_UNIT,
            "point value"
          );

          if (pointValue === 0) {
            throw new Error(
              "Point value must be greater than zero."
            );
          }

          availablePoints = Math.max(
            0,
            availablePoints -
              coveredByPoints / pointValue
          );
        }
      } else if (loan.type === "Interest-Free") {
        const temp = member.temporaryInvestment;

        if (!temp) {
          throw new Error(
            `Missing temporaryInvestment for ${memberName}.`
          );
        }

        const metrics =
          await LoansServiceManager.calculateFreeLoanOverdueMetrics(
            loan,
            {
              temporaryInvestment: {
                amount: money(
                  temp.amount,
                  `temporary savings for ${memberName}`
                ),
                unitsDate: dateOf(
                  temp.unitsDate,
                  `temporary units date for ${memberName}`
                ),
                units:
                  money(
                    temp.units,
                    `temporary units for ${memberName}`
                  ) - reservedTempUnits,
              },
            },
            now
          );

        interest = money(
          metrics.cashInterest,
          `cash interest for loan ${loan._id}`
        );

        // Avoid counting the same temporary units more than once.
        reservedTempUnits += Math.min(
          money(
            metrics.excessUnits,
            `excess units for loan ${loan._id}`
          ),
          money(
            metrics.currentTempSavingsUnits,
            `available temporary units for ${memberName}`
          )
        );
      } else {
        throw new Error(
          `Unsupported loan type '${loan.type}' for loan ${loan._id}.`
        );
      }

      totalDebt += loan.principalLeft + interest;
    }

    membersNotPayingLoans.push([
      memberName,
      Math.round(totalDebt * 100) / 100,
      lastPayment ? dateKey(lastPayment) : "",
      monthsWithoutPayment,
    ]);
  }

  // =========================================================
  // SORT: LONGEST INACTIVITY FIRST
  // =========================================================

  membersNotSaving.sort(
    (a, b) =>
      b[2] - a[2] ||
      a[0].localeCompare(b[0])
  );

  membersNotPayingLoans.sort(
    (a, b) =>
      b[3] - a[3] ||
      b[1] - a[1] ||
      a[0].localeCompare(b[0])
  );

  return {
    generatedAt: now.toISOString(),
    minimumMonths,

    columns: {
      membersNotSaving: [
        "Member Name",
        "Last Saving Date",
        "Months Without Saving",
      ],
      membersNotPayingLoans: [
        "Member Name",
        "Total Outstanding Debt",
        "Last Payment Date",
        "Months Without Any Payment",
      ],
    },

    membersNotSaving,
    membersNotPayingLoans,
    warnings,
  };
}
