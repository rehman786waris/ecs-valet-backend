const MessageBroadcast = require("../models/message_broadcast/messageBroadcast.model");
const MessageBroadcastLog = require("../models/message_broadcast/messageBroadcastLog.model");
const User = require("../models/userModel");
const PropertyManager = require("../models/propertyManagerModel");
const Employee = require("../models/employees/employee.model");
const Property = require("../models/properties/property.model");
const mongoose = require("mongoose");

const resolveCreatedByType = (userType) => {
  if (userType === "PROPERTY_MANAGER") return "PropertyManager";
  if (userType === "EMPLOYEE") return "Employee";
  return "User";
};

const resolveCompanyId = async (req) => {
  if (req.user?.company) return req.user.company;

  if (req.userType === "PROPERTY_MANAGER") {
    const propertyId = Array.isArray(req.user.properties)
      ? req.user.properties[0]
      : null;
    if (propertyId) {
      const property = await Property.findById(propertyId).select("company");
      return property?.company || null;
    }
  }

  if (req.userType === "EMPLOYEE") {
    const employeeProperties =
      Array.isArray(req.user.properties) && req.user.properties.length
        ? req.user.properties
        : req.user.property
          ? [req.user.property]
          : [];
    if (!employeeProperties.length) return null;
    const property = await Property.findById(employeeProperties[0]).select(
      "company"
    );
    return property?.company || null;
  }

  return null;
};

const normalizeRecipients = (body) => {
  if (Array.isArray(body.recipients)) return body.recipients;
  if (Array.isArray(body.userIds)) return body.userIds;
  if (body.recipientId) return [body.recipientId];
  if (body.userId) return [body.userId];
  return [];
};

const normalizeRecipientItem = (item) => {
  if (!item) return null;

  if (typeof item === "string" || item instanceof mongoose.Types.ObjectId) {
    return { id: item, type: "Employee" };
  }

  if (typeof item === "object") {
    const id = item.id || item._id || item.recipientId;
    if (!id) return null;

    let type = item.type || item.userType || "Employee";
    type = type.toString().trim();
    if (type.toUpperCase() === "PROPERTY_MANAGER") type = "PropertyManager";
    if (type.toUpperCase() === "EMPLOYEE") type = "Employee";
    if (type.toUpperCase() === "USER") type = "User";

    if (!["User", "PropertyManager", "Employee"].includes(type)) {
      return null;
    }

    return {
      id,
      type,
      email: item.email,
      username: item.username,
    };
  }

  return null;
};

const buildRecipientPayload = (items, type) => {
  return items.map((item) => ({
    id: item._id,
    type,
    email: item.email,
    username: item.username,
  }));
};

/* =====================================================
   CREATE MESSAGE BROADCAST
===================================================== */
exports.createMessageBroadcast = async (req, res) => {
  try {
    const { title, message, channel, propertyId } = req.body;
    const recipientsInput = normalizeRecipients(req.body);

    if (!title || !message) {
      return res.status(400).json({ message: "Title and message are required" });
    }

    let property = null;
    if (propertyId) {
      property = await Property.findById(propertyId).select("company");
      if (!property) {
        return res.status(404).json({ message: "Property not found" });
      }
    }

    const companyId = property?.company || (await resolveCompanyId(req));
    if (!companyId) {
      return res.status(400).json({ message: "Company not resolved" });
    }

    let recipients = [];
    const normalizedRecipients = recipientsInput
      .map(normalizeRecipientItem)
      .filter(Boolean);

    const companyPropertyIds = await Property.find({
      company: companyId,
      isDeleted: false,
    }).distinct("_id");

    if (normalizedRecipients.length) {
      const userIds = normalizedRecipients
        .filter((r) => r.type === "User")
        .map((r) => r.id);
      const pmIds = normalizedRecipients
        .filter((r) => r.type === "PropertyManager")
        .map((r) => r.id);
      const employeeIds = normalizedRecipients
        .filter((r) => r.type === "Employee")
        .map((r) => r.id);

      if (userIds.length) {
        const users = await User.find({
          _id: { $in: userIds },
          company: companyId,
          isDeleted: false,
          role: { $ne: "super-admin" },
        }).select("_id email username");
        recipients.push(...buildRecipientPayload(users, "User"));
      }

      if (pmIds.length) {
        const validPmIds = await Property.find({
          company: companyId,
          isDeleted: false,
          propertyManager: { $in: pmIds },
        }).distinct("propertyManager");

        if (validPmIds.length) {
          const managers = await PropertyManager.find({
            _id: { $in: validPmIds },
            isDeleted: false,
          }).select("_id email username");
          recipients.push(
            ...buildRecipientPayload(managers, "PropertyManager")
          );
        }
      }

      if (employeeIds.length) {
        const employeeQuery = {
          _id: { $in: employeeIds },
          isDeleted: false,
          isActive: true,
        };
        if (propertyId) {
          employeeQuery.$or = [{ property: propertyId }, { properties: propertyId }];
        } else if (companyPropertyIds.length) {
          employeeQuery.$or = [
            { property: { $in: companyPropertyIds } },
            { properties: { $in: companyPropertyIds } },
          ];
        }

        const employees = await Employee.find(employeeQuery).select(
          "_id email username"
        );
        recipients.push(
          ...buildRecipientPayload(employees, "Employee")
        );
      }

      if (!recipients.length) {
        return res.status(400).json({
          message: "No valid recipients found for the selected company/property",
        });
      }
    } else if (propertyId) {
      const employees = await Employee.find({
        $or: [{ property: propertyId }, { properties: propertyId }],
        isDeleted: false,
        isActive: true,
      }).select("_id email username");
      recipients = buildRecipientPayload(employees, "Employee");
    }

    if (!recipients.length) {
      return res.status(400).json({
        message: "Recipients are required (select user or property)",
      });
    }

    const createdByType = resolveCreatedByType(req.userType);

    const broadcast = await MessageBroadcast.create({
      title,
      message,
      channel,
      company: companyId,
      recipients,
      createdBy: { id: req.user._id, type: createdByType },
      status: "Sent",
      sentAt: new Date(),
    });

    const logs = recipients.map((r) => ({
      broadcast: broadcast._id,
      recipient: {
        id: r.id,
        type: r.type,
        email: r.email,
        username: r.username,
      },
      status: "Sent",
    }));
    if (logs.length) {
      await MessageBroadcastLog.insertMany(logs);
    }

    return res.status(201).json({
      message: "Message broadcast created successfully",
      data: broadcast,
    });
  } catch (error) {
    return res.status(500).json({
      message: "Failed to create message broadcast",
      error: error.message,
    });
  }
};

/* =====================================================
   GET MESSAGE BROADCASTS (FILTERS + PAGINATION)
===================================================== */
exports.getMessageBroadcasts = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 10,
      search = "",
      status,
      channel,
      propertyId,
      recipientId,
    } = req.query;
    const safePage = Math.max(parseInt(page) || 1, 1);
    const safeLimit = Math.max(parseInt(limit) || 10, 1);

    const companyId = await resolveCompanyId(req);
    if (!companyId) {
      return res.status(400).json({ message: "Company not resolved" });
    }

    const query = { company: companyId };
    if (status) query.status = status;
    if (channel) query.channel = channel;
    if (search) {
      query.$or = [
        { title: { $regex: search, $options: "i" } },
        { message: { $regex: search, $options: "i" } },
      ];
    }
    if (recipientId) {
      query["recipients.id"] = recipientId;
    }
    if (propertyId) {
      const employeeIds = await Employee.find({
        $or: [{ property: propertyId }, { properties: propertyId }],
        isDeleted: false,
      }).distinct("_id");
      if (!employeeIds.length) {
        return res.status(200).json({
          total: 0,
          page: safePage,
          limit: safeLimit,
          data: [],
        });
      }
      query.$and = [
        { "recipients.type": "Employee" },
        { "recipients.id": { $in: employeeIds } },
      ];
    }

    const broadcasts = await MessageBroadcast.find(query)
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .lean();

    const total = await MessageBroadcast.countDocuments(query);

    const data = broadcasts.map((b) => {
      const recipientItems = Array.isArray(b.recipients) ? b.recipients : [];
      const preview = recipientItems.slice(0, 3).map((r) => ({
        id: r.id,
        type: r.type,
        email: r.email,
        username: r.username,
      }));
      return {
        ...b,
        recipientsCount: recipientItems.length,
        recipientsPreview: preview,
      };
    });

    return res.status(200).json({
      total,
      page: safePage,
      limit: safeLimit,
      data,
    });
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch message broadcasts",
      error: error.message,
    });
  }
};
