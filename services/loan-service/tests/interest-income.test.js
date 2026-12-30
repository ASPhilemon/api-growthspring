import assert from "node:assert/strict";
import { readRequest, buildPreview } from "../../profits-service-v2/preview.js";
const test = globalThis.test ?? (await import("node:test")).test;

const period = { startDate: "2026-01-01", endDate: "2026-01-31" };
const charges = { legacy: 20000, flat: 15000 };
const fees = [{ name: "Fees", amount: 5000 }];

test("include both charged amounts once alongside other income before tax", () => {
  const { income } = readRequest({ ...period, loanInterest: charges, incomeSources: fees }, 0.2);
  assert.equal(income.totalProfit, 40000);
  assert.equal(income.clubTax, 8000);
  assert.equal(income.amountForDistribution, 32000);
  assert.equal(income.incomeSources.length, 3);
  assert.equal(readRequest({ ...period, loanInterest: charges }, 0.2).income.totalProfit, 35000);
  assert.equal(readRequest({ ...period, incomeSources: fees }, 0.2).income.totalProfit, 5000);
});

test("reject duplicate interest and missing subtotals", () => {
  assert.throws(() => readRequest({ ...period, loanInterest: { flat: 50 } }, 0.2));
  assert.throws(() => readRequest({
    ...period, loanInterest: charges, incomeSources: [{ name: "Loan interest", amount: 35000 }],
  }, 0.2));
});

test("a manual income list cannot replace a checked report under the same preview ID", () => {
  const request = readRequest({ ...period, loanInterest: charges }, 0.2);
  const manual = readRequest({ ...period, incomeSources: request.income.incomeSources }, 0.2);
  const members = [{ _id: "a", fullName: "Member",
    permanentInvestment: { amount: 100000, unitsDate: period.startDate, units: 0 } }];
  const preview = (r) => buildPreview(r, members, [], period.startDate);
  assert.notEqual(preview(request).previewId, preview(manual).previewId);
});
