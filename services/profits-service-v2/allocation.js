import { scaled, asNumber } from "./decimals.js";
import { requireValue } from "./dates.js";

// Keep two decimal places when adding the income sources. Round once at the end.
export function calculateIncome(sources, taxRate) {
  requireValue(
    Array.isArray(sources) && sources.length > 0,
    "Add at least one income source.",
  );
  requireValue(
    Number.isFinite(taxRate) && taxRate >= 0 && taxRate <= 1,
    "Supply taxRate as a fraction between 0 and 1.",
  );
  let totalCents = 0;
  const incomeSources = [];
  for (const source of sources) {
    const name = source?.name ?? source?.month;
    requireValue(
      typeof name === "string" && name.trim(),
      "Each income source needs a name.",
    );
    const amount = source.amount;
    const cents = Math.round(amount * 100);
    requireValue(
      Number.isSafeInteger(cents) && amount >= 0 && amount === cents / 100,
      "Use a non-negative amount with up to two decimal places for " + name,
    );
    totalCents += cents;
    incomeSources.push({ name: name.trim(), amount });
  }
  requireValue(Number.isSafeInteger(totalCents), "Income is too large.");
  const totalProfit = totalCents / 100;
  const roundedProfit = Math.round(totalProfit);
  // Integer arithmetic avoids floating point errors at half a shilling.
  const rate = Math.round(taxRate * 100000000);
  requireValue(
    rate / 100000000 === taxRate,
    "Tax rate supports up to eight decimal places.",
  );
  const divisor = 100n * 100000000n;
  const clubTax = Number(
    (BigInt(totalCents) * BigInt(rate) + divisor / 2n) / divisor,
  );
  const amountForDistribution = roundedProfit - clubTax;
  return {
    incomeSources,
    totalProfit,
    roundedProfit,
    taxRate,
    clubTax,
    amountForDistribution,
  };
}

export function allocateProfit(rows, amount) {
  let exactTotal = 0n;
  for (const row of rows) {
    row.weight =
      row.exactUnits === undefined
        ? scaled(row.units, "units")
        : BigInt(row.exactUnits);
    exactTotal += row.weight;
    delete row.exactUnits;
  }
  const totalUnits = asNumber(exactTotal);
  requireValue(
    totalUnits > 0 || amount === 0,
    "There are no investment units to share this income.",
    422,
  );
  let remaining = amount;
  for (const row of rows) {
    row.ownershipPercentage = totalUnits ? (row.units / totalUnits) * 100 : 0;
    // BigInt keeps the product exact, even for billions of units.
    const product = row.weight * BigInt(amount);
    const divisor = exactTotal || 1n;
    row.earnings = Number(product / divisor);
    row.remainder = product % divisor;
    delete row.weight;
    remaining -= row.earnings;
  }

  // Give each leftover shilling to the next largest fractional share.
  rows.sort((a, b) => {
    if (a.remainder === b.remainder)
      return a.memberId.localeCompare(b.memberId);
    return a.remainder > b.remainder ? -1 : 1;
  });
  for (let i = 0; i < remaining; i++) rows[i].earnings++;
  for (const row of rows) delete row.remainder;
  return totalUnits;
}
