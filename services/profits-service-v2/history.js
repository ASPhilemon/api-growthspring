import {
  ACCOUNT_BALANCE_RANGES,
  categorizeAmounts,
} from "../../utils/financial-analytics-util.js";
import * as DB from "../../utils/db-util.js";
import {
  Earnings,
  Units,
  FundTransactions,
  MonthlyInterestRecord,
} from "./models.js";
import * as UserServiceManager from "../user-service/service.js";
function toFiniteNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function safeStr(v, fallback = "") {
  const s = v === undefined || v === null ? "" : String(v);
  return s.trim() ? s : fallback;
}

function safeId(v) {
  if (v === undefined || v === null) return "";
  return String(v);
}
export async function getEarnings(filter = null) {
  if (!filter) return await DB.query(Earnings.find({}));

  const userId = typeof filter === "string" ? filter : filter?.userId;
  if (!userId) return [];
  if (Earnings.schema.path("memberId"))
    return DB.query(Earnings.find({ memberId: userId }));

  const user = await UserServiceManager.getUserById(userId);
  if (!user) return [];

  return await DB.query(Earnings.find({ fullName: user.fullName }));
}

export async function getUnits(filter = null) {
  if (!filter) return await DB.query(Units.find({}));

  const userId = typeof filter === "string" ? filter : filter?.userId;
  if (!userId) return [];
  if (Units.schema.path("memberId"))
    return DB.query(Units.find({ memberId: userId }));

  const user = await UserServiceManager.getUserById(userId);
  if (!user) return [];

  return await DB.query(Units.find({ fullName: user.fullName }));
}

/* ========================================================================== */
/* Earnings standings                                                         */
/* ========================================================================== */

export async function generateEarningAccountStandings(earningRecords = []) {
  const records = Array.isArray(earningRecords) ? earningRecords : [];

  const totalsById = {};
  const nameById = {};

  records.forEach((record, idx) => {
    const memberId =
      safeId(record?.member?.id) ||
      safeId(record?.memberId) ||
      safeId(record?._id) ||
      `unknown:${idx}`;

    const memberName =
      safeStr(record?.member?.name) ||
      safeStr(record?.fullName) ||
      safeStr(record?.name) ||
      "Unknown";

    const amount = toFiniteNumber(record?.amount);

    if (!Object.prototype.hasOwnProperty.call(totalsById, memberId)) {
      totalsById[memberId] = 0;
    }
    totalsById[memberId] += amount;

    if (!nameById[memberId]) nameById[memberId] = memberName;
  });

  const memberTotals = Object.keys(totalsById)
    .map((id) => ({
      id,
      name: nameById[id] ?? "Unknown",
      total: totalsById[id],
    }))
    .sort((a, b) => {
      if (b.total !== a.total) return b.total - a.total;
      return a.name.localeCompare(b.name);
    });

  const standings = categorizeAmounts(totalsById, ACCOUNT_BALANCE_RANGES);

  return { standings, memberTotals };
}
