const express = require("express");
const router = express.Router();
const clockLogController = require("../controllers/employeeClockLog.controller");
const adminAuth = require("../middlewares/adminAuthMiddleware");
const adminManagerEmployeeAuth = require("../middlewares/adminManagerEmployeeAuth");

// Admin only
router.post("/", adminManagerEmployeeAuth, clockLogController.createClockLog);
router.post("/:id/clock-out", adminManagerEmployeeAuth, clockLogController.clockOut);
router.get("/", adminManagerEmployeeAuth, clockLogController.getClockLogs);
router.get("/:id", adminManagerEmployeeAuth, clockLogController.getClockLogById);
router.put("/:id", adminAuth, clockLogController.updateClockLog);
router.delete("/:id", adminAuth, clockLogController.deleteClockLog);

module.exports = router;
