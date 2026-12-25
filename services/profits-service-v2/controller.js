import * as ProfitsService from "./service.js";

function sendError(error, res, next) {
  if (error.httpStatus) {
    return res.status(error.httpStatus).json({ message: error.message });
  }
  return next(error);
}

export async function preview(req, res, next) {
  try {
    const report = await ProfitsService.previewAnnualProfitDistribution(
      req.body,
    );
    res.json(report);
  } catch (error) {
    sendError(error, res, next);
  }
}

export async function apply(req, res, next) {
  try {
    const admin = req.user ?? req.currentUser;
    const summary = await ProfitsService.applyAnnualProfitDistribution(
      req.body,
      admin,
    );
    res.json(summary);
  } catch (error) {
    sendError(error, res, next);
  }
}

export async function getDistribution(req, res, next) {
  try {
    const report = await ProfitsService.getDistribution(req.params.startDate);
    res.json(report);
  } catch (error) {
    sendError(error, res, next);
  }
}
