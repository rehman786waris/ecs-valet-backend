const User = require("../models/userModel");
const Company = require("../models/companyModel");
const PropertyManager = require("../models/propertyManagerModel");
const Employee = require("../models/employees/employee.model");
const Property = require("../models/properties/property.model");
const { hashPassword, comparePassword } = require("../utils/hashPassword");
const { generateToken, generateRefreshToken } = require("../utils/generateToken");
const jwt = require("jsonwebtoken");

const Subscription = require("../models/plans/subscription.model");
const Plan = require("../models/plans/plan.model");

async function createTrialSubscription(companyId) {
  const trialPlan = await Plan.findOne({
    isActive: true,
    "trial.isAvailable": true,
  });

  if (!trialPlan) return null;

  const now = new Date();
  const trialEndsAt = new Date(
    now.getTime() + trialPlan.trial.durationDays * 86400000
  );

  return await Subscription.create({
    company: companyId,
    plan: trialPlan._id,
    status: "Trial",
    startDate: now,
    trialEndsAt,
  });
}


/* =====================================================
   CREATE USER + COMPANY
===================================================== */
exports.createUser = async (req, res) => {
  try {
    const { password, company, ...userData } = req.body;

    if (!company?.companyName) {
      return res.status(400).json({ message: "Company details are required" });
    }

    // 1️⃣ Find or create company
    let existingCompany = await Company.findOne({
      companyName: company.companyName.trim(),
    });

    let subscription = null;
    let isNewCompany = false;

    if (!existingCompany) {
      existingCompany = await Company.create(company);
      isNewCompany = true;
      subscription = await createTrialSubscription(existingCompany._id);
    } else {
      subscription = await Subscription.findOne({
        company: existingCompany._id,
      });
    }

    // 2️⃣ Duplicate checks
    if (
      await User.findOne({
        email: userData.email,
        company: existingCompany._id,
        isDeleted: false,
      })
    ) {
      return res.status(409).json({ message: "Email already exists" });
    }

    if (
      await User.findOne({
        username: userData.username,
        company: existingCompany._id,
        isDeleted: false,
      })
    ) {
      return res.status(409).json({ message: "Username already exists" });
    }

    // 3️⃣ Create user
    const passwordHash = await hashPassword(password);

    const user = await User.create({
      ...userData,
      passwordHash,
      company: existingCompany._id,
      subscription: subscription?._id || null,
    });

    // 4️⃣ Populate FULL user (SINGLE SOURCE)
    const populatedUser = await User.findById(user._id)
      .populate("company")
      .populate({
        path: "subscription",
        populate: {
          path: "plan",
          select: "name pricing features",
        },
      })
      .lean();

    res.status(201).json({
      message: "User created successfully",
      user: populatedUser,
      mode: isNewCompany ? "Trial started" : "Existing company",
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        message: "Duplicate email or username",
      });
    }
    res.status(500).json({ message: error.message });
  }
};

/* =====================================================
   LOGIN
===================================================== */
exports.login = async (req, res) => {
  try {
    const user = await User.findOne({
      email: req.body.email,
      isDeleted: false,
    })
      .select("+passwordHash")
      .populate("company")
      .populate("subscription")

    if (!user || !user.isEnabled) {
      return res.status(401).json({ message: "Account disabled or invalid" });
    }

    const isMatch = await comparePassword(req.body.password, user.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    const subscription = user.subscription
      ? await Subscription.findById(user.subscription)
        .populate("plan", "name pricing features")
      : null;

    res.json({
      accessToken: generateToken(user),
      refreshToken: generateRefreshToken(user),
      user: user,
      subscription,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/* =====================================================
   GET ALL USERS (MULTI-TENANT)
===================================================== */
exports.getUsers = async (req, res) => {
  try {
    const filter = { isDeleted: false };

    if (req.user.role !== "super-admin") {
      filter.company = req.user.company;
    }

    const users = await User.find(filter)
      .populate("company")
      .populate("subscription")
      .select("-passwordHash -resetCode")
      .sort({ createdAt: -1 });

    res.json({
      total: users.length,
      data: users,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/* =====================================================
   GET USERS FOR MESSAGE BROADCAST (ADMIN)
===================================================== */
exports.getBroadcastUsers = async (req, res) => {
  try {
    const { search } = req.query;
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 50, 1),
      200
    );
    const skip = (page - 1) * limit;

    const roleRegexMap = {
      admin: /^admin$/i,
      employee: /^employee$/i,
      "property-manager": /^property[-_ ]?manager$/i,
    };
    const allowedRoles = Object.keys(roleRegexMap);
    const selectedRoles = [...allowedRoles];
    const filter = {
      isDeleted: false,
      company: req.user.company,
      role: { $in: Object.values(roleRegexMap) },
    };

    const companyDoc = await Company.findById(req.user.company)
      .select("companyName")
      .lean();

    const results = [];

    if (selectedRoles.includes("admin")) {
      const adminFilter = { ...filter };

      const admins = await User.find(adminFilter)
        .select("firstName lastName username email role company createdAt")
        .populate("company", "companyName")
        .sort({ createdAt: -1 })
        .lean();

      results.push(...admins);
    }

    if (selectedRoles.includes("property-manager") || selectedRoles.includes("employee")) {
      const propertyIds = await Property.find({
        company: req.user.company,
        isDeleted: false,
      }).distinct("_id");

      if (selectedRoles.includes("property-manager")) {
        const pmIds = await Property.find({
          company: req.user.company,
          isDeleted: false,
          propertyManager: { $ne: null },
        }).distinct("propertyManager");

        if (pmIds.length > 0) {
          const pmFilter = { _id: { $in: pmIds }, isDeleted: false };

          const managers = await PropertyManager.find(pmFilter)
            .select("firstName lastName username email role createdAt")
            .sort({ createdAt: -1 })
            .lean();

          const mappedManagers = managers.map((m) => ({
            _id: m._id,
            firstName: m.firstName,
            lastName: m.lastName,
            username: m.username,
            email: m.email,
            role: "property-manager",
            company: companyDoc ? { _id: req.user.company, ...companyDoc } : undefined,
            createdAt: m.createdAt,
          }));

          results.push(...mappedManagers);
        }
      }

      if (selectedRoles.includes("employee")) {
        const redundantEmployeeIds = await Property.find({
          company: req.user.company,
          isDeleted: false,
          redundantRouteService: { $ne: null },
        }).distinct("redundantRouteService");

        const employeeOr = [];
        if (propertyIds.length > 0) {
          employeeOr.push({ property: { $in: propertyIds } });
          employeeOr.push({ properties: { $in: propertyIds } });
        }
        if (redundantEmployeeIds.length > 0) {
          employeeOr.push({ _id: { $in: redundantEmployeeIds } });
        }

        if (employeeOr.length > 0) {
          const empFilter = {
            isDeleted: false,
            $or: employeeOr,
          };

          const employees = await Employee.find(empFilter)
            .select("firstName lastName username email createdAt")
            .sort({ createdAt: -1 })
            .lean();

          const mappedEmployees = employees.map((e) => ({
            _id: e._id,
            firstName: e.firstName,
            lastName: e.lastName,
            username: e.username,
            email: e.email,
            role: "employee",
            company: companyDoc ? { _id: req.user.company, ...companyDoc } : undefined,
            createdAt: e.createdAt,
          }));

          results.push(...mappedEmployees);
        }
      }
    }

    let filtered = results;
    if (search) {
      const needle = search.toString().trim().toLowerCase();
      filtered = results.filter((item) => {
        const companyName =
          item.company && item.company.companyName
            ? item.company.companyName.toLowerCase()
            : "";
        const roleValue = item.role ? item.role.toLowerCase() : "";
        const username = item.username ? item.username.toLowerCase() : "";
        const email = item.email ? item.email.toLowerCase() : "";

        return (
          companyName.includes(needle) ||
          roleValue.includes(needle) ||
          username.includes(needle) ||
          email.includes(needle)
        );
      });
    }

    filtered.sort((a, b) => {
      const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return bTime - aTime;
    });

    const total = filtered.length;
    const paged = filtered.slice(skip, skip + limit);

    res.json({
      total,
      page,
      limit,
      data: paged,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};



/* =====================================================
   GET SINGLE USER (SAFE)
===================================================== */
exports.getUser = async (req, res) => {
  try {
    const user = await User.findOne({
      _id: req.params.id,
      company: req.user.company,
      isDeleted: false,
    })
      .select("-passwordHash -resetCode")
      .populate("company")
      .populate("subscription")

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const subscription = user.subscription
      ? await Subscription.findById(user.subscription)
        .populate("plan", "name pricing features")
      : null;

    res.json({
      ...user.toObject(),
      subscription,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};




/* =====================================================
   UPDATE USER
===================================================== */
exports.updateUser = async (req, res) => {
  const user = await User.findOne({
    _id: req.params.id,
    company: req.user.company,
    isDeleted: false,
  });

  if (!user) {
    return res.status(404).json({ message: "User not found" });
  }

  // Block dangerous fields
  const forbidden = [
    "passwordHash",
    "company",
    "tokenVersion",
    "resetCode",
  ];
  forbidden.forEach((f) => delete req.body[f]);

  if (req.file) {
    user.profileImage = {
      url: req.file.location,
      key: req.file.key,
      provider: "s3",
      uploadedAt: new Date(),
    };
  }

  Object.assign(user, req.body);
  await user.save();

  res.json({
    message: "User updated successfully",
    user,
  });
};



/* =====================================================
   SOFT DELETE USER
===================================================== */
exports.deleteUser = async (req, res) => {
  const user = await User.findOneAndUpdate(
    { _id: req.params.id, company: req.user.company },
    { isDeleted: true },
    { new: true }
  );

  if (!user) {
    return res.status(404).json({ message: "User not found" });
  }

  res.json({ message: "User deleted successfully" });
};


/* =====================================================
   ENABLE / DISABLE USER (ADMIN)
===================================================== */
exports.enableUser = async (req, res) => {
  try {
    // 🔐 Super Admin check
    if (req.user.role !== "super-admin") {
      return res.status(403).json({
        message: "Only Super Admin can enable users",
      });
    }

    const user = await User.findOneAndUpdate(
      {
        _id: req.params.id,
        company: req.user.company,
        isDeleted: false,
      },
      {
        isEnabled: true,
        $inc: { tokenVersion: 1 },
      },
      { new: true }
    ).select("-passwordHash");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({
      message: "User enabled successfully",
      user,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.disableUser = async (req, res) => {
  try {
    // 🔐 Super Admin check
    if (req.user.role !== "super-admin") {
      return res.status(403).json({
        message: "Only Super Admin can disable users",
      });
    }

    const user = await User.findOneAndUpdate(
      {
        _id: req.params.id,
        company: req.user.company,
        isDeleted: false,
      },
      {
        isEnabled: false,
        $inc: { tokenVersion: 1 },
      },
      { new: true }
    ).select("-passwordHash");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({
      message: "User disabled successfully",
      user,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};


/* =====================================================
   REFRESH TOKEN
===================================================== */
exports.refreshToken = async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ message: "No token provided" });
    }

    const decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET);
    const user = await User.findById(decoded.id);

    if (!user || user.isDeleted) {
      return res.status(404).json({ message: "User not found" });
    }

    if (user.tokenVersion !== decoded.tokenVersion) {
      return res.status(401).json({ message: "Token expired" });
    }

    res.json({
      accessToken: generateToken(user),
      refreshToken: generateRefreshToken(user),
    });
  } catch {
    res.status(401).json({ message: "Invalid token" });
  }
};

/* =====================================================
   FORGOT / RESET PASSWORD
===================================================== */
exports.forgotPassword = async (req, res) => {
  try {
    const user = await User.findOne({
      email: req.body.email,
      isDeleted: false,
    });

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    user.resetCode = code;
    user.resetCodeExpires = Date.now() + 10 * 60 * 1000;
    await user.save();

    res.json({ message: "Reset code generated" });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.resetPassword = async (req, res) => {
  try {
    const { email, code, newPassword } = req.body;

    const user = await User.findOne({ email, isDeleted: false });

    if (!user || user.resetCode !== code || user.resetCodeExpires < Date.now()) {
      return res.status(400).json({ message: "Invalid or expired code" });
    }

    user.passwordHash = await hashPassword(newPassword);
    user.resetCode = null;
    user.resetCodeExpires = null;
    user.tokenVersion++;
    await user.save();

    res.json({ message: "Password reset successful" });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/* =====================================================
   SEARCH USERS
===================================================== */
exports.searchUsers = async (req, res) => {
  try {
    const { query, role } = req.query;

    const filter = {
      company: req.user.company,
      isDeleted: false,
    };

    if (role) filter.role = role;

    if (query) {
      const regex = new RegExp(query, "i");
      filter.$or = [
        { firstName: regex },
        { lastName: regex },
        { email: regex },
        { mobile: regex },
        { jobTitle: regex },
      ];
    }

    const users = await User.find(filter).select("-passwordHash");

    res.json({ total: users.length, users });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/* =====================================================
   CHANGE PASSWORD (AUTH REQUIRED)
===================================================== */
exports.changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        message: "Current password and new password are required",
      });
    }

    // 1️⃣ Load user with password
    const user = await User.findOne({
      _id: req.user.id,
      isDeleted: false,
    }).select("+passwordHash");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // 2️⃣ Verify current password
    const isMatch = await comparePassword(
      currentPassword,
      user.passwordHash
    );

    if (!isMatch) {
      return res.status(401).json({
        message: "Current password is incorrect",
      });
    }

    // 3️⃣ Prevent reusing same password
    const isSame = await comparePassword(
      newPassword,
      user.passwordHash
    );

    if (isSame) {
      return res.status(400).json({
        message: "New password must be different from current password",
      });
    }

    // 4️⃣ Hash & update password
    user.passwordHash = await hashPassword(newPassword);

    // 5️⃣ Invalidate old tokens
    user.tokenVersion += 1;

    await user.save();

    res.json({
      message: "Password changed successfully. Please login again.",
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/* =====================================================
   LOGOUT (AUTH REQUIRED)
===================================================== */
exports.logout = async (req, res) => {
  try {
    if (req.userType === "PROPERTY_MANAGER") {
      const manager = await PropertyManager.findById(req.user._id);
      if (!manager || manager.isDeleted) {
        return res.status(404).json({ message: "User not found" });
      }
      manager.tokenVersion += 1;
      await manager.save();
      return res.json({ message: "Logged out successfully" });
    }

    const user = await User.findById(req.user._id);
    if (!user || user.isDeleted) {
      return res.status(404).json({ message: "User not found" });
    }
    user.tokenVersion += 1;
    await user.save();
    return res.json({ message: "Logged out successfully" });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};
