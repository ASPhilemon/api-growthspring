import CONSTANTS from "../../src/config/constants.js";
import { readRequest, printPreview } from "./preview.js";
import { distributions, loadPreview } from "./data.js";
import { applyDistribution } from "./distribution.js";
import { calendarDay, requireValue } from "./dates.js";

// Existing dashboard imports remain available.
export {
  getEarnings,
  getUnits,
  generateEarningAccountStandings,
} from "./history.js";
export {
  getMonthlyLoanInterestPaidReport,
  getMonthlyLoanInterestChargedReport,
} from "./dashboard-reports.js";

export async function previewAnnualProfitDistribution(input) {
  const request = readRequest(input, CONSTANTS.ANNUAL_TAX_RATE);
  const report = await loadPreview(request);
  printPreview(report);
  return report;
}

export async function applyAnnualProfitDistribution(submission, admin) {
  const request = readRequest(submission?.input, CONSTANTS.ANNUAL_TAX_RATE);
  return applyDistribution(request, submission, admin);
}

export async function getDistribution(startDate) {
  calendarDay(startDate);
  const report = await distributions().findOne({ _id: startDate });
  requireValue(report, "No saved distribution for that start date.", 404);
  return report;
}
