import { scaled, asNumber } from "./decimals.js";
import { databaseDay, dateText, requireValue } from "./dates.js";

// Only permanent savings earn these units. Include deposits AFTER the end date
// because the current balance already includes them.
function groupDeposits(deposits, start) {
  const grouped = new Map();
  const seen = new Set();
  for (const deposit of deposits) {
    const day = databaseDay(deposit.date);
    if (day < start) continue;
    if (["Temporary", "Temporary Savings"].includes(deposit.type)) continue;
    requireValue(
      ["Permanent", "Permanent Savings"].includes(deposit.type),
      "Unknown deposit type. Check the deposit reader in units.js.",
      422,
    );
    const id =
      deposit.depositor?._id ?? deposit.depositor?.id ?? deposit.depositor;
    requireValue(
      id && String(id) !== "[object Object]",
      "Missing depositor ID.",
      422,
    );
    if (deposit._id) {
      const key = String(deposit._id);
      requireValue(!seen.has(key), "Duplicate deposit " + key, 422);
      seen.add(key);
    }
    const label =
      "amount on deposit " +
      (deposit._id ?? deposit.date) +
      " for member " +
      id;
    const amount = scaled(deposit.amount, label);
    const memberId = String(id);
    if (!grouped.has(memberId)) grouped.set(memberId, []);
    grouped.get(memberId).push({ day, amount });
  }
  return grouped;
}

// Follow the Deposits Service rule. First earn units on the old balance,
// then change the balance. "stop" is the morning AFTER the final report day.
function calculateOneMember(member, deposits, start, stop) {
  const savings = member.permanentInvestment;
  const anchor = databaseDay(savings.unitsDate);
  const name = member.fullName;
  const stored = scaled(savings.units, "stored units for " + name);
  requireValue(stored >= 0n, "Negative stored units for " + name, 422);
  const current = scaled(savings.amount, "savings for " + name);
  let balance = current;
  for (const deposit of deposits) {
    requireValue(
      deposit.day <= anchor,
      "Deposit after the last savings update for " + name,
      422,
    );
    balance -= deposit.amount;
  }
  requireValue(balance >= 0, "Negative opening savings for " + name, 422);

  let units = 0n;
  let lastDay = start;
  deposits.sort((a, b) => a.day - b.day);
  for (const deposit of deposits) {
    if (deposit.day >= stop) break;
    units += balance * BigInt(deposit.day - lastDay);
    balance += deposit.amount;
    requireValue(balance >= 0, "Negative savings for " + name, 422);
    lastDay = deposit.day;
  }
  units += balance * BigInt(stop - lastDay);

  // Reconcile against stored units independently before allowing a reset.
  let carry = 0n;
  lastDay = stop;
  for (const deposit of deposits) {
    if (deposit.day < stop) continue;
    carry += balance * BigInt(deposit.day - lastDay);
    balance += deposit.amount;
    requireValue(balance >= 0, "Negative savings for " + name, 422);
    lastDay = deposit.day;
  }
  if (anchor >= stop) carry += balance * BigInt(anchor - lastDay);

  let available = stored;
  if (anchor < stop) available += current * BigInt(stop - anchor);
  const reconciled = available === units + carry;
  const nextUnits = anchor >= stop ? stored - units : 0n;

  return {
    memberId: String(member._id),
    memberName: name,
    amount: asNumber(current),
    units: asNumber(units),
    exactUnits: units.toString(),
    storedUnits: asNumber(stored),
    unitsDate: dateText(anchor),
    reconciled,
    nextUnits: reconciled ? asNumber(nextUnits) : null,
    nextUnitsDate: dateText(Math.max(anchor, stop)),
  };
}

export function calculateMemberInvestmentUnits(members, deposits, start, stop) {
  const grouped = groupDeposits(deposits, start);
  const rows = [];
  const ids = new Set();
  for (const member of members) {
    const id = String(member._id);
    requireValue(
      member._id && !ids.has(id),
      "Invalid or duplicate member ID.",
      422,
    );
    ids.add(id);
    const amount = member.permanentInvestment?.amount;
    if (amount === undefined && !member.permanentInvestment) continue;
    if (scaled(amount, "savings for " + member.fullName) <= 0n) continue;
    rows.push(calculateOneMember(member, grouped.get(id) || [], start, stop));
  }
  for (const id of grouped.keys())
    requireValue(ids.has(id), "Missing depositor " + id, 422);
  return rows;
}
