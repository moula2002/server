const mongoose = require('mongoose');
const { getCentralConn } = require('../utils/db_manager');

const couponUsageSchema = new mongoose.Schema({
  couponId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Coupon',
    required: true,
    index: true
  },
  couponCode: {
    type: String,
    required: true,
    uppercase: true,
    trim: true
  },
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    required: true,
    index: true
  },
  customerName: {
    type: String,
    default: ''
  },
  customerEmail: {
    type: String,
    default: ''
  },
  customerPhone: {
    type: String,
    default: ''
  },
  customerRole: {
    type: String,
    default: 'b2c'
  },
  orderId: {
    type: mongoose.Schema.Types.ObjectId,
    required: true
  },
  orderRef: {
    type: String,
    default: null
  },
  locationId: {
    type: mongoose.Schema.Types.ObjectId,
    default: null
  },
  locationName: {
    type: String,
    default: ''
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
  discountAmount: {
    type: Number,
    required: true,
    min: 0
  },
  originalProductSubtotal: {
    type: Number,
    required: true,
    min: 0
  },
  finalProductSubtotal: {
    type: Number,
    required: true,
    min: 0
  },
  finalPayableAmount: {
    type: Number,
    required: true,
    min: 0
  },
  status: {
    type: String,
    enum: ['Applied', 'Reversed'],
    default: 'Applied'
  },
  reversedAt: {
    type: Date,
    default: null
  },
  reversalReason: {
    type: String,
    default: null
  },
  usedAt: {
    type: Date,
    default: Date.now
  }
}, { timestamps: true });

couponUsageSchema.index({ orderId: 1 }, { unique: true });
couponUsageSchema.index({ couponId: 1, userId: 1, status: 1 });
couponUsageSchema.index({ couponId: 1, usedAt: -1 });

async function getCouponUsageModel() {
  const connection = await getCentralConn();
  return connection.models.CouponUsage || connection.model('CouponUsage', couponUsageSchema);
}

module.exports = getCouponUsageModel;
module.exports.couponUsageSchema = couponUsageSchema;
