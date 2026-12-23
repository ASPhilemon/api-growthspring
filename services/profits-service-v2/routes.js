import express from "express";
import * as RouteController from "./controller.js";
import { requireUser, requireAdmin } from "../../middleware.js";

const router = express.Router();
router.use(requireUser);
router.use(requireAdmin);

router.post("/preview", RouteController.preview);
router.post("/apply", RouteController.apply);
router.get("/distributions/:startDate", RouteController.getDistribution);

export default router;
