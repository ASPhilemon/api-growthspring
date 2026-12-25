import path from "path"
import express from "express"
import multer from "multer"
import * as RouteController  from "./controller.js"

import { requireUser, requireAdmin } from "../../middleware.js"
import { getUserById } from "./service.js"
import { NotAllowedError } from "../../utils/error-util.js"
import { fileURLToPath } from "url"

const router = express.Router()

//multer set up
const fileURL = import.meta.url
const filePath = fileURLToPath(fileURL)
const moduleDirectory = path.dirname(filePath)
const uploadsDirectory = path.join(moduleDirectory, "..", "..", "uploads")
const upload = multer({ dest: uploadsDirectory,  limits: {
    fileSize: 15 * 1024 * 1024 // 15MB
  } });
const multerMiddleware = upload.single('photo')

async function currentAdmin(req, res, next) {
  const user = await getUserById(req.user._id)
  if (!user.isAdmin || !user.isActive) throw new NotAllowedError()
  next()
}

const origins = process.env.DASHBOARD_ORIGINS?.split(",").map(value => value.trim()).filter(Boolean)
router.use(requireUser)
router.use((req, res, next) => {
  res.set("Cache-Control", "private, no-store")
  const origin = req.headers?.origin
  if (origin && !(origins?.length ? origins.includes(origin) : /^https:\/\/([a-z0-9-]+\.)*growthspringers\.com$/i.test(origin))) {
    throw new NotAllowedError()
  }
  next()
})

router.get(
  "/me",
  RouteController.getMe
)
router.get(
  "/me/dashboard",
  RouteController.getMyDashboard
)
router.get("/me/dashboard/plan", RouteController.getDashboardPlan)
router.put(
  "/me",
  upload.single('photo'),
  RouteController.updateMe
)
router.put(
  "/me/photo",
  multerMiddleware,
  RouteController.updateMyPhoto
)
router.delete(
  "/me/photo",
  multerMiddleware,
  RouteController.deleteMyPhoto
)
router.post(
  "/me/point-transactions",
  RouteController.transferPoints
)
router.post(
  "/me/appearance",
  RouteController.changeAppearance
)
router.get(
  "/me/admin-dashboard",
  requireAdmin, currentAdmin,
  RouteController.getAdminDashboard
)

//admin only
router.use(requireAdmin, currentAdmin)
router.get("/admin-dashbord", RouteController.getAdminDashboard)
router.get(
  "/",
  RouteController.getUsers
)
router.get(
  "/:id",
  RouteController.getUserById
)
router.get(
  "/:id/dashboard",
  RouteController.getUserDashboard
)

router.post(
  "/",
  RouteController.createUser
)
router.put(
  "/:id",
  RouteController.updateUser
)
router.put(
  "/:id/photo",
  multerMiddleware,
  RouteController.updateUserPhoto
)
router.delete(
  "/:id/photo",
  multerMiddleware,
  RouteController.deleteUserPhoto
)
router.delete(
  "/:id",
  RouteController.deleteUser
)

export default router
