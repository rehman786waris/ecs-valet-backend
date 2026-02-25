const mongoose = require("mongoose");
const Property = require("../models/properties/property.model");
const BinTag = require("../models/properties/binTag.model");
const Violation = require("../models/violations/violation.model");
const Schedule = require("../models/schedule/schedule.model");
const Task = require("../models/tasks/task.model");
const QrScanLog = require("../models/properties/qrScanLog.model");
const AdminDashboard = require("../models/reports/adminDashboard.model");

const getDayBounds = (dateStr) => {
  const day = new Date(dateStr);
  if (Number.isNaN(day.getTime())) return null;
  const start = new Date(day);
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(day);
  end.setUTCHours(23, 59, 59, 999);
  return { start, end };
};

const getTodayBounds = () => {
  const now = new Date();
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(now);
  end.setUTCHours(23, 59, 59, 999);
  return { start, end };
};

const buildDateRangeMatch = (date, startDate, endDate) => {
  if (date) {
    const bounds = getDayBounds(date);
    if (!bounds) return null;
    return { $gte: bounds.start, $lte: bounds.end };
  }
  if (startDate || endDate) {
    const start = startDate ? new Date(startDate) : null;
    const end = endDate ? new Date(endDate) : null;
    if ((startDate && Number.isNaN(start?.getTime())) || (endDate && Number.isNaN(end?.getTime()))) {
      return null;
    }
    const range = {};
    if (start) range.$gte = start;
    if (end) range.$lte = end;
    return range;
  }
  return null;
};

const resolvePropertyScope = async ({ propertyId, customerId }) => {
  if (propertyId) {
    if (!mongoose.Types.ObjectId.isValid(propertyId)) {
      return { error: { status: 400, message: "Invalid propertyId" } };
    }
    return { propertyFilter: { property: new mongoose.Types.ObjectId(propertyId) } };
  }

  if (customerId) {
    if (!mongoose.Types.ObjectId.isValid(customerId)) {
      return { error: { status: 400, message: "Invalid customerId" } };
    }
    const properties = await Property.find({ customer: customerId, isDeleted: false }).select("_id");
    const propertyIds = properties.map((p) => p._id);
    if (!propertyIds.length) {
      return {
        propertyFilter: { property: { $in: [] } },
        propertyMatch: { _id: { $in: [] } },
      };
    }
    return {
      propertyFilter: { property: { $in: propertyIds } },
      propertyMatch: { _id: { $in: propertyIds } },
    };
  }

  return { propertyFilter: {}, propertyMatch: { isDeleted: false } };
};

const getDailyReportsPayload = async ({ date, startDate, endDate, propertyId, customerId, search, page, limit }) => {
  const safePage = Math.max(parseInt(page) || 1, 1);
  const safeLimit = Math.max(parseInt(limit) || 10, 1);
  const skip = (safePage - 1) * safeLimit;

  const scoped = await resolvePropertyScope({ propertyId, customerId });
  if (scoped.error) return scoped.error;

  const match = { ...scoped.propertyFilter };
  const dateRange = buildDateRangeMatch(date, startDate, endDate);
  if (dateRange === null) {
    return { status: 400, message: "Invalid date range" };
  }
  if (dateRange) {
    match.reportDate = dateRange;
  }

  const searchRegex =
    typeof search === "string" && search.trim()
      ? new RegExp(search.trim(), "i")
      : null;

  const basePipeline = [
    { $match: match },
    {
      $lookup: {
        from: "properties",
        localField: "property",
        foreignField: "_id",
        as: "property",
      },
    },
    { $unwind: "$property" },
    ...(searchRegex
      ? [
          {
            $match: {
              $or: [
                { "property.propertyName": searchRegex },
                { "property.address.street": searchRegex },
                { "property.address.city": searchRegex },
                { "property.address.state": searchRegex },
                { "property.address.zip": searchRegex },
              ],
            },
          },
        ]
      : []),
  ];

  const [totalRows] = await AdminDashboard.aggregate([...basePipeline, { $count: "count" }]);
  const totalRecords = totalRows?.count || 0;

  const data = await AdminDashboard.aggregate([
    ...basePipeline,
    { $sort: { reportDate: -1, createdAt: -1 } },
    { $skip: skip },
    { $limit: safeLimit },
      {
        $project: {
          _id: 1,
          reportDate: 1,
          unitsServiced: 1,
          totalActiveUnits: 1,
          pendingUnits: {
            $cond: [
              { $gt: ["$totalActiveUnits", "$unitsServiced"] },
              { $subtract: ["$totalActiveUnits", "$unitsServiced"] },
              0,
            ],
          },
          buildingsServiced: 1,
          notes: 1,
          property: {
            _id: "$property._id",
            propertyName: "$property.propertyName",
          address: "$property.address",
        },
      },
    },
  ]);

  if (totalRecords) {
    return {
      page: safePage,
      limit: safeLimit,
      totalRecords,
      totalPages: Math.ceil(totalRecords / safeLimit),
      data,
    };
  }

  const propertyMatch = { ...scoped.propertyMatch };
  if (!propertyMatch._id && !propertyMatch.isDeleted) {
    propertyMatch.isDeleted = false;
  }
  if (searchRegex) {
    propertyMatch.$or = [
      { propertyName: searchRegex },
      { "address.street": searchRegex },
      { "address.city": searchRegex },
      { "address.state": searchRegex },
      { "address.zip": searchRegex },
    ];
  }

  const [fallbackTotal, properties] = await Promise.all([
    Property.countDocuments(propertyMatch),
    Property.find(propertyMatch)
      .select("_id propertyName address buildings")
      .sort({ propertyName: 1 })
      .skip(skip)
      .limit(safeLimit)
      .lean(),
  ]);

  const fallbackDate =
    dateRange?.$gte || (date ? getDayBounds(date)?.start : null) || new Date();

  const propertyIds = properties.map((p) => p._id);

  const [activeUnitsByProperty, inactiveUnitsByProperty] = await Promise.all([
    BinTag.aggregate([
      {
        $match: {
          property: { $in: propertyIds },
          isDeleted: false,
          type: "unit",
          status: "Active",
        },
      },
      {
        $group: {
          _id: "$property",
          totalActiveUnits: { $sum: 1 },
        },
      },
    ]),
    BinTag.aggregate([
      {
        $match: {
          property: { $in: propertyIds },
          isDeleted: false,
          type: "Route Checkpoint",
          status: "Inactive",
        },
      },
      {
        $group: {
          _id: "$property",
          pendingUnits: { $sum: 1 },
        },
      },
    ]),
  ]);

  const activeUnitsMap = {};
  activeUnitsByProperty.forEach((row) => {
    activeUnitsMap[row._id.toString()] = row.totalActiveUnits || 0;
  });

  const pendingMap = {};
  inactiveUnitsByProperty.forEach((row) => {
    pendingMap[row._id.toString()] = row.pendingUnits || 0;
  });

  const fallbackData = properties.map((p) => ({
    _id: p._id,
    reportDate: fallbackDate,
    unitsServiced: activeUnitsMap[p._id.toString()] || 0,
    totalActiveUnits: activeUnitsMap[p._id.toString()] || 0,
    pendingUnits: pendingMap[p._id.toString()] || 0,
    buildingsServiced: Array.isArray(p.buildings) ? p.buildings.length : 0,
    notes: "",
    property: {
      _id: p._id,
      propertyName: p.propertyName,
      address: p.address,
    },
  }));

  return {
    page: safePage,
    limit: safeLimit,
    totalRecords: fallbackTotal,
    totalPages: Math.ceil(fallbackTotal / safeLimit),
    data: fallbackData,
  };
};

exports.getAdminDashboard = async (req, res) => {
  try {
    const { date, startDate, endDate, propertyId, customerId, search, page, limit } = req.query || {};

    const scoped = await resolvePropertyScope({ propertyId, customerId });
    if (scoped.error) {
      return res.status(scoped.error.status).json({ message: scoped.error.message });
    }

    const range = buildDateRangeMatch(date, startDate, endDate);
    if (range === null) {
      return res.status(400).json({ message: "Invalid date range" });
    }
    const metricRange = range || getTodayBounds();

    const violationMatch = {
      isDeleted: false,
      createdAt: { $gte: metricRange.$gte, $lte: metricRange.$lte },
      ...scoped.propertyFilter,
    };

    const pendingMatch = {
      isActive: true,
      status: "Pending",
      startDate: { $lte: metricRange.$lte },
      endDate: { $gte: metricRange.$gte },
      ...scoped.propertyFilter,
    };

    let companyPropertyIds = [];
    if (req.user?.company) {
      companyPropertyIds = await Property.find({
        company: req.user.company,
        isDeleted: false,
      }).distinct("_id");
    }

    const checkInPendingMatch = {
      isDeleted: false,
      ...(companyPropertyIds.length ? { property: { $in: companyPropertyIds } } : {}),
    };

    const pickupPipeline = [
      {
        $match: {
          scannedAt: { $gte: metricRange.$gte, $lte: metricRange.$lte },
        },
      },
      {
        $lookup: {
          from: "bintags",
          localField: "binTag",
          foreignField: "_id",
          as: "binTag",
        },
      },
      { $unwind: "$binTag" },
      {
        $match: {
          "binTag.type": "Route Checkpoint",
          ...(scoped.propertyFilter.property
            ? { "binTag.property": scoped.propertyFilter.property }
            : {}),
        },
      },
      { $count: "count" },
    ];

    const [newViolations, buildingsPending, checkInPending, pickupRows, dailyReports] = await Promise.all([
      Violation.countDocuments(violationMatch),
      Task.countDocuments(pendingMatch),
      BinTag.countDocuments(checkInPendingMatch),
      QrScanLog.aggregate(pickupPipeline),
      getDailyReportsPayload({ date, startDate, endDate, propertyId, customerId, search, page, limit }),
    ]);

    if (dailyReports?.status && dailyReports?.message) {
      return res.status(dailyReports.status).json({ message: dailyReports.message });
    }

    return res.json({
      cards: {
        newViolations,
        buildingsPending,
        totalPickups: pickupRows?.[0]?.count || 0,
        checkInPending,
      },
      dailyReports,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};
