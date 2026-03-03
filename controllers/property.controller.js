const mongoose = require("mongoose");
const Property = require("../models/properties/property.model");
const Building = require("../models/buildings.model");
const BinTag = require("../models/properties/binTag.model");
const Employee = require("../models/employees/employee.model");
const Customer = require("../models/customer.model");
const PropertyManager = require("../models/propertyManagerModel");
const PropertyCheckLog = require("../models/reports/propertyCheckLog.model");

const generateAndUploadQRCode = require("../utils/generateAndUploadQRCode");
const s3 = require("../config/s3");

/* =====================================================
   HELPERS
===================================================== */
const toObjectIds = (ids) =>
  (ids || [])
    .map((id) =>
      mongoose.Types.ObjectId.isValid(id)
        ? new mongoose.Types.ObjectId(id)
        : null
    )
    .filter(Boolean);

const buildPropertyAccessQuery = async (req) => {
  const base = { _id: req.params.id, isDeleted: false };

  if (req.userType === "PROPERTY_MANAGER") {
    const propertyIds = req.user.properties?.length
      ? req.user.properties
      : await Property.find({ propertyManager: req.user._id }).distinct("_id");
    const allowedIds = toObjectIds(propertyIds);
    return { $and: [base, { _id: { $in: allowedIds } }] };
  }

  if (req.userType === "EMPLOYEE") {
    const employeePropertyIds =
      Array.isArray(req.user.properties) && req.user.properties.length
        ? req.user.properties
        : req.user.property
          ? [req.user.property]
          : [];
    return { $and: [base, { _id: { $in: toObjectIds(employeePropertyIds) } }] };
  }

  if (req.user?.company) {
    return { ...base, company: req.user.company };
  }

  return base;
};

const generateUnitNumber = (bIndex, uIndex) =>
  `B${bIndex + 1}-U${uIndex + 1}`;

const generateBarcode = (propertyId, bIndex, uIndex) =>
  `BIN-${propertyId.toString().slice(-4)}-${bIndex + 1}-${uIndex + 1}`;

const generatePropertyBarcode = (propertyId) =>
  `PROP-${propertyId.toString().slice(-6)}`;

const generateUniquePropertyBarcode = async (propertyId) => {
  let barcode = generatePropertyBarcode(propertyId);
  let exists = await Property.exists({ propertyBarcode: barcode });
  while (exists) {
    const randomSuffix = Math.random().toString(36).slice(2, 6).toUpperCase();
    barcode = `${generatePropertyBarcode(propertyId)}-${randomSuffix}`;
    exists = await Property.exists({ propertyBarcode: barcode });
  }
  return barcode;
};

const parseBoolean = (v) => v === true || v === "true" || v === "on";
const parseNumber = (v) => {
  if (v === "" || v === null || v === undefined) return undefined;
  const n = Number(v);
  return Number.isNaN(n) ? undefined : n;
};

const buildServiceAgreementFromBody = (body) => {
  const ag = {};
  if (body["serviceAgreement.pickupStartDate"] !== undefined) {
    ag.pickupStartDate = new Date(body["serviceAgreement.pickupStartDate"]);
  }
  if (body["serviceAgreement.pickupType"] !== undefined) {
    ag.pickupType = body["serviceAgreement.pickupType"];
  }
  if (body["serviceAgreement.binSizeWaste"] !== undefined) {
    ag.binSizeWaste = parseNumber(body["serviceAgreement.binSizeWaste"]);
  }
  if (body["serviceAgreement.binSizeRecycle"] !== undefined) {
    ag.binSizeRecycle = parseNumber(body["serviceAgreement.binSizeRecycle"]);
  }
  if (body["serviceAgreement.wasteReductionTarget"] !== undefined) {
    ag.wasteReductionTarget = parseNumber(
      body["serviceAgreement.wasteReductionTarget"]
    );
  }

  const days = [
    "sunday",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
  ];
  const freq = {};
  days.forEach((d) => {
    const key = `serviceAgreement.pickupFrequency.${d}`;
    if (body[key] !== undefined) freq[d] = parseBoolean(body[key]);
  });
  if (Object.keys(freq).length) ag.pickupFrequency = freq;

  return Object.keys(ag).length ? ag : null;
};

const buildServiceAlertSMSFromBody = (body) => {
  const alert = {};
  if (body["serviceAlertSMS.propertyCheckin"] !== undefined) {
    alert.propertyCheckin = body["serviceAlertSMS.propertyCheckin"];
  }
  if (body["serviceAlertSMS.propertyCheckout"] !== undefined) {
    alert.propertyCheckout = body["serviceAlertSMS.propertyCheckout"];
  }
  if (body["serviceAlertSMS.propertyCheckInAt"] !== undefined) {
    alert.propertyCheckInAt = new Date(body["serviceAlertSMS.propertyCheckInAt"]);
  }
  if (body["serviceAlertSMS.propertyCheckOutAt"] !== undefined) {
    alert.propertyCheckOutAt = new Date(body["serviceAlertSMS.propertyCheckOutAt"]);
  }
  return Object.keys(alert).length ? alert : null;
};

const buildImagesFromIndexes = (files, indexes) => {
  if (!Array.isArray(indexes) || !files?.length) return [];
  const images = [];
  indexes.forEach((raw) => {
    const idx = Number(raw);
    if (!Number.isFinite(idx) || idx < 0 || idx >= files.length) return;
    const file = files[idx];
    if (file?.location) images.push({ url: file.location });
  });
  return images;
};

const buildImagesFromCount = (files, count, cursor) => {
  if (!Number.isFinite(count) || count <= 0 || !files?.length) return [];
  const images = [];
  for (let i = 0; i < count; i++) {
    const file = files[cursor.index];
    if (file?.location) images.push({ url: file.location });
    cursor.index += 1;
  }
  return images;
};

const extractS3KeyFromUrl = (url) => {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname || "";
    return pathname.startsWith("/") ? pathname.slice(1) : pathname;
  } catch {
    const marker = ".amazonaws.com/";
    const idx = url.indexOf(marker);
    if (idx === -1) return null;
    return url.slice(idx + marker.length);
  }
};

const deleteS3Objects = async (keys) => {
  if (!process.env.AWS_BUCKET_NAME) return;
  const filtered = (keys || []).filter(Boolean);
  if (!filtered.length) return;
  const chunks = [];
  for (let i = 0; i < filtered.length; i += 1000) {
    chunks.push(filtered.slice(i, i + 1000));
  }
  for (const chunk of chunks) {
    await s3
      .deleteObjects({
        Bucket: process.env.AWS_BUCKET_NAME,
        Delete: { Objects: chunk.map((Key) => ({ Key })) },
      })
      .promise();
  }
};

const normalizeUnitsPayload = (units) => {
  if (!Array.isArray(units)) return [];
  return units
    .map((u) => (typeof u === "string" ? { unitNumber: u } : u))
    .filter((u) => u && u.unitNumber !== undefined)
    .map((u) => ({ unitNumber: String(u.unitNumber).trim() }))
    .filter((u) => u.unitNumber);
};

const extractBuildingIndexFromUnitNumber = (unitNumber) => {
  if (!unitNumber) return null;
  const match = String(unitNumber).trim().match(/^B(\d+)-U(\d+)$/i);
  if (!match) return null;
  const b = Number(match[1]);
  if (!Number.isFinite(b) || b <= 0) return null;
  return b - 1;
};

const extractUnitIndexFromUnitNumber = (unitNumber) => {
  if (!unitNumber) return null;
  const match = String(unitNumber).trim().match(/^B(\d+)-U(\d+)$/i);
  if (!match) return null;
  const u = Number(match[2]);
  if (!Number.isFinite(u) || u <= 0) return null;
  return u - 1;
};

const resolveEmployeeCompanyId = async (req) => {
  if (req.userType !== "EMPLOYEE") return req.user.company;
  if (req.user.company) return req.user.company;
  const employeePropertyIds =
    Array.isArray(req.user.properties) && req.user.properties.length
      ? req.user.properties
      : req.user.property
        ? [req.user.property]
        : [];
  if (!employeePropertyIds.length) return null;
  const property = await Property.findById(employeePropertyIds[0]).select(
    "company"
  );
  return property?.company || null;
};

const canAccessProperty = async (req, property) => {
  if (!property) return false;

  if (req.userType === "PROPERTY_MANAGER") {
    const propertyIds = req.user.properties?.length
      ? req.user.properties
      : await Property.find({ propertyManager: req.user._id }).distinct("_id");
    const allowedIds = new Set(propertyIds.map((id) => id.toString()));
    return allowedIds.has(property._id.toString());
  }

  if (req.userType === "EMPLOYEE") {
    const employeePropertyIds =
      Array.isArray(req.user.properties) && req.user.properties.length
        ? req.user.properties
        : req.user.property
          ? [req.user.property]
          : [];
    const allowedIds = new Set(employeePropertyIds.map((id) => id.toString()));
    return allowedIds.has(property._id.toString());
  }

  if (req.user?.company) {
    return property.company?.toString() === req.user.company?.toString();
  }

  return false;
};

/* =====================================================
   CREATE PROPERTY (BUILDINGS + BINTAGS + QR)
===================================================== */
exports.createProperty = async (req, res) => {
  try {
    const currentUserId = req.user?._id || req.user?.id;
    const data = req.body;

    const companyId = await resolveEmployeeCompanyId(req);
    if (!companyId) {
      return res
        .status(400)
        .json({ success: false, message: "Employee company is not assigned" });
    }

    if (data.redundantRouteService !== undefined) {
      data.redundantRouteService =
        req.userType === "EMPLOYEE"
          ? req.user._id
          : data.redundantRouteService;
    }

    const serviceAgreement = buildServiceAgreementFromBody(req.body);
    if (serviceAgreement) {
      data.serviceAgreement = {
        ...(data.serviceAgreement || {}),
        ...serviceAgreement,
      };
    }

    const serviceAlertSMS = buildServiceAlertSMSFromBody(req.body);
    if (serviceAlertSMS) {
      data.serviceAlertSMS = {
        ...(data.serviceAlertSMS || {}),
        ...serviceAlertSMS,
      };
    }

    const buildingsPayload = data.buildings
      ? JSON.parse(data.buildings)
      : [];
    const propertyLogoFile = req.files?.propertyLogo?.[0];

    // 1️⃣ Property
    const property = await Property.create({
      ...data,
      company: companyId,
      propertyLogo: propertyLogoFile?.location || data.propertyLogo,
      createdBy: currentUserId,
      buildings: [],
    });

    if (!property.propertyBarcode) {
      const propertyBarcode = await generateUniquePropertyBarcode(property._id);
      const propertyQrCodeImage = await generateAndUploadQRCode(propertyBarcode);
      property.propertyBarcode = propertyBarcode;
      property.propertyQrCodeImage = propertyQrCodeImage;
      await property.save();
    }

    const files = Array.isArray(req.files) ? req.files : req.files?.images || [];
    const fileCursor = { index: 0 };
    const buildingIds = [];

    // 2️⃣ Buildings + BinTags
    for (let i = 0; i < buildingsPayload.length; i++) {
      const b = buildingsPayload[i];
      const unitsPayload = Array.isArray(b.units) ? b.units : [];

      const images = Array.isArray(b.imageIndexes)
        ? buildImagesFromIndexes(files, b.imageIndexes)
        : buildImagesFromCount(files, Number(b.imageCount || 0), fileCursor);

      const numberOfUnits =
        typeof b.numberOfUnits === "number"
          ? b.numberOfUnits
          : unitsPayload.length;

      const units =
        unitsPayload.length > 0
          ? unitsPayload
          : Array.from({ length: numberOfUnits }, (_, u) => ({
            unitNumber: generateUnitNumber(i, u),
          }));

      const building = await Building.create({
        property: property._id,
        name: b.name,
        floor: b.floor,
        numberOfUnits,
        units,
        buildingOrder: b.buildingOrder || 0,
        address: b.address,
        images,
      });

      buildingIds.push(building._id);

      const binTags = [];

      for (let u = 0; u < numberOfUnits; u++) {
        const barcode = generateBarcode(property._id, i, u);
        const qrCodeImage = await generateAndUploadQRCode(barcode);

        binTags.push({
          company: companyId,
          property: property._id,
          propertySnapshot: {
            propertyName: property.propertyName,
            address: `${property.address.street}, ${property.address.city}`,
          },
          building: {
            name: building.name,
            order: building.buildingOrder,
            address: building.address,
            floor: building.floor,
          },
          unitNumber: generateUnitNumber(i, u),
          units: [{ unitNumber: generateUnitNumber(i, u) }],
          barcode,
          qrCodeImage,
          type: "unit",
          createdBy: currentUserId,
        });
      }

      if (binTags.length) {
        await BinTag.insertMany(binTags);
      }
    }

    property.buildings = buildingIds;
    await property.save();

    res.status(201).json({
      success: true,
      message: "Property, Buildings, BinTags & QR Codes created successfully",
      data: property,
    });
  } catch (error) {
    console.error("CREATE PROPERTY ERROR:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};


/* =====================================================
   GET ALL PROPERTIES
===================================================== */
exports.getProperties = async (req, res) => {
  try {
    const { page = 1, limit = 10, search, isActive, customer, propertyManager } =
      req.query;

    const query = {
      isDeleted: false,
    };

    if (req.userType === "PROPERTY_MANAGER") {
      const propertyIds = req.user.properties?.length
        ? req.user.properties
        : await Property.find({ propertyManager: req.user._id }).distinct("_id");
      query._id = { $in: toObjectIds(propertyIds) };
    } else if (req.userType === "EMPLOYEE") {
      const employeePropertyIds =
        Array.isArray(req.user.properties) && req.user.properties.length
          ? req.user.properties
          : req.user.property
            ? [req.user.property]
            : [];
      if (!employeePropertyIds.length) {
        return res
          .status(403)
          .json({ success: false, message: "No property assigned" });
      }
      query._id = { $in: toObjectIds(employeePropertyIds) };
    } else if (req.user?.company) {
      query.company = req.user.company;
    }

    if (isActive !== undefined) query.isActive = isActive === "true";
    if (customer) query.customer = customer;
    if (propertyManager) query.propertyManager = propertyManager;

    if (search) {
      query.$or = [
        { propertyName: { $regex: search, $options: "i" } },
        { "address.city": { $regex: search, $options: "i" } },
        { "address.state": { $regex: search, $options: "i" } },
      ];
    }

    const data = await Property.find(query)
      .populate("customer", "name phone")
      .populate("propertyManager", "firstName lastName mobile")
      .populate("redundantRouteService", "firstName lastName email username")
      .populate("buildings")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(Number(limit));

    const propertyIds = data.map((property) => property._id);
    const employees = propertyIds.length
      ? await Employee.find({
          properties: { $in: propertyIds },
          isDeleted: false,
        }).select(
          "_id firstName lastName email username mobile property properties isActive"
        )
      : [];

    const employeesByProperty = new Map();
    for (const employee of employees) {
      for (const propertyId of employee.properties || []) {
        const key = propertyId.toString();
        if (!employeesByProperty.has(key)) employeesByProperty.set(key, []);
        employeesByProperty.get(key).push(employee);
      }
    }

    const enrichedData = data.map((property) => {
      const key = property._id.toString();
      return {
        ...property.toObject(),
        employees: employeesByProperty.get(key) || [],
      };
    });

    const total = await Property.countDocuments(query);

    res.json({
      success: true,
      data: enrichedData,
      pagination: { total, page: Number(page), limit: Number(limit) },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =====================================================
   GET SINGLE PROPERTY
===================================================== */
exports.getPropertyById = async (req, res) => {
  try {
    const property = await Property.findOne(await buildPropertyAccessQuery(req))
      .populate("customer")
      .populate("propertyManager")
      .populate("redundantRouteService", "firstName lastName email username")
      .populate("buildings");

    if (!property) {
      return res.status(404).json({
        success: false,
        message: "Property not found",
      });
    }

    res.json({ success: true, data: property });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =====================================================
   UPDATE PROPERTY (NO REGEN)
===================================================== */
exports.updateProperty = async (req, res) => {
  try {
    const property = await Property.findOne(await buildPropertyAccessQuery(req));

    if (!property) {
      return res.status(404).json({
        success: false,
        message: "Property not found",
      });
    }

    if (req.body.redundantRouteService !== undefined) {
      property.redundantRouteService =
        req.userType === "EMPLOYEE"
          ? req.user._id
          : req.body.redundantRouteService;
    }

    const serviceAgreement = buildServiceAgreementFromBody(req.body);
    if (serviceAgreement) {
      property.serviceAgreement = {
        ...(property.serviceAgreement?.toObject
          ? property.serviceAgreement.toObject()
          : property.serviceAgreement || {}),
        ...serviceAgreement,
      };
    }

    const serviceAlertSMS = buildServiceAlertSMSFromBody(req.body);
    if (serviceAlertSMS) {
      property.serviceAlertSMS = {
        ...(property.serviceAlertSMS?.toObject
          ? property.serviceAlertSMS.toObject()
          : property.serviceAlertSMS || {}),
        ...serviceAlertSMS,
      };
    }

    if (req.body.violationReminder !== undefined) {
      property.violationReminder = req.body.violationReminder;
    }

    if (req.files?.propertyLogo?.[0]?.location) {
      property.propertyLogo = req.files.propertyLogo[0].location;
    }

    if (req.body.buildings !== undefined) {
      const buildingsPayload = Array.isArray(req.body.buildings)
        ? req.body.buildings
        : JSON.parse(req.body.buildings || "[]");
      const currentUserId = req.user?._id || req.user?.id || property.createdBy;
      const companyId = property.company;
      const files = Array.isArray(req.files) ? req.files : req.files?.images || [];
      const fileCursor = { index: 0 };

      const buildingIdsToAdd = [];
      const keepBuildingIds = new Set();

      for (const b of buildingsPayload) {
        let building = null;
        let isNewBuilding = false;

        if (b?._id) {
          building = await Building.findById(b._id);
          if (!building) continue;
          if (String(building.property) !== String(property._id)) continue;
          keepBuildingIds.add(building._id.toString());
        } else {
          if (!b?.name || !b?.address) {
            return res.status(400).json({
              success: false,
              message: "New building requires name and address",
            });
          }

          const unitsPayload = normalizeUnitsPayload(b.units);
          const numberOfUnits =
            typeof b.numberOfUnits === "number"
              ? b.numberOfUnits
              : unitsPayload.length;
          const resolvedUnits =
            unitsPayload.length > 0
              ? unitsPayload
              : Array.from({ length: numberOfUnits }, (_, u) => ({
                unitNumber: generateUnitNumber(
                  typeof b.buildingOrder === "number" ? b.buildingOrder : 0,
                  u
                ),
              }));

          const images = Array.isArray(b.imageIndexes)
            ? buildImagesFromIndexes(files, b.imageIndexes)
            : buildImagesFromCount(files, Number(b.imageCount || 0), fileCursor);

          building = await Building.create({
            property: property._id,
            name: b.name,
            floor: b.floor,
            numberOfUnits,
            units: resolvedUnits,
            buildingOrder: b.buildingOrder || 0,
            address: b.address,
            images,
          });

          buildingIdsToAdd.push(building._id);
          keepBuildingIds.add(building._id.toString());
          isNewBuilding = true;
        }

        const existingUnits = Array.isArray(building.units)
          ? building.units
          : [];
        const existingUnitSet = new Set(
          existingUnits.map((u) => String(u.unitNumber || "").trim().toUpperCase())
        );

        let bIndex = extractBuildingIndexFromUnitNumber(
          existingUnits.find((u) => u.unitNumber)?.unitNumber
        );
        if (bIndex === null && typeof b.buildingOrder === "number") {
          bIndex = b.buildingOrder;
        }
        if (bIndex === null && typeof building.buildingOrder === "number") {
          bIndex = building.buildingOrder;
        }
        if (bIndex === null) bIndex = 0;

        const unitsToAdd = [];
        const payloadUnits = normalizeUnitsPayload(b.units);

        if (payloadUnits.length) {
          for (const u of payloadUnits) {
            const normalized = String(u.unitNumber).trim().toUpperCase();
            if (!normalized || existingUnitSet.has(normalized)) continue;
            existingUnitSet.add(normalized);
            unitsToAdd.push({ unitNumber: u.unitNumber });
          }
        } else if (typeof b.numberOfUnits === "number") {
          const currentCount = existingUnits.length;
          const targetCount = Math.max(b.numberOfUnits, currentCount);
          const toCreate = targetCount - currentCount;
          for (let i = 0; i < toCreate; i++) {
            const uIndex = currentCount + i;
            const unitNumber = generateUnitNumber(bIndex, uIndex);
            unitsToAdd.push({ unitNumber });
          }
        }

        if (unitsToAdd.length && !isNewBuilding) {
          building.units = [...existingUnits, ...unitsToAdd];
          building.numberOfUnits = building.units.length;
          await building.save();
        }

        if (!isNewBuilding) {
          const images = Array.isArray(b.imageIndexes)
            ? buildImagesFromIndexes(files, b.imageIndexes)
            : buildImagesFromCount(files, Number(b.imageCount || 0), fileCursor);
          const shouldReplace =
            b.replaceImages === true || b.replaceImages === "true";

          if (!shouldReplace) {
            const removeIds = Array.isArray(b.removeImageIds)
              ? b.removeImageIds.map(String)
              : [];
            const removeUrls = Array.isArray(b.removeImageUrls)
              ? b.removeImageUrls.map(String)
              : [];
            if (removeIds.length || removeUrls.length) {
              const toRemove = (building.images || []).filter((img) => {
                if (!img) return false;
                if (removeIds.includes(String(img._id))) return true;
                if (removeUrls.includes(String(img.url))) return true;
                return false;
              });
              const remaining = (building.images || []).filter((img) => {
                if (!img) return false;
                if (removeIds.includes(String(img._id))) return false;
                if (removeUrls.includes(String(img.url))) return false;
                return true;
              });
              if (toRemove.length) {
                const keys = toRemove
                  .map((img) => extractS3KeyFromUrl(img?.url))
                  .filter(Boolean);
                await deleteS3Objects(keys);
                building.images = remaining;
                await building.save();
              }
            }
          }

          if (images.length) {
            if (shouldReplace) {
              const oldKeys = (building.images || [])
                .map((img) => extractS3KeyFromUrl(img?.url))
                .filter(Boolean);
              await deleteS3Objects(oldKeys);
              building.images = images;
            } else {
              building.images = [...(building.images || []), ...images];
            }
            await building.save();
          }
        }

        const allUnits = Array.isArray(building.units) ? building.units : [];
        if (allUnits.length) {
          const existingTags = await BinTag.find({
            property: property._id,
            type: "unit",
            "building.name": building.name,
            isDeleted: false,
          })
            .select("unitNumber")
            .lean();
          const existingTagSet = new Set(
            existingTags.map((t) => String(t.unitNumber || "").trim().toUpperCase())
          );

          const binTags = [];
          for (let i = 0; i < allUnits.length; i++) {
            const unitNumber = allUnits[i]?.unitNumber;
            const normalized = String(unitNumber || "").trim().toUpperCase();
            if (!normalized || existingTagSet.has(normalized)) continue;
            existingTagSet.add(normalized);

            const parsedUIndex = extractUnitIndexFromUnitNumber(unitNumber);
            const uIndex = parsedUIndex !== null ? parsedUIndex : i;
            const barcode = generateBarcode(property._id, bIndex, uIndex);
            const qrCodeImage = await generateAndUploadQRCode(barcode);

            binTags.push({
              company: companyId,
              property: property._id,
              propertySnapshot: {
                propertyName: property.propertyName,
                address: `${property.address.street}, ${property.address.city}`,
              },
              building: {
                name: building.name,
                order: building.buildingOrder,
                address: building.address,
                floor: building.floor,
              },
              unitNumber,
              units: [{ unitNumber }],
              barcode,
              qrCodeImage,
              type: "unit",
              createdBy: currentUserId,
            });
          }

          if (binTags.length) {
            await BinTag.insertMany(binTags);
          }
        }
      }

      const mergedKeepIds = [
        ...buildingIdsToAdd.map((id) => id.toString()),
        ...Array.from(keepBuildingIds),
      ];
      const uniqueKeepIds = [...new Set(mergedKeepIds)];
      property.buildings = toObjectIds(uniqueKeepIds);

      const toRemove = await Building.find({
        property: property._id,
        _id: { $nin: property.buildings },
      });

      for (const b of toRemove) {
        const imageKeys = (b.images || [])
          .map((img) => extractS3KeyFromUrl(img?.url))
          .filter(Boolean);
        await deleteS3Objects(imageKeys);
        await BinTag.deleteMany({
          property: property._id,
          "building.name": b.name,
          "building.address": b.address,
        });
        await Building.deleteOne({ _id: b._id });
      }
    }

    let fields = [
      "customer",
      "propertyManager",
      "propertyName",
      "propertyType",
      "addressType",
      "address",
      "radiusMiles",
      "serviceAgreement",
      "serviceAlertSMS",
      "propertyLogo",
      "propertyCheckIn",
      "propertyCheckOut",
      "propertyCheckInAt",
      "propertyCheckOutAt",
      "violationReminder",
      "isActive",
    ];

    if (req.userType === "PROPERTY_MANAGER") {
      fields = fields.filter((f) => f !== "propertyManager");
    }

    fields.forEach((f) => {
      if (req.body[f] !== undefined) property[f] = req.body[f];
    });

    await property.save();

    res.json({
      success: true,
      message: "Property updated successfully",
      updatedAt: property.updatedAt,
      data: property,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =====================================================
   TOGGLE STATUS
===================================================== */
exports.togglePropertyStatus = async (req, res) => {
  try {
    const property = await Property.findOne(await buildPropertyAccessQuery(req));

    if (!property) {
      return res.status(404).json({
        success: false,
        message: "Property not found",
      });
    }

    const requestedStatus = req.body?.status;
    if (requestedStatus !== undefined) {
      if (requestedStatus !== "Active" && requestedStatus !== "Inactive") {
        return res.status(400).json({
          success: false,
          message: "Invalid status. Use Active or Inactive",
        });
      }
      property.isActive = requestedStatus === "Active";
    } else {
      property.isActive = !property.isActive;
    }
    await property.save();

    res.json({
      success: true,
      message: `Property ${property.isActive ? "activated" : "inactivated"} successfully`,
      data: property,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =====================================================
   TOGGLE STATUS BY BARCODE (SCAN)
===================================================== */
exports.togglePropertyStatusByBarcode = async (req, res) => {
  try {
    const { barcode, isActive, status } = req.body;

    if (!barcode) {
      return res.status(400).json({
        success: false,
        message: "barcode is required",
      });
    }

    const property = await Property.findOne({
      propertyBarcode: String(barcode).trim(),
      isDeleted: false,
    }).select("_id company isActive propertyBarcode propertyName");

    if (!property) {
      return res.status(404).json({
        success: false,
        message: "Property not found for this barcode",
      });
    }

    const hasAccess = await canAccessProperty(req, property);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: "Access denied for this property",
      });
    }

    if (isActive !== undefined) {
      property.isActive = parseBoolean(isActive);
    } else if (status !== undefined) {
      const normalizedStatus = String(status).trim();
      if (normalizedStatus !== "Active" && normalizedStatus !== "Inactive") {
        return res.status(400).json({
          success: false,
          message: "Invalid status. Use Active or Inactive",
        });
      }
      property.isActive = normalizedStatus === "Active";
    } else {
      property.isActive = !property.isActive;
    }

    await property.save();

    return res.json({
      success: true,
      message: `Property ${property.isActive ? "activated" : "inactivated"} successfully`,
      data: property,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/* =====================================================
   UPDATE BUILDING FLOOR
===================================================== */
exports.updateBuildingFloor = async (req, res) => {
  try {
    const { id } = req.params;
    const { floor } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid building id" });
    }

    if (floor === undefined) {
      return res
        .status(400)
        .json({ success: false, message: "floor is required" });
    }

    const building = await Building.findById(id);
    if (!building) {
      return res.status(404).json({ success: false, message: "Building not found" });
    }

    const propertyAccessQuery = await buildPropertyAccessQuery({
      ...req,
      params: { id: building.property },
    });
    const property = await Property.findOne(propertyAccessQuery).select("_id");
    if (!property) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    building.floor = typeof floor === "string" ? floor.trim() : String(floor);
    await building.save();

    await BinTag.updateMany(
      { property: building.property, "building.name": building.name },
      { $set: { "building.floor": building.floor } }
    );

    res.json({ success: true, message: "Building floor updated", data: building });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =====================================================
   BULK ADD UNITS (PROPERTY + BUILDING)
===================================================== */
exports.bulkAddUnits = async (req, res) => {
  try {
    const { propertyId, buildingId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(propertyId)) {
      return res.status(400).json({ success: false, message: "Invalid property id" });
    }
    if (!mongoose.Types.ObjectId.isValid(buildingId)) {
      return res.status(400).json({ success: false, message: "Invalid building id" });
    }

    const propertyAccessQuery = await buildPropertyAccessQuery({
      ...req,
      params: { id: propertyId },
    });
    const property = await Property.findOne(propertyAccessQuery);
    if (!property) {
      return res.status(404).json({ success: false, message: "Property not found" });
    }

    const building = await Building.findById(buildingId);
    if (!building || String(building.property) !== String(property._id)) {
      return res.status(404).json({ success: false, message: "Building not found" });
    }

    const payloadUnits = normalizeUnitsPayload(req.body?.units);
    if (!payloadUnits.length) {
      return res.status(400).json({ success: false, message: "units are required" });
    }

    const existingUnits = Array.isArray(building.units) ? building.units : [];
    const existingUnitSet = new Set(
      existingUnits.map((u) => String(u.unitNumber || "").trim().toUpperCase())
    );

    const unitsToAdd = [];
    for (const u of payloadUnits) {
      const normalized = String(u.unitNumber).trim().toUpperCase();
      if (!normalized || existingUnitSet.has(normalized)) continue;
      existingUnitSet.add(normalized);
      unitsToAdd.push({ unitNumber: u.unitNumber });
    }

    if (!unitsToAdd.length) {
      return res.status(200).json({
        success: true,
        message: "No new units to add",
        data: building,
      });
    }

    building.units = [...existingUnits, ...unitsToAdd];
    building.numberOfUnits = building.units.length;
    await building.save();

    const currentUserId = req.user?._id || req.user?.id || property.createdBy;
    let bIndex = extractBuildingIndexFromUnitNumber(
      existingUnits.find((u) => u.unitNumber)?.unitNumber
    );
    if (bIndex === null && typeof building.buildingOrder === "number") {
      bIndex = building.buildingOrder;
    }
    if (bIndex === null) bIndex = 0;

    const binTags = [];
    for (let i = 0; i < unitsToAdd.length; i++) {
      const unitNumber = unitsToAdd[i].unitNumber;
      const parsedUIndex = extractUnitIndexFromUnitNumber(unitNumber);
      const uIndex = parsedUIndex !== null ? parsedUIndex : existingUnits.length + i;
      const barcode = generateBarcode(property._id, bIndex, uIndex);
      const qrCodeImage = await generateAndUploadQRCode(barcode);

      binTags.push({
        company: property.company,
        property: property._id,
        propertySnapshot: {
          propertyName: property.propertyName,
          address: `${property.address.street}, ${property.address.city}`,
        },
        building: {
          name: building.name,
          order: building.buildingOrder,
          address: building.address,
          floor: building.floor,
        },
        unitNumber,
        units: [{ unitNumber }],
        barcode,
        qrCodeImage,
        type: "unit",
        createdBy: currentUserId,
      });
    }

    if (binTags.length) {
      await BinTag.insertMany(binTags);
    }

    res.json({
      success: true,
      message: "Units added successfully",
      data: building,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =====================================================
   SOFT DELETE
===================================================== */
exports.deleteProperty = async (req, res) => {
  try {
    const property = await Property.findOne(await buildPropertyAccessQuery(req));

    if (!property) {
      return res.status(404).json({
        success: false,
        message: "Property not found",
      });
    }

    property.isDeleted = true;
    await property.save();

    res.json({ success: true, message: "Property deleted successfully" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =====================================================
   ASSIGN PROPERTY (EMPLOYEES + OPTIONAL CUSTOMER + PM)
===================================================== */
exports.assignProperty = async (req, res) => {
  try {
    if (req.userType === "EMPLOYEE") {
      return res
        .status(403)
        .json({ success: false, message: "Insufficient permissions" });
    }

    const property = await Property.findOne(await buildPropertyAccessQuery(req));
    if (!property) {
      return res
        .status(404)
        .json({ success: false, message: "Property not found" });
    }

    const ids = Array.isArray(req.body.employeeIds)
      ? req.body.employeeIds
      : req.body.employeeId
        ? [req.body.employeeId]
        : [];
    const uniqueEmployeeIds = [...new Set(ids.map(String))];

    if (uniqueEmployeeIds.length) {
      const employees = await Employee.find({
        _id: { $in: uniqueEmployeeIds },
        isDeleted: false,
      }).select("_id property properties");

      if (employees.length !== uniqueEmployeeIds.length) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid employee selection" });
      }

      const shouldReplace =
        req.body.replace === undefined || req.body.replace === true || req.body.replace === "true";
      const propertyIdStr = property._id.toString();

      if (shouldReplace) {
        const currentlyAssigned = await Employee.find({
          properties: property._id,
          isDeleted: false,
          _id: { $nin: uniqueEmployeeIds },
        }).select("_id property properties");

        for (const emp of currentlyAssigned) {
          const nextProperties = (emp.properties || []).filter(
            (p) => p.toString() !== propertyIdStr
          );
          emp.properties = nextProperties;
          if (emp.property?.toString() === propertyIdStr) {
            emp.property = nextProperties[0] || null;
          }
          await emp.save();
        }
      }

      for (const emp of employees) {
        const existing = new Set((emp.properties || []).map((p) => p.toString()));
        existing.add(propertyIdStr);
        emp.properties = [...existing];
        if (!emp.property) {
          emp.property = property._id;
        }
        await emp.save();
      }
    }

    if (req.body.customerId !== undefined) {
      const customer = await Customer.findById(req.body.customerId).select("_id");
      if (!customer) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid customer selection" });
      }
      property.customer = customer._id;
      await property.save();
    }

    if (req.body.propertyManagerId !== undefined) {
      const pmId = req.body.propertyManagerId;
      let nextManager = null;

      if (pmId !== null && pmId !== "") {
        nextManager = await PropertyManager.findOne({
          _id: pmId,
          isDeleted: false,
          isEnabled: true,
        }).select("_id");

        if (!nextManager) {
          return res.status(400).json({
            success: false,
            message: "Invalid property manager selection",
          });
        }
      }

      if (nextManager) {
        await PropertyManager.updateMany(
          { properties: property._id, _id: { $ne: nextManager._id } },
          { $pull: { properties: property._id } }
        );
        await PropertyManager.updateOne(
          { _id: nextManager._id },
          { $addToSet: { properties: property._id } }
        );
      } else {
        await PropertyManager.updateMany(
          { properties: property._id },
          { $pull: { properties: property._id } }
        );
      }

      property.propertyManager = nextManager ? nextManager._id : null;
      await property.save();
    }

    const assignedEmployees = await Employee.find({
      properties: property._id,
      isDeleted: false,
    }).select("_id firstName lastName email username property properties");

    const data = await Property.findById(property._id)
      .populate("customer", "name email")
      .populate("propertyManager", "firstName lastName");

    return res.json({
      success: true,
      message: "Property assignment updated successfully",
      data: {
        property: data,
        employees: assignedEmployees,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/* =====================================================
   PROPERTY CHECK IN/OUT (LIST)
===================================================== */
exports.getPropertyCheckInOut = async (req, res) => {
  try {
    const property = await Property.findOne(await buildPropertyAccessQuery(req)).select(
      "_id"
    );
    if (!property) {
      return res
        .status(404)
        .json({ success: false, message: "Property not found" });
    }

    const { employeeId, date, startDate, endDate } = req.query;
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.max(parseInt(req.query.limit) || 10, 1);
    const skip = (page - 1) * limit;

    const query = { property: property._id };

    if (req.userType === "EMPLOYEE") {
      query.employee = req.user._id;
    } else if (employeeId) {
      if (!mongoose.Types.ObjectId.isValid(employeeId)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid employeeId" });
      }
      query.employee = new mongoose.Types.ObjectId(employeeId);
    }

    if (date) {
      query.checkIn = {
        $gte: new Date(`${date}T00:00:00.000Z`),
        $lte: new Date(`${date}T23:59:59.999Z`),
      };
    } else if (startDate || endDate) {
      query.checkIn = {};
      if (startDate) query.checkIn.$gte = new Date(startDate);
      if (endDate) query.checkIn.$lte = new Date(endDate);
    }

    const total = await PropertyCheckLog.countDocuments(query);
    const data = await PropertyCheckLog.find(query)
      .populate("employee", "firstName lastName email username")
      .sort({ checkIn: -1 })
      .skip(skip)
      .limit(limit);

    return res.json({
      success: true,
      data,
      pagination: {
        total,
        page,
        limit,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/* =====================================================
   PROPERTY CHECK IN/OUT BY BARCODE (CREATE)
===================================================== */
exports.propertyCheckInOutByBarcode = async (req, res) => {
  try {
    const { barcode, action, employeeId, timestamp, reason } = req.body;

    if (!barcode) {
      return res.status(400).json({
        success: false,
        message: "barcode is required",
      });
    }

    const property = await Property.findOne({
      propertyBarcode: String(barcode).trim(),
      isDeleted: false,
      isActive: true,
    }).select("_id company propertyBarcode propertyName");

    if (!property) {
      return res.status(404).json({
        success: false,
        message: "Property not found or inactive for this barcode",
      });
    }

    const hasAccess = await canAccessProperty(req, property);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: "Access denied for this property",
      });
    }

    const normalizedAction =
      action !== undefined && action !== null && String(action).trim() !== ""
        ? String(action).trim().toUpperCase()
        : null;
    if (
      normalizedAction &&
      !["CHECK_IN", "CHECK_OUT"].includes(normalizedAction)
    ) {
      return res.status(400).json({
        success: false,
        message: "action must be CHECK_IN or CHECK_OUT",
      });
    }

    const resolvedEmployeeId =
      req.userType === "EMPLOYEE" ? req.user._id?.toString() : employeeId;
    if (!resolvedEmployeeId || !mongoose.Types.ObjectId.isValid(resolvedEmployeeId)) {
      return res.status(400).json({
        success: false,
        message: "Valid employeeId is required",
      });
    }

    const eventTime = timestamp ? new Date(timestamp) : new Date();
    if (Number.isNaN(eventTime.getTime())) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid timestamp" });
    }

    const openLog = await PropertyCheckLog.findOne({
      property: property._id,
      employee: resolvedEmployeeId,
      $or: [{ checkOut: { $exists: false } }, { checkOut: null }],
    }).sort({ checkIn: -1 });

    if (normalizedAction === "CHECK_OUT") {
      if (!openLog) {
        return res.status(404).json({
          success: false,
          message: "No open check-in found for checkout",
        });
      }
      openLog.checkOut = eventTime;
      if (reason !== undefined) {
        openLog.checkOutReason = String(reason).trim();
      }
      await openLog.save();
      return res.json({
        success: true,
        message: "Property check-out saved",
        data: openLog,
      });
    }

    if (normalizedAction === "CHECK_IN" || !openLog) {
      const created = await PropertyCheckLog.create({
        property: property._id,
        employee: resolvedEmployeeId,
        checkIn: eventTime,
      });
      return res.status(201).json({
        success: true,
        message: "Property check-in saved",
        data: created,
      });
    }

    openLog.checkOut = eventTime;
    if (reason !== undefined) {
      openLog.checkOutReason = String(reason).trim();
    }
    await openLog.save();

    return res.json({
      success: true,
      message: "Property check-out saved",
      data: openLog,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
