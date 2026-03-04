const express = require("express");
const router = express.Router();

const taskController = require("../controllers/task.controller");
const adminEmployeeAuth = require("../middlewares/adminEmployeeAuth");

/* =====================================================
   TASK ROUTES
===================================================== */

// Create task
router.post("/", adminEmployeeAuth, taskController.createTask);

// Get all tasks
router.get("/", adminEmployeeAuth, taskController.getTasks);

// Get task by ID
router.get("/:id", adminEmployeeAuth, taskController.getTaskById);

// Update task
router.put("/:id", adminEmployeeAuth, taskController.updateTask);

// Enable / Disable task
router.patch("/:id/status", adminEmployeeAuth, taskController.toggleTaskStatus);

// Soft delete task
router.delete("/:id", adminEmployeeAuth, taskController.deleteTask);

module.exports = router;
