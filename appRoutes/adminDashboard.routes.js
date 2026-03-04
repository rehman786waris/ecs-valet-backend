const router = require("express").Router();
const adminEmployeeAuth = require("../middlewares/adminEmployeeAuth");
const controller = require("../controllers/adminDashboard.controller");

router.get("/", adminEmployeeAuth, controller.getAdminDashboard);

module.exports = router;
