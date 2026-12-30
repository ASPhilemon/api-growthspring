import express from "express";

import * as RouteController from "./controller.js";
import { requireUser, requireAdmin } from "../../middleware.js";

const router = express.Router();

router.use(requireUser);
router.use(requireAdmin);

// General requests
router.get("/standard/position/:borrowerId", RouteController.position);
router.get("/standard/quote/:borrowerId", RouteController.quote);
router.get("/reports/portfolio", RouteController.report("getLoanPortfolioSummary"));
router.get("/reports/monthly-interest", RouteController.report("getMonthlyLoanInterestReport"));
router.get("/reports/interest", RouteController.report("getLoanInterestReport"));
router.get("/reports/payments", RouteController.report("getLoanPaymentsReport"));
router.get("/reports/performance", RouteController.report("getMembersLoanPerformance"));
router.get("/reports/projections", RouteController.report("getLoanProjections"));
router.get("/:id/summary", RouteController.summary);
router.get("/:id/statement", RouteController.statement);
router.get("/:id/activities", RouteController.activities);
router.get("/:id/interest", RouteController.breakdown);
router.patch("/:id/payments/:paymentId", RouteController.updatePayment);
router.delete("/:id/payments/:paymentId", RouteController.deletePayment);
router.post("/interest-free/principal-left", RouteController.calculateFreeLoanPrincipleLeft);
router.get("/", RouteController.getLoans);
router.get("/:id", RouteController.getLoanById);
router.get("/:id/payments", RouteController.getLoanPayments);
router.get("/:id/payments/:paymentId", RouteController.getLoanPayment);
router.post("/initiate", RouteController.initiateLoan);
router.post("/approve/:id", RouteController.approveLoan);
router.post("/cancel/:id", RouteController.cancelLoanRequest);
router.post("/payment/:id", RouteController.processLoanPayment);

// General helper functions
router.post("/calculate-total-months-due", RouteController.calculateTotalMonthsDue);
router.post("/calculate-point-months-accrued", RouteController.calculatePointMonthsAccrued);

// Standard loan functions
router.get("/standard/limit/:borrowerId", RouteController.calculateStandardLoanLimit);

// Functions to determine interest charged in a specific period
router.post("/aggregated-loan-interest-by-period", RouteController.getAggregatedLoanInterestByPeriod);
router.post("/loan-effective-end-date", RouteController.getLoanEffectiveEndDate);

// Loan limit multiplier
router.post("/limit-multiplier", RouteController.getLimitMultiplier);

// Helper functions for standard loan payments
router.post("/standard/principal-paid", RouteController.calculateStandardLoanPrincipalPaid);
router.post("/total-interest-due-amount", RouteController.calculateTotalInterestDueAmount);
router.post("/cash-interest-due-amount", RouteController.calculateCashInterestDueAmount);
router.post("/points-consumed", RouteController.calculatePointsConsumed);
router.post("/points-interest-due-amount", RouteController.calculatePointsInterestDueAmount);
router.post("/points-months-due", RouteController.calculatePointsMonthsDue);

// Temporary loans (Interest-Free)
router.post("/interest-free/eligibility", RouteController.calculateFreeLoanEligibility);
router.post("/interest-free/principle-left", RouteController.calculateFreeLoanPrincipleLeft);
router.post("/interest-free/overdue-metrics", RouteController.calculateFreeLoanOverdueMetrics);

router.use((error, req, res, next) => {
  if (error instanceof RangeError) return res.status(400).json({ error: error.message, data: null });
  next(error);
});
export default router;
