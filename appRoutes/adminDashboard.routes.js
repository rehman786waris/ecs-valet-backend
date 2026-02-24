const router = require("express").Router();
const adminAuth = require("../middlewares/adminAuthMiddleware");
const controller = require("../controllers/adminDashboard.controller");

router.get("/", adminAuth, controller.getAdminDashboard);

module.exports = router;
