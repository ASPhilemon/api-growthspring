import { createHash } from "node:crypto";
import { calendarDay, databaseDay, dateText, requireValue } from "./dates.js";
import { calculateMemberInvestmentUnits } from "./units.js";
import { calculateIncome, allocateProfit } from "./allocation.js";

export function readRequest(input, defaultRate) {
  requireValue(input && typeof input === "object", "Supply a JSON object.");
  const endDate = input.endDate ?? input.asOfDate;
  const stop = calendarDay(endDate) + 1;
  const startDate = input.startDate ?? endDate.slice(0, 4) + "-01-01";
  const start = calendarDay(startDate);
  requireValue(start < stop, "Start date must be on or before the end date.");
  let sources = input.incomeSources ?? input.clubMonthlyEarnings;
  // Existing API callers can still submit a manual list of income sources.
  const loanInterest = input.loanInterest;
  if (loanInterest != null) {
    requireValue(
      Number.isSafeInteger(loanInterest.legacy) && Number.isSafeInteger(loanInterest.flat),
      "Supply both loan interest subtotals.",
    );
    sources ??= [];
    requireValue(Array.isArray(sources), "Supply a list of other income sources.");
    requireValue(
      !sources.some((s) => /^(?:(?:legacy|flat[- ]rate) )?loan interest(?: charged)?$/i.test(String(s?.name ?? s?.month ?? "").trim())),
      "Loan interest is already included.",
    );
    sources = [
      { name: "Legacy loan interest", amount: loanInterest.legacy },
      { name: "Flat-rate loan interest", amount: loanInterest.flat },
      ...sources,
    ];
  }
  const income = calculateIncome(sources, input.taxRate ?? defaultRate);
  const sortBy = input.sortBy ?? "units";
  const order = input.order ?? (sortBy === "name" ? "asc" : "desc");
  requireValue(
    ["units", "amount", "earnings", "name"].includes(sortBy),
    "Unknown sortBy.",
  );
  requireValue(["asc", "desc"].includes(order), "Use asc or desc.");
  return { start, stop, income, sortBy, order, loanInterest };
}

export function buildPreview(request, members, deposits, openStart) {
  const { start, stop, income, sortBy, order } = request;
  requireValue(
    start >= calendarDay(openStart),
    "This period has already been distributed.",
    409,
  );
  const rows = calculateMemberInvestmentUnits(members, deposits, start, stop);
  const totalUnits = allocateProfit(rows, income.amountForDistribution);
  const report = {
    startDate: dateText(start),
    endDate: dateText(stop - 1),
    ...income,
    ...(request.loanInterest && { loanInterest: {
      legacy: request.loanInterest.legacy, flat: request.loanInterest.flat,
    } }),
    totalUnits,
    members: rows,
  };

  // Sign the same ordered figures for every display sort. Apply recalculates them.
  rows.sort((a, b) => a.memberId.localeCompare(b.memberId));
  report.previewId = createHash("sha256")
    .update(JSON.stringify(report))
    .digest("hex");
  rows.sort((a, b) => {
    let difference;
    if (sortBy === "name")
      difference = a.memberName.localeCompare(b.memberName);
    else difference = a[sortBy] - b[sortBy];
    return order === "asc" ? difference : -difference;
  });
  report.openStart = openStart;
  report.canApply =
    report.startDate === openStart &&
    stop <= databaseDay(new Date()) &&
    rows.length > 0 &&
    rows.every((row) => row.reconciled);
  return report;
}

export function printPreview(report) {
  console.table(report.incomeSources);
  console.log(
    "Club units",
    report.totalUnits,
    "Tax",
    report.clubTax,
    "Available UGX",
    report.amountForDistribution,
  );
  const table = report.members.map((row) => ({
    member: row.memberName,
    units: row.units,
    percentage: row.ownershipPercentage.toFixed(6),
    earningsUGX: row.earnings,
    reconciled: row.reconciled,
  }));
  console.table(table);
}
