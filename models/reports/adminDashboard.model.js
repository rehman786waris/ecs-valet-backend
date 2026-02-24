const mongoose = require("mongoose");

const adminDashboardSchema = new mongoose.Schema(
  {
    property: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Property",
      required: true,
      index: true,
    },

    reportDate: {
      type: Date,
      required: true,
      index: true,
    },

    unitsServiced: {
      type: Number,
      default: 0,
      min: 0,
    },

    totalActiveUnits: {
      type: Number,
      default: 0,
      min: 0,
    },

    buildingsServiced: {
      type: Number,
      default: 0,
      min: 0,
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },

    notes: {
      type: String,
      trim: true,
      default: "",
    },
  },
  { timestamps: true }
);

adminDashboardSchema.index({ property: 1, reportDate: 1 });

module.exports = mongoose.model("AdminDashboard", adminDashboardSchema, "admindailyreports");
