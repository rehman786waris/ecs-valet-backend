const EmployeeClockLog = require("../models/employees/employeeClockLogs.model");

/* ================= CREATE CLOCK LOG (ADMIN/EMPLOYEE) ================= */
exports.createClockLog = async (req, res) => {
  try {
    const isEmployee = req.userType === "EMPLOYEE";
    const { employee, reportingManager, clockIn, reason } = req.body;
    const employeeId = isEmployee ? req.user._id : employee;

    if (!employeeId) {
      return res.status(400).json({ message: "Employee is required" });
    }

    const openLog = await EmployeeClockLog.findOne({
      employee: employeeId,
      clockOut: null,
    });

    if (openLog) {
      return res.status(400).json({
        message: "Employee already clocked in",
      });
    }

    const logPayload = {
      employee: employeeId,
      reportingManager: isEmployee ? req.user.reportingManager : reportingManager,
      clockIn: isEmployee ? new Date() : clockIn,
      reason,
    };

    if (isEmployee) {
      logPayload.source = "mobile";
      logPayload.isManual = false;
    } else {
      logPayload.source = "admin";
      logPayload.isManual = true;
      logPayload.updatedBy = req.user.id;
    }

    const log = await EmployeeClockLog.create(logPayload);

    res.status(201).json({
      message: "Clock-in created successfully",
      log,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/* ================= CLOCK OUT (ADMIN/EMPLOYEE) ================= */
exports.clockOut = async (req, res) => {
  try {
    const isEmployee = req.userType === "EMPLOYEE";
    const log = await EmployeeClockLog.findById(req.params.id);

    if (!log) {
      return res.status(404).json({ message: "Clock log not found" });
    }

    if (isEmployee && log.employee.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Insufficient permissions" });
    }

    if (log.clockOut) {
      return res.status(400).json({ message: "Already clocked out" });
    }

    log.clockOut = new Date();
    log.workDurationMinutes = Math.floor(
      (log.clockOut - log.clockIn) / 60000
    );
    if (!isEmployee) {
      log.updatedBy = req.user.id;
    }

    await log.save();

    res.json({
      message: "Clock-out successful",
      log,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/* ================= GET ALL CLOCK LOGS ================= */
exports.getClockLogs = async (req, res) => {
  const filter = {};
  if (req.userType === "EMPLOYEE") {
    filter.employee = req.user._id;
  }

  const logs = await EmployeeClockLog.find(filter)
    .populate("employee", "firstName lastName")
    .populate("reportingManager", "firstName lastName")
    .sort({ clockIn: -1 });

  res.json(logs);
};

/* ================= GET SINGLE CLOCK LOG ================= */
exports.getClockLogById = async (req, res) => {
  const log = await EmployeeClockLog.findById(req.params.id)
    .populate("employee")
    .populate("reportingManager");

  if (!log) {
    return res.status(404).json({ message: "Clock log not found" });
  }

  if (
    req.userType === "EMPLOYEE" &&
    log.employee &&
    log.employee._id.toString() !== req.user._id.toString()
  ) {
    return res.status(403).json({ message: "Insufficient permissions" });
  }

  res.json(log);
};

/* ================= UPDATE CLOCK LOG ================= */
exports.updateClockLog = async (req, res) => {
  const log = await EmployeeClockLog.findById(req.params.id);

  if (!log) {
    return res.status(404).json({ message: "Clock log not found" });
  }

  Object.assign(log, req.body);
  log.isManual = true;
  log.updatedBy = req.user.id;

  if (log.clockOut && log.clockIn) {
    log.workDurationMinutes = Math.floor(
      (log.clockOut - log.clockIn) / 60000
    );
  }

  await log.save();

  res.json({ message: "Clock log updated", log });
};

/* ================= DELETE CLOCK LOG ================= */
exports.deleteClockLog = async (req, res) => {
  const log = await EmployeeClockLog.findByIdAndDelete(req.params.id);

  if (!log) {
    return res.status(404).json({ message: "Clock log not found" });
  }

  res.json({ message: "Clock log deleted successfully" });
};
