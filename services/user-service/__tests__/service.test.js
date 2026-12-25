import { jest, test, expect } from "@jest/globals"

const member = { _id: "m", isActive: true, points: 0, permanentInvestment: { amount: 250000 } }
const loan = { type: "Standard", date: new Date(), amount: 100000, duration: 3 }
const records = [
  { ...loan, status: "Ongoing", principalLeft: 60000, comment: "Reminder" },
  { ...loan, status: "Ended", principalLeft: 0, interestAmount: 6000 }
]
const find = jest.fn(() => ({
  select() { return this },
  sort() { return this },
  lean() { return structuredClone(records) }
}))
jest.unstable_mockModule("../service.js", () => ({ getUserById: async () => member, getUsers: jest.fn() }))
jest.unstable_mockModule("../models.js", () => ({
  User: { aggregate: () => [{ pool: 500000, matchingNames: 1 }] }
}))
jest.unstable_mockModule("../../deposit-service/models.js", () => ({ Deposit: { aggregate: () => [] } }))
jest.unstable_mockModule("../../profits-service/models.js", () => ({ Earnings: { aggregate: () => [] } }))
jest.unstable_mockModule("../../loan-service/models.js", () => ({ Loan: { find } }))
jest.unstable_mockModule("../../loan-service/service.js", () => ({
  calculateCashInterestDueAmount: () => ({ totalInterestDue: 2500, totalInterest: 4000 }),
  calculateStandardLoanLimit: () => ({ loanLimit: 120000 })
}))
for (const name of ["deposit", "admin", "cash-location"]) {
  jest.unstable_mockModule("../../" + name + "-service/service.js", () => ({}))
}
const { getUserDashboard, getDashboardPlan } = await import("../dashboard.js")

test("returns the member's pending principal plus interest and keeps ended principal separate", async () => {
  const { home, loans } = await getUserDashboard("m")
  expect(find).toHaveBeenCalledWith({
    "borrower.id": "m", type: "Standard", status: { $in: ["Ongoing", "Ended"] }
  })
  expect(home.pool).toBe(500000)
  expect(home.available).toBe(120000)
  expect(loans.pendingPayments).toBe(62500)
  expect(loans.paidPrincipal).toBe(100000)
  expect(loans.rows.find(row => row.status === "Ongoing").comment).toBe("Reminder")
})

test("rejects negative amounts and over-limit quotes", async () => {
  for (const amount of ["-1", "120001"]) {
    await expect(getDashboardPlan("m", { amount, duration: "2" })).rejects.toMatchObject({ statusCode: 400 })
  }
})
