const Task = require("../models/tasks/task.model");
const User = require("../models/userModel");
const Employee = require("../models/employees/employee.model");

/* =====================================================
   CREATE TASK
===================================================== */
exports.createTask = async (req, res) => {
  try {
    const currentUserId = req.user?._id || req.user?.id;
    const {
      title,
      description,
      startDate,
      endDate,
      frequency,
      weekDays,
      property,
      photoRequired,
      notifyPropertyManager,
    } = req.body;

    const taskOwnerType = req.userType === "EMPLOYEE" ? "Employee" : "User";
    const createdByType = taskOwnerType;

    const task = await Task.create({
      title,
      description,
      startDate,
      endDate,
      frequency,
      weekDays,
      taskOwnerType,
      taskOwner: currentUserId,
      property,
      photoRequired,
      notifyPropertyManager,
      createdByType,
      createdBy: currentUserId,
    });

    res.status(201).json({
      message: "Task created successfully",
      data: task,
    });
  } catch (error) {
    res.status(500).json({
      message: "Failed to create task",
      error: error.message,
    });
  }
};


/* =====================================================
   GET ALL TASKS (pagination + search)
===================================================== */
exports.getTasks = async (req, res) => {
  try {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Number(req.query.limit) || 10, 100);
    const { search = "", status } = req.query;

    const query = { isActive: true };

    if (status) query.status = status;

    if (search) {
      query.title = { $regex: search, $options: "i" };
    }

    const [tasks, total] = await Promise.all([
      Task.find(query)
        .populate("property", "propertyName")
        .populate("createdBy", "firstName lastName")
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Task.countDocuments(query),
    ]);

    const userIds = new Set();
    const employeeIds = new Set();
    const createdByUserIds = new Set();
    const createdByEmployeeIds = new Set();

    for (const task of tasks) {
      if (!task.taskOwner && task.createdBy) {
        task.taskOwner = task.createdBy._id || task.createdBy;
        if (!task.taskOwnerType) task.taskOwnerType = "User";
      }

      const ownerId = task.taskOwner?._id || task.taskOwner;
      if (!ownerId) continue;

      if (task.taskOwnerType === "Employee") {
        employeeIds.add(String(ownerId));
      } else {
        userIds.add(String(ownerId));
      }
    }

    for (const task of tasks) {
      const creatorId = task.createdBy?._id || task.createdBy;
      if (!creatorId) continue;
      const type = task.createdByType || "User";
      if (type === "Employee") {
        createdByEmployeeIds.add(String(creatorId));
      } else {
        createdByUserIds.add(String(creatorId));
      }
    }

    const [users, employees, createdByUsers, createdByEmployees] = await Promise.all([
      userIds.size
        ? User.find({ _id: { $in: [...userIds] } })
            .select("firstName lastName")
            .lean()
        : [],
      employeeIds.size
        ? Employee.find({ _id: { $in: [...employeeIds] } })
            .select("firstName lastName")
            .lean()
        : [],
      createdByUserIds.size
        ? User.find({ _id: { $in: [...createdByUserIds] } })
            .select("firstName lastName")
            .lean()
        : [],
      createdByEmployeeIds.size
        ? Employee.find({ _id: { $in: [...createdByEmployeeIds] } })
            .select("firstName lastName")
            .lean()
        : [],
    ]);

    const userMap = new Map(users.map((u) => [String(u._id), u]));
    const employeeMap = new Map(employees.map((e) => [String(e._id), e]));
    const createdByUserMap = new Map(createdByUsers.map((u) => [String(u._id), u]));
    const createdByEmployeeMap = new Map(createdByEmployees.map((e) => [String(e._id), e]));

    for (const task of tasks) {
      const ownerId = task.taskOwner?._id || task.taskOwner;
      if (!ownerId) {
        task.taskOwner = null;
        continue;
      }
      const idStr = String(ownerId);
      let owner = null;
      if (task.taskOwnerType === "Employee") {
        owner = employeeMap.get(idStr) || null;
      } else {
        owner = userMap.get(idStr) || null;
      }
      task.taskOwner = owner;
    }

    for (const task of tasks) {
      if (task.startDate && task.endDate) {
        const start = new Date(task.startDate);
        const end = new Date(task.endDate);
        const startStr = Number.isNaN(start.getTime())
          ? null
          : start.toISOString().slice(0, 10);
        const endStr = Number.isNaN(end.getTime())
          ? null
          : end.toISOString().slice(0, 10);
        task.dateRange = startStr && endStr ? `${startStr} to ${endStr}` : null;
      } else {
        task.dateRange = null;
      }
    }

    for (const task of tasks) {
      const creatorId = task.createdBy?._id || task.createdBy;
      if (!creatorId) {
        task.createdBy = null;
        continue;
      }
      const type = task.createdByType || "User";
      const idStr = String(creatorId);
      if (type === "Employee") {
        task.createdBy = createdByEmployeeMap.get(idStr) || null;
      } else {
        task.createdBy = createdByUserMap.get(idStr) || null;
      }
    }

    res.json({
      total,
      page,
      limit,
      data: tasks,
    });
  } catch (error) {
    res.status(500).json({
      message: "Failed to fetch tasks",
      error: error.message,
    });
  }
};


/* =====================================================
   GET TASK BY ID
===================================================== */
exports.getTaskById = async (req, res) => {
  try {
    const task = await Task.findById(req.params.id)
      .populate("property", "name")
      .lean();

    if (!task || !task.isActive) {
      return res.status(404).json({ message: "Task not found" });
    }

    if (!task.taskOwner && task.createdBy) {
      task.taskOwner = task.createdBy._id || task.createdBy;
      if (!task.taskOwnerType) task.taskOwnerType = "User";
    }

    const ownerId = task.taskOwner?._id || task.taskOwner;
    if (ownerId) {
      if (task.taskOwnerType === "Employee") {
        task.taskOwner = await Employee.findById(ownerId)
          .select("firstName lastName")
          .lean();
      } else {
        task.taskOwner = await User.findById(ownerId)
          .select("firstName lastName")
          .lean();
      }
    } else {
      task.taskOwner = null;
    }

    const creatorId = task.createdBy?._id || task.createdBy;
    const creatorType = task.createdByType || "User";
    if (creatorId) {
      if (creatorType === "Employee") {
        task.createdBy = await Employee.findById(creatorId)
          .select("firstName lastName")
          .lean();
      } else {
        task.createdBy = await User.findById(creatorId)
          .select("firstName lastName")
          .lean();
      }
    } else {
      task.createdBy = null;
    }

    res.json(task);
  } catch (error) {
    res.status(500).json({
      message: "Failed to fetch task",
      error: error.message,
    });
  }
};


/* =====================================================
   UPDATE TASK
===================================================== */
exports.updateTask = async (req, res) => {
  try {
    const task = await Task.findById(req.params.id);

    if (!task || !task.isActive) {
      return res.status(404).json({ message: "Task not found" });
    }

    // Protect system fields
    delete req.body.createdBy;
    delete req.body.completedAt;
    delete req.body.taskOwner;
    delete req.body.taskOwnerType;

    Object.assign(task, req.body);

    const currentUserId = req.user?._id || req.user?.id;
    const taskOwnerType = req.userType === "EMPLOYEE" ? "Employee" : "User";
    task.taskOwnerType = taskOwnerType;
    task.taskOwner = currentUserId;

    // Auto-set completedAt
    if (req.body.status === "Completed") {
      task.completedAt = new Date();
    }

    if (req.body.status && req.body.status !== "Completed") {
      task.completedAt = null;
    }

    await task.save();

    res.json({
      message: "Task updated successfully",
      data: task,
    });
  } catch (error) {
    res.status(500).json({
      message: "Failed to update task",
      error: error.message,
    });
  }
};



/* =====================================================
   ENABLE / DISABLE TASK
===================================================== */
exports.toggleTaskStatus = async (req, res) => {
  try {
    const task = await Task.findById(req.params.id);

    if (!task) {
      return res.status(404).json({ message: "Task not found" });
    }

    task.isActive = !task.isActive;
    await task.save();

    res.json({
      message: `Task ${task.isActive ? "enabled" : "disabled"} successfully`,
      data: task,
    });
  } catch (error) {
    res.status(500).json({
      message: "Failed to update task status",
      error: error.message,
    });
  }
};

/* =====================================================
   DELETE TASK (SOFT DELETE)
===================================================== */
exports.deleteTask = async (req, res) => {
  try {
    const task = await Task.findById(req.params.id);

    if (!task) {
      return res.status(404).json({ message: "Task not found" });
    }

    task.isActive = false;
    task.status = "Cancelled";
    await task.save();

    res.json({
      message: "Task deleted successfully",
    });
  } catch (error) {
    res.status(500).json({
      message: "Failed to delete task",
      error: error.message,
    });
  }
};
