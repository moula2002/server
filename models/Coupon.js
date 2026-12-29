const mongoose = require('mongoose');
const { getCentralConn } = require('../utils/db_manager');

const normalizeCouponCode = (code) => {
  if (code === undefined || code === null) return '';
  return String(code).trim().toUpperCase().replace(/\s+/g, '');
};

const couponSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  code: {
    type: String,
    required: true,
    uppercase: true,
    trim: true
  },
  description: {
    type: String,
    default: '',
    trim: true
  },
  discountType: {
    type: String,
    enum: ['percentage', 'flat'],
    required: true
  },
  discountValue: {
    type: Number,
    required: true,
    min: 0
  },
  minPurchaseAmount: {
    type: Number,
    required: true,
    min: 0,
    default: 0
  },
  maxDiscountAmount: {
    type: Number,
    min: 0,
    default: null
  },
  startDate: {
    type: Date,
    required: true
  },
  expiryDate: {
    type: Date,
    required: true
  },
  usageLimit: {
    type: Number,
    required: true,
    min: 1
  },
  perCustomerUsageLimit: {
    type: Number,
    required: true,
    min: 1,
    default: 1
  },
  usedCount: {
    type: Number,
    min: 0,
    default: 0
  },
  status: {
    type: String,
    enum: ['Active', 'Inactive'],
    default: 'Active'
  },
  createdBy: {
    id: { type: mongoose.Schema.Types.ObjectId, default: null },
    name: { type: String, default: null },
    email: { type: String, default: null }
  },
  updatedBy: {
    id: { type: mongoose.Schema.Types.ObjectId, default: null },
    name: { type: String, default: null },
    email: { type: String, default: null }
  }
}, { timestamps: true });

couponSchema.index({ code: 1 }, { unique: true });
couponSchema.index({ status: 1, startDate: 1, expiryDate: 1 });

async function getCouponModel() {
  const connection = await getCentralConn();
  return connection.models.Coupon || connection.model('Coupon', couponSchema);
}

module.exports = getCouponModel;
module.exports.couponSchema = couponSchema;
module.exports.normalizeCouponCode = normalizeCouponCode;
